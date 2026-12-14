import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { LocalObserver, LOG_LIMITS, observationError, type Observer, type EventType, type EventMetadata } from './observability.js';
import { ConfigStore, coordinator, directory, fail, named, port, requireCoordinator, requireWorkspaceFor, text, validateConfig, monitorSettings, validateMonitorSettings, validateModels, type ModelSelection, type ModelSettings, type MonitorSettings, type Agent, type Config, type WorkspaceMode } from './config.js';
import { listen, send, reportPayload, type Endpoint, type Envelope, type Kind } from './transport.js';
import { saveWorkerReport } from './reports.js';
import { readObservationSnapshot } from './snapshot.js';
import { workerStatusPage } from './worker-status.js';
import { probeWorker, probeWorkers } from './connections.js';
import { HandoffWorkflow, HANDOFF_KINDS, fencedClose, type CloseProvider, type HandoffKind } from './handoff.js';

import { checkDue, newer, UPDATE_SOURCE, type UpdateOperations } from './update.js';
import { detectWorkspaceMode, sameResponsibility, validateWorkerWorkspace, type WorkerWorkspace } from './workspace.js';
import { SUBJECT_MAX, validSubject } from './subject.js';

/** Monitor-only text: recorded with the delivery receipt, never sent to the recipient. */
function subjectText(value: unknown): string {
  if (!validSubject(value)) fail(`subject is required: one line of public text saying what this is about, 1–${SUBJECT_MAX} characters, no control characters`);
  return value.trim();
}

export const UNSUPPORTED_CANCELLATION = 'Unsupported Pi host: stop_worker and legacy graceful-close control are disabled. Pi 0.84.4 extension abort does not cancel retry backoff/continuations; graceful shutdown cannot guarantee no queued work restarts. No cancellation or shutdown was performed. close_worker uses a separate supported-provider owned-pane closure contract, not graceful cancellation. See references/implementation-blocker.md. A verified supported host API is required for graceful cancellation (no version-only override).';
export interface Host {
  sessionId(): string;
  cwd: string;
  busy(): boolean;
  deliver(text: string, busy: boolean): void;
  setName(name: string): Promise<void>;
  /** Herdr tab title only, never the Pi session name. Absent or a no-op outside Herdr. */
  setTabName?(name: string): Promise<void>;
  applyModel?(selection: ModelSelection): Promise<void>;
  notify(text: string): void;
}
/** The coordinator's Herdr tab always carries this name, so it is easy to find among worker tabs. */
export const COORDINATOR_TAB = 'Main';
export interface LaunchRequest { multiplexer: 'herdr' | 'none'; cwd: string; workspaceRoot: string; sessionId?: string }
export interface MonitorRequest { root: string; sessionId: string; assertCurrent(): void }
export interface MonitorOperations {
  open(request: MonitorRequest & { placement: MonitorSettings['placement'] }): Promise<unknown>;
  close(request: MonitorRequest): Promise<unknown>;
}
export interface RuntimeOptions {
  launch(request: LaunchRequest): Promise<unknown>;
  listen?: typeof listen;
  send?: typeof send;
  probe?: typeof probeWorker;
  store?: (root: string) => ConfigStore;
  observe?: (root: string, sessionId: string) => Observer;
  closeProvider?: CloseProvider;
  /** Test seam; production defaults to 120 seconds, values above that are capped. */
  closeTimeoutMs?: number;
  monitor?: MonitorOperations;
  /** Explicit launcher-provided root must equal canonical cwd; no parent-root exception. */
  workspaceRoot?: string;
  /** Adapter startup must not recreate a config removed after discovery. */
  requireExistingConfig?: boolean;
  /** Read-only validation seam for isolated runtime tests. */
  validateWorkspace?: typeof validateWorkerWorkspace;
  /** Test seam to pin the workspace mode; production inspects the project folder on every check. */
  detectWorkspaceMode?: typeof detectWorkspaceMode;
  /** Daily release check after a coordinator send. Absent means no check. */
  update?: UpdateOperations;
}
export class Intercom {
  store!: ConfigStore;
  endpoint?: Endpoint;
  private active = false;
  private generation = 0;
  private initialId = '';
  private configuredRoot?: string;
  private configuredFile?: string;
  responsibility?: Agent;
  private loadedWorkspace?: WorkerWorkspace | 'shared-folder';
  private workspaceIssue?: string;
  private observer?: Observer;
  private closing?: Promise<void>;
  private reportWrites: Promise<void> = Promise.resolve();
  private pendingReports = 0;
  private probeController = new AbortController();
  private resumeFences = new Map<string, { inFlight: boolean; submitted: boolean; announced: boolean }>();
  private handoff?: HandoffWorkflow;
  /** At most one release check in flight per session. */
  private updateCheck?: Promise<void>;
  /** Worker only: the coordinator sent work and has heard nothing back since. */
  private owesCoordinator = false;
  workerStarted(): void { this.handoff?.workerStarted(); }
  /** Resolves once any idle notice has been attempted; callers need not await it. */
  workerSettled(successfulToolCallIds: ReadonlySet<string>): Promise<void> {
    this.handoff?.workerSettled(successfulToolCallIds);
    if (!this.owesCoordinator || this.handoff?.workerClosing) return Promise.resolve();
    // One event-driven notice, sent in code: no timer, no model turn here.
    this.owesCoordinator = false;
    return this.notifyIdle().catch(() => { /* Best effort; never retried. */ });
  }
  private async notifyIdle(): Promise<void> {
    const assertValid = this.validity();
    const { config, me } = await this.state();
    assertValid();
    if (!me || me.coordinator || !this.responsibility) return;
    await this.transmit(coordinator(config).name, 'idle');
  }
  private captureObserver(): (event: EventType, metadata?: EventMetadata) => void {
    const observer = this.observer;
    return (event, metadata = {}) => {
      try { observer?.record(event, metadata); } catch { /* Logging cannot affect communication. */ }
    };
  }
  recordObservation(event: EventType, metadata: EventMetadata = {}): void { this.captureObserver()(event, metadata); }
  constructor(readonly host: Host, readonly options: RuntimeOptions) {}
  private id(): string {
    const id = this.host.sessionId();
    if (!this.active || id !== this.initialId) fail('session is inactive or replaced');
    if (this.configuredRoot !== undefined && (this.store.root !== this.configuredRoot || this.store.file !== this.configuredFile)) fail('config store boundary changed');
    return id;
  }
  private validity(): () => void {
    const generation = this.generation;
    this.id();
    return () => {
      this.id();
      if (generation !== this.generation) fail('runtime lifecycle replaced');
    };
  }
  async start(): Promise<void> {
    if (this.closing) await this.closing;
    if (this.active) fail('runtime already active');
    this.initialId = this.host.sessionId(); this.active = true;
    this.configuredRoot = undefined; this.configuredFile = undefined;
    this.probeController = new AbortController();
    this.resumeFences.clear();
    const generation = ++this.generation, assertValid = this.validity();
    let record = this.captureObserver();
    try {
      const discovered = this.options.workspaceRoot !== undefined
        ? await ConfigStore.workspace(this.host.cwd, this.options.workspaceRoot)
        : await ConfigStore.discover(this.host.cwd);
      assertValid();
      if (!discovered && this.options.requireExistingConfig) fail('project config missing; explicit activation required');
      const root = discovered?.root ?? await realpath(this.host.cwd);
      assertValid();
      this.store = this.options.store?.(root) ?? discovered ?? new ConfigStore(root);
      if (this.store.root !== root || this.store.file !== path.join(root, '.pi-intercom', 'config.json')) fail('config store must retain validated session root');
      this.configuredRoot = root; this.configuredFile = this.store.file;
      await this.store.validateRoot(root); assertValid();
      const previous = discovered ? await this.store.read() : undefined;
      assertValid();
      try { this.observer = this.options.observe ? this.options.observe(this.store.root, this.initialId) : new LocalObserver(this.store.root, this.initialId); } catch { /* Logging is optional on failure. */ }
      record = this.captureObserver();
      record('runtime.starting');
      const own = previous?.agents.find(a => a.sessionId === this.id());
      const endpoint = await (this.options.listen ?? listen)(own?.port, m => { assertValid(); return this.receive(m); }, () => {
        assertValid();
        return { version: 1, sessionId: this.initialId, busy: this.host.busy() };
      });
      try { assertValid(); } catch (error) { await endpoint.close(); throw error; }
      this.endpoint = endpoint;
      if (!previous) {
        const initialized = await this.store.initialize(this.id(), this.endpoint.port, assertValid);
        if (initialized) record('config.changed', { operation: 'initialize', outcome: 'written' });
      }
      const config = await this.store.read();
      assertValid();
      const me = config.agents.find(a => a.sessionId === this.id());
      this.handoff = new HandoffWorkflow({
        state: () => this.state(), assertCurrent: assertValid,
        update: async (mutate, guard) => {
          await this.store.update(this.initialId, mutate, () => { assertValid(); guard?.(); });
        },
        send: async (sessionId, kind, payload) => {
          const state = await this.state(); assertValid();
          const target = state.config.agents.find(a => a.sessionId === sessionId);
          if (!target) fail('handoff recipient no longer configured');
          await (this.options.send ?? send)(target.port, { version: 1, kind, from: state.id, to: sessionId, payload, correlationId: randomUUID() });
          assertValid();
        },
        deliver: message => { assertValid(); this.host.deliver(message, this.host.busy()); },
        busy: () => this.host.busy(), provider: this.options.closeProvider, timeoutMs: this.options.closeTimeoutMs,
      });
      if (me?.coordinator) {
        await this.handoff.recover(); assertValid();
        try { this.observer?.maintain?.(); } catch { /* No cleanup failure affects readiness. */ }
        await this.store.update(this.id(), c => { requireCoordinator(c, this.id()).port = this.endpoint!.port; }, assertValid);
        assertValid();
        record('config.changed', { operation: 'port_update', outcome: 'written', port: this.endpoint.port });
        try { await this.reload(); } catch (e) { assertValid(); this.host.notify(`Name/responsibility synchronization failed: ${String(e)}`); }
        assertValid();
        this.host.notify(`Intercom Coordinator ready at 127.0.0.1:${this.endpoint.port}; waiting for user input.`);
      } else {
        try {
          if (me) await this.reload();
          else await this.applyConfiguredModel(config.models?.worker);
        } catch (e) { assertValid(); this.host.notify(`Name/responsibility synchronization failed: ${String(e)}`); }
        assertValid();
        try {
          if (me) await this.report();
          else {
            const projectDirectory = await directory(this.store.root, this.host.cwd);
            assertValid();
            await this.transmit(coordinator(config).name, 'registration', { port: this.endpoint.port, projectDirectory });
          }
        } catch (e) { assertValid(); this.host.notify(`Coordinator unreachable/registration failed; worker remains reachable: ${String(e)}. No retry. Anonymous registration repeat is an unresolved contract; use explicit Pi /reload to restart this extension, not report_status.`); }
        assertValid();
        this.host.notify(`Intercom worker listening at 127.0.0.1:${this.endpoint.port}; ${this.responsibility ? 'configuration loaded; waiting for explicit work' : 'not ready; configuration and successful reload required'}.`);
      }
      record('runtime.ready', { port: this.endpoint.port, role: me?.coordinator ? 'coordinator' : me ? 'worker' : 'anonymous', busy: this.host.busy(), outcome: 'ready' });
    } catch (e) {
      if (generation === this.generation) {
        record('runtime.failed', { errorCode: observationError(e), outcome: 'failed' });
        await this.close();
      }
      throw e;
    }
  }
  async close(): Promise<void> {
    if (this.closing) return this.closing;
    this.recordObservation('runtime.closed');
    const observer = this.observer; this.observer = undefined;
    this.active = false; this.generation++;
    this.probeController.abort();
    this.handoff?.dispose(); this.handoff = undefined;
    this.updateCheck = undefined;
    this.owesCoordinator = false;
    const endpoint = this.endpoint; this.endpoint = undefined;
    this.responsibility = undefined;
    this.loadedWorkspace = undefined;
    this.workspaceIssue = undefined;
    const closing = (async () => {
      try { if (endpoint) await endpoint.close(); }
      finally {
        if (observer) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            // Only shutdown waits, and only for this bounded deadline. Already-issued I/O cannot be cancelled.
            await Promise.race([
              Promise.resolve().then(() => observer.close()).catch(() => {}),
              new Promise<void>(resolve => { timer = setTimeout(resolve, LOG_LIMITS.closeTimeoutMs); }),
            ]);
          } finally { if (timer) clearTimeout(timer); }
        }
      }
    })();
    this.closing = closing;
    try { await closing; } finally { if (this.closing === closing) this.closing = undefined; }
  }
  async state(): Promise<{ id: string; config: Config; me?: Agent }> {
    const assertValid = this.validity();
    const id = this.id(), config = await this.store.read();
    assertValid();
    return { id, config, me: config.agents.find(a => a.sessionId === id) };
  }
  async getMonitorSettings(): Promise<MonitorSettings> {
    const assertValid = this.validity();
    const { id, config } = await this.state();
    assertValid(); requireCoordinator(config, id);
    return monitorSettings(config);
  }
  /** Automatic admission is internal: explicit open remains allowed with disabled auto-open or no workers. */
  async autoOpenMonitor(assertAdmission: () => void = () => {}): Promise<unknown> { return this.operateMonitor('open_monitor', {}, true, assertAdmission); }
  private async operateMonitor(operation: 'open_monitor' | 'close_monitor', args: Record<string, unknown>, automatic = false, assertAdmission: () => void = () => {}): Promise<unknown> {
    const lifecycle = this.validity();
    const assertValid = () => { lifecycle(); assertAdmission(); };
    assertValid();
    if (Object.keys(args).some(key => operation === 'close_monitor' || key !== 'placement')) fail('invalid monitor operation arguments');
    if (operation === 'open_monitor' && !automatic && !['coordinator-tab', 'new-tab'].includes(args.placement as string)) fail('explicit monitor placement is required; ask the user if unknown');
    const fresh = await this.state(); assertValid(); requireCoordinator(fresh.config, fresh.id);
    const settings = monitorSettings(fresh.config);
    if (automatic && (!settings.autoOpen || !fresh.config.agents.some(agent => !agent.coordinator))) return { outcome: 'automatic monitor skipped' };
    if (!this.options.monitor) fail('monitor adapter unavailable; no pane action attempted');
    const request: MonitorRequest = { root: this.store.root, sessionId: fresh.id, assertCurrent: assertValid };
    const result = operation === 'open_monitor'
      ? await this.options.monitor.open({ ...request, placement: (automatic ? settings.placement : args.placement) as MonitorSettings['placement'] })
      : await this.options.monitor.close(request);
    assertValid();
    const after = await this.state(); assertValid(); requireCoordinator(after.config, fresh.id);
    return result;
  }
  /** Accept old configs, but retire the removed browser dashboard's discovery metadata. */
  async retireDashboardMetadata(): Promise<void> {
    const record = this.captureObserver(), assertValid = this.validity();
    const { id, config } = await this.state();
    assertValid();
    if (requireCoordinator(config, id).dashboardPort === undefined) return;
    await this.store.update(id, c => { delete requireCoordinator(c, id).dashboardPort; }, assertValid);
    record('config.changed', { outcome: 'written' });
  }
  private async applyConfiguredModel(selection: ModelSelection | undefined): Promise<void> {
    if (!selection) return;
    if (this.host.busy()) fail('configured model cannot be applied while busy; reload when idle');
    if (!this.host.applyModel) fail('model selection unavailable in this host');
    await this.host.applyModel(selection);
  }
  private invalidateWorkspace(reason: string): void {
    this.responsibility = undefined;
    this.loadedWorkspace = undefined;
    this.workspaceIssue = reason;
  }
  /**
   * Never cached: the project folder can become a repository between checks. With the worktree
   * requirement turned off the mode is shared-folder and nothing is detected; otherwise detection
   * decides and fails closed.
   */
  async workspaceMode(config?: Config): Promise<WorkspaceMode> {
    if ((config ?? (await this.state()).config).requireWorktrees === false) return 'shared-folder';
    return (this.options.detectWorkspaceMode ?? detectWorkspaceMode)(this.store.root);
  }
  /** Worktrees mode validates with Git. Shared-folder mode has nothing to validate once stale workspace fields are ruled out. */
  private async validateWorkspace(agent: Agent, mode: WorkspaceMode): Promise<WorkerWorkspace | 'shared-folder'> {
    requireWorkspaceFor(mode, agent);
    if (mode === 'shared-folder') return mode;
    return (this.options.validateWorkspace ?? validateWorkerWorkspace)(this.store.root, agent);
  }
  /** Supplies instructions once per agent run, never once per tool operation. */
  async beforeRunInstructions(): Promise<string> {
    const generation = this.generation;
    try {
      const assertValid = this.validity();
      const { me, config } = await this.state();
      assertValid();
      if (!me) {
        this.invalidateWorkspace('worker is not configured');
        return 'Anonymous/unloaded worker: wait for coordinator configuration and separate reload; do not treat registration as authorization to work.';
      }
      const mode = await this.workspaceMode(config), turnedOff = config.requireWorktrees === false;
      assertValid();
      if (me.coordinator) {
        const identity = `Identity: ${me.name} (${me.sessionId}). Responsibility: ${me.description}.\nProject/configuration root: ${this.store.root}.`;
        if (mode === 'shared-folder') {
          const leftover = config.agents.filter(a => !a.coordinator && (a.worktree !== undefined || a.branch !== undefined)).map(a => a.name);
          const reason = turnedOff ? 'Worktrees are turned off for this project' : 'The project folder is not a Git repository';
          return `${identity}\nWorkspace mode: shared-folder. ${reason}; workers have no worktree or branch and every session works directly in this folder.` +
            (leftover.length ? `\nWorkers that still have a worktree or branch: ${JSON.stringify(leftover)}. They are not ready. Update each with intercom_configure_worker without worktree and branch, then call intercom_reload_worker. Do not assign work until configuration is successfully loaded.` : '');
        }
        const missing = config.agents.filter(a => !a.coordinator && (!a.worktree || !a.branch)).map(a => a.name);
        return identity +
          (missing.length ? `\nWorkers with incomplete configuration: ${JSON.stringify(missing)}. Check their actual worktrees and branches, update each with intercom_configure_worker, then call intercom_reload_worker. Do not assign work until configuration is successfully loaded. Do not guess missing values; ask the user if they cannot be established.` : '');
      }
      requireWorkspaceFor(mode, me);
      if (!this.responsibility) throw new Error(this.workspaceIssue ?? 'worker configuration is not loaded; successful reload required');
      if (!sameResponsibility(me, this.responsibility)) fail('worker configuration changed; successful reload required');
      const workspace = await this.validateWorkspace(me, mode);
      const fresh = await this.state();
      assertValid();
      if (!fresh.me || !sameResponsibility(me, fresh.me)) fail('worker configuration changed during validation; successful reload required');
      this.loadedWorkspace = workspace;
      this.workspaceIssue = undefined;
      if (workspace === 'shared-folder') return `Identity: ${me.name} (${me.sessionId}). Responsibility: ${me.description}.\nProject/configuration root: ${this.store.root}.\nWorkspace: you work directly in the project folder ${this.store.root}. ` +
        (turnedOff ? 'It is shared with every other session. Worktrees are turned off for this project, so in a Git repository every session also shares one checkout.' : 'It is shared with every other session and is not a Git repository.');
      return `Identity: ${me.name} (${me.sessionId}). Responsibility: ${me.description}.\nProject/configuration root: ${this.store.root}.\nWorktree: ${workspace.worktree}. Branch: ${workspace.branch}.\nChange files only in that worktree, on that branch. Your tools still start in the project root; use explicit worktree paths.`;
    } catch (error) {
      // Hook exceptions are not an execution gate in Pi: always return explicit
      // not-ready instructions instead of silently dropping the operating rules.
      const reason = error instanceof Error ? error.message : 'worker configuration validation failed';
      if (generation === this.generation) this.invalidateWorkspace(reason);
      return `Intercom NOT READY: ${reason}\nDo not continue assigned work. Report the configuration problem to the coordinator and wait for correction and successful reload. Do not guess a workspace or fall back to the project root.`;
    }
  }
  /** Never blocks startup or configuration loading: one short notice, then continue. */
  private async nameCoordinatorTab(assertValid: () => void): Promise<void> {
    try { await this.host.setTabName?.(COORDINATOR_TAB); }
    catch (error) {
      assertValid();
      this.host.notify(`Coordinator tab was not renamed to ${COORDINATOR_TAB}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  async reload(): Promise<void> {
    const generation = this.generation;
    const record = this.captureObserver();
    const assertValid = this.validity();
    try {
      const { me, config } = await this.state();
      assertValid();
      if (!me) fail('worker not configured; configure_worker must run before reload_worker');
      if (!me.coordinator && this.host.busy()) fail('worker configuration reload requires an idle worker');
      this.invalidateWorkspace('configuration reload has not completed');
      const workspace = me.coordinator ? undefined : await this.validateWorkspace(me, await this.workspaceMode(config));
      assertValid();
      const selection = config.models?.[me.coordinator ? 'coordinator' : 'worker'];
      await this.applyConfiguredModel(selection);
      assertValid();
      // Coordinator is a routing identity: its Pi session name stays the user's and
      // only its Herdr tab is named. Workers take their configured name for both.
      if (!me.coordinator) await this.host.setName(me.name);
      else if (config.multiplexer === 'herdr') await this.nameCoordinatorTab(assertValid);
      const fresh = await this.state();
      assertValid();
      if (!fresh.me || !sameResponsibility(me, fresh.me)) fail('configuration changed during reload; reload again when idle');
      if (!me.coordinator && this.host.busy()) fail('worker became busy during reload; reload again when idle');
      this.responsibility = { ...me };
      this.loadedWorkspace = workspace;
      this.workspaceIssue = undefined;
      record('config.reloaded', { role: me.coordinator ? 'coordinator' : 'worker' });
      this.host.notify(`Intercom responsibility loaded for ${me.name}; no work turn started.`);
    } catch (error) {
      if (generation === this.generation) this.invalidateWorkspace(error instanceof Error ? error.message : 'configuration reload failed');
      throw error;
    }
  }
  async transmit(to: string, kind: Kind, payload: Record<string, unknown> = {}, shown: Pick<EventMetadata, 'subject' | 'reportStatus'> = {}): Promise<void> {
    const record = this.captureObserver();
    const assertValid = this.validity();
    const { id, config } = await this.state();
    assertValid();
    const target = named(config, to), correlationId = randomUUID();
    if (['message', 'reload'].includes(kind) && (this.handoff?.isClosing(target.sessionId) || fencedClose(target.closeJob))) fail('worker close is active or uncertain; new Intercom work is fenced');
    const metadata = { peerSessionId: target.sessionId, peerName: target.name, correlationId, kind };
    record('transport.send', { ...metadata, outcome: 'attempted' });
    try {
      await (this.options.send ?? send)(target.port, { version: 1, from: id, to: target.sessionId, kind, payload, correlationId });
      record('transport.receipt', { ...metadata, ...shown, outcome: 'http_receipt' });
    } catch (error) {
      record('transport.failed', { ...metadata, outcome: 'failed', errorCode: observationError(error) });
      throw error;
    }
  }
  async report(): Promise<void> {
    const assertValid = this.validity();
    const { config, me } = await this.state();
    assertValid();
    if (me?.coordinator) fail('report_status is worker-only');
    if (!this.endpoint) fail('endpoint unavailable');
    await this.transmit(coordinator(config).name, 'status', { port: this.endpoint.port, busy: this.host.busy(),
      worktree: me?.worktree, branch: me?.branch,
      workspaceState: this.responsibility && this.loadedWorkspace && me && sameResponsibility(me, this.responsibility) ? 'loaded' : 'not_ready' });
  }
  async receive(message: Envelope): Promise<void> {
    const record = this.captureObserver();
    const metadata = { peerSessionId: message.from, correlationId: message.correlationId, kind: message.kind };
    record('transport.received', metadata);
    try { await this.handleReceive(message); }
    catch (error) {
      record('transport.rejected', { ...metadata, outcome: 'handler_failed', errorCode: observationError(error) });
      throw error;
    }
  }
  private async handleReceive(message: Envelope): Promise<void> {
    const record = this.captureObserver();
    const assertValid = this.validity();
    const receivedFence = message.kind === 'status' ? this.resumeFences.get(message.from) : undefined;
    const eligibleAnnouncement = receivedFence?.submitted ? receivedFence : undefined;
    const { id, config, me } = await this.state();
    assertValid();
    if (message.to !== id) fail('recipient session ID mismatch (stale endpoint)');
    const sender = config.agents.find(a => a.sessionId === message.from);
    const busy = this.host.busy();
    const metadata = { peerSessionId: message.from, peerName: sender?.name, correlationId: message.correlationId, kind: message.kind, busy };
    const notify = (purpose: string, content: string) => {
      assertValid();
      record('host.submission', { ...metadata, outcome: 'attempted' });
      try {
        this.host.deliver(`[Intercom ${purpose} from ${sender?.name ?? 'unconfigured worker'} (${message.from})]\n${content}`, busy);
        // A synchronous return is not Pi queue acceptance or model completion.
        record('host.submission', { ...metadata, outcome: 'returned' });
      } catch (error) {
        record('host.submission', { ...metadata, outcome: 'failed', errorCode: observationError(error) });
        throw error;
      }
    };
    if (HANDOFF_KINDS.includes(message.kind)) {
      if (!this.handoff || !me || (!me.coordinator && !this.responsibility)) fail('handoff requires a configured, responsibility-loaded worker');
      await this.handoff.receive(message.kind as HandoffKind, message.from, message.payload); return;
    }
    if (message.kind === 'registration' || message.kind === 'status') {
      requireCoordinator(config, id);
      if (sender?.coordinator) fail('coordinator cannot report as worker');
      if (message.kind === 'registration') {
        const projectDirectory = await directory(this.store.root, message.payload.projectDirectory as string);
        // No pending map, placeholder or configuration mutation.
        record('registration.received', { ...metadata, port: message.payload.port as number });
        notify('registration', JSON.stringify({ sessionId: message.from, port: message.payload.port, projectDirectory }) + '\nThis is connection information, not a work assignment. Configure explicitly, then reload separately.');
      } else {
        const mode = await this.workspaceMode(config);
        assertValid();
        // Shared-folder workers are complete without workspace fields; a leftover field is never accepted as loaded.
        const complete = !!sender && (mode === 'worktrees' ? !!(sender.worktree && sender.branch) : sender.worktree === undefined && sender.branch === undefined);
        if (sender) await this.store.update(id, c => {
          const entry = c.agents.find(a => a.sessionId === message.from && !a.coordinator);
          if (entry) entry.port = message.payload.port as number;
        }, assertValid);
        assertValid();
        const fence = sender && this.resumeFences.get(sender.sessionId);
        if (fence && fence === eligibleAnnouncement) {
          fence.announced = true;
          if (!fence.inFlight) this.resumeFences.delete(sender!.sessionId);
        }
        record('status.received', { ...metadata, busy: message.payload.busy as boolean, port: message.payload.port as number });
        if (sender) record('config.changed', { operation: 'port_update', peerSessionId: message.from, port: message.payload.port as number, outcome: 'written' });
        notify('status', JSON.stringify({ sessionId: message.from, port: message.payload.port, busy: message.payload.busy, configured: !!sender,
          worktree: sender?.worktree, branch: sender?.branch,
          workspaceState: complete && message.payload.workspaceState === 'loaded' &&
            message.payload.worktree === sender.worktree && message.payload.branch === sender.branch ? 'loaded' : 'not_ready' }));
      }
      return;
    }
    if (message.kind === 'report') {
      requireCoordinator(config, id);
      if (!sender || sender.coordinator) fail('work reports require a configured worker sender');
      const payload = reportPayload(message.payload);
      if (this.pendingReports >= 64) fail('report queue full; no report stored');
      this.pendingReports++;
      const pending = this.reportWrites.then(async () => {
        assertValid();
        const fresh = await this.state();
        requireCoordinator(fresh.config, id);
        if (!fresh.config.agents.some(agent => agent.sessionId === message.from && !agent.coordinator)) fail('reporting worker is no longer configured');
        await saveWorkerReport(this.store.root, { version: 1, sessionId: message.from, ...payload, updatedAt: new Date().toISOString() }, assertValid);
        assertValid();
        // Retiring a report needs no decision: store it without waking the coordinator.
        if (payload.status === 'clear') return;
        try { notify('worker report', `${payload.status}: ${payload.summary}`); }
        catch { fail('Report stored, but coordinator notification failed or became uncertain; do not blindly resend'); }
      });
      this.reportWrites = pending.catch(() => {}).finally(() => { this.pendingReports--; });
      await pending;
      return;
    }
    if (message.kind === 'idle') {
      requireCoordinator(config, id);
      if (!sender || sender.coordinator) fail('idle notices require a configured worker sender');
      notify('worker idle', 'Turn ended without a report or message to you.'); return;
    }
    if (message.kind === 'message') {
      if (!sender || !me) fail('agent messaging requires configured sender and recipient; anonymous permissions TODO');
      if (!this.responsibility) fail('worker must load responsibility before receiving work');
      if (!me.coordinator && !sameResponsibility(me, this.responsibility)) fail('worker configuration changed; successful reload required before receiving work');
      if (this.handoff?.workerClosing || fencedClose(me.closeJob)) fail('worker close is active or uncertain; new Intercom work is fenced');
      notify('agent message', message.payload.message as string);
      if (sender.coordinator && !me.coordinator) this.owesCoordinator = true;
      return;
    }
    if (!sender?.coordinator) fail('control requires current coordinator sender session ID');
    if (me?.coordinator) fail('worker control cannot target coordinator');
    if (message.kind === 'stop' || message.kind === 'close') fail(UNSUPPORTED_CANCELLATION);
    if (message.kind === 'reload') {
      if (this.handoff?.workerClosing || fencedClose(me?.closeJob)) fail('worker close is active or uncertain; reload is fenced');
      await this.reload(); return;
    }
    if (message.kind === 'request_status') {
      // Independent one-way report, never a synchronous status in the HTTP response.
      setImmediate(() => {
        try { assertValid(); } catch { return; } // Closed/replaced requests cannot report for a new lifecycle.
        void this.report().catch(e => {
          try { assertValid(); } catch { return; }
          this.host.notify(`Status report failed: ${String(e)}`);
        });
      });
      return;
    }
    fail('unsupported control');
  }
  async tool(operation: string, args: Record<string, unknown>, toolCallId?: string): Promise<unknown> {
    const record = this.captureObserver();
    const assertValid = this.validity();
    const { id, config, me } = await this.state();
    assertValid();
    if (operation === 'worker_status') {
      if (!me) fail('worker_status requires a configured session');
      const snapshot = await readObservationSnapshot(this.store.root);
      assertValid();
      if (args.probe !== undefined && typeof args.probe !== 'boolean') fail('probe must be a boolean');
      const pageOptions = { name: args.name as string | undefined, offset: args.offset as number | undefined, limit: args.limit as number | undefined, workspaceMode: await this.workspaceMode(config) };
      assertValid();
      const page = workerStatusPage(snapshot, pageOptions);
      if (!args.probe) return page;
      const ids = new Set(page.workers.map(worker => worker.sessionId));
      snapshot.connections = await probeWorkers(snapshot.config?.agents.filter(agent => !agent.coordinator && ids.has(agent.sessionId)) ?? [], { signal: this.probeController.signal });
      assertValid();
      return workerStatusPage(snapshot, pageOptions);
    }
    if (operation === 'list') {
      if (!me) fail('anonymous intercom_list permissions unresolved (TODO); no coordinator privileges');
      // The update timestamp is extension bookkeeping, not something the model needs.
      const { lastUpdateCheck: _bookkeeping, ...saved } = config;
      const roster = { ...saved, agents: config.agents.map(({ dashboardPort: _retired, ...agent }) => agent) };
      return await this.workspaceMode(config) === 'shared-folder' ? { ...roster, workspace: 'shared project folder; workers have no worktree or branch' } : roster;
    }
    if (operation === 'report_handoff') {
      if (!me || me.coordinator || !this.responsibility || !this.handoff) fail('report_handoff requires a configured, responsibility-loaded worker');
      return this.handoff.report(args.jobId, args.summary, toolCallId);
    }
    if (operation === 'report_status') { await this.report(); return { accepted: true }; }
    if (operation === 'report_work') {
      if (!me || me.coordinator || (!this.responsibility && !(this.workspaceIssue && args.status === 'blocked'))) fail('report_work requires a configured, responsibility-loaded worker (or blocked configuration report)');
      const payload = reportPayload(args);
      if (payload.status === 'clear' && (args.subject ?? '') !== '') fail('clear takes no subject');
      const subject = payload.status === 'clear' ? undefined : subjectText(args.subject);
      await this.transmit(coordinator(config).name, 'report', payload, { subject, reportStatus: payload.status });
      if (payload.status !== 'clear') this.owesCoordinator = false;
      return { accepted: true, coordinatorEvaluation: 'not awaited' };
    }
    if (operation === 'send') {
      if (!me) fail('anonymous/unloaded worker cannot send agent messages (permissions TODO)');
      const recipient = named(config, args.to as string);
      if (!this.responsibility && !(this.workspaceIssue && recipient.coordinator)) fail('anonymous/unloaded worker cannot send agent messages (permissions TODO)');
      text(args.message, 'message', 48000);
      const subject = subjectText(args.subject);
      if (this.handoff?.workerClosing || fencedClose(me.closeJob) || this.handoff?.isClosing(recipient.sessionId) || fencedClose(recipient.closeJob)) fail('worker close is active or uncertain; new Intercom work is fenced');
      await this.transmit(args.to as string, 'message', { message: args.message }, { subject });
      if (recipient.coordinator) this.owesCoordinator = false;
      // The message is handed off. The daily check runs on its own and never changes this result.
      if (me.coordinator) this.startUpdateCheck(config.lastUpdateCheck);
      return { accepted: true, completion: 'not awaited' };
    }
    requireCoordinator(config, id);
    if (operation === 'configure_models') {
      const keys = Object.keys(args);
      if (!keys.length || keys.some(k => !['coordinator', 'worker'].includes(k))) fail('configure_models requires coordinator and/or worker only');
      const patch = Object.fromEntries(Object.entries(args).filter(([, value]) => value !== null));
      validateModels(patch);
      const updated = await this.store.update(id, current => {
        const models: ModelSettings = { ...current.models };
        for (const role of keys as (keyof ModelSettings)[]) {
          if (args[role] === null) delete models[role];
          else models[role] = patch[role] as ModelSelection;
        }
        validateModels(models);
        current.models = models;
      }, assertValid);
      assertValid();
      return { written: true, models: updated.models, applied: false, appliesOn: 'startup or idle responsibility reload' };
    }
    if (operation === 'configure_monitor') {
      const keys = Object.keys(args);
      if (!keys.length || keys.some(key => !['autoOpen', 'placement'].includes(key))) fail('configure_monitor requires autoOpen and/or placement only');
      validateMonitorSettings({ ...monitorSettings(config), ...args });
      const updated = await this.store.update(id, current => {
        current.monitor = { ...monitorSettings(current), ...args } as MonitorSettings;
        validateMonitorSettings(current.monitor);
      }, assertValid);
      assertValid();
      return { written: true, monitor: monitorSettings(updated), paneEffects: false };
    }
    if (operation === 'configure_workspace') {
      if (Object.keys(args).length !== 1 || typeof args.requireWorktrees !== 'boolean') fail('configure_workspace requires requireWorktrees: true or false only');
      // Writes the setting only: workers are neither reconfigured nor reloaded. "On" removes the
      // setting, so the mode is detected again and stays shared-folder outside a repository.
      const updated = await this.store.update(id, current => {
        if (args.requireWorktrees) delete current.requireWorktrees;
        else current.requireWorktrees = false;
      }, assertValid);
      assertValid();
      const workspaceMode = await this.workspaceMode(updated).catch(() => 'undetermined');
      assertValid();
      return { written: true, requireWorktrees: updated.requireWorktrees !== false, workspaceMode, workersReloaded: false };
    }
    if (operation === 'open_monitor' || operation === 'close_monitor') {
      return this.operateMonitor(operation, args);
    }
    if (operation === 'stop_worker') fail(UNSUPPORTED_CANCELLATION);
    if (operation === 'configure_worker') {
      const assertConfigurable = () => {
        assertValid();
        if (this.handoff?.isClosing(args.sessionId as string) || this.resumeFences.has(args.sessionId as string)) fail('worker lifecycle operation is in flight; configuration is fenced');
      };
      assertConfigurable();
      const relative = await directory(this.store.root, args.projectDirectory as string);
      assertConfigurable();
      const mode = await this.workspaceMode(config);
      assertConfigurable();
      const candidate: Agent = { sessionId: args.sessionId as string, name: args.name as string, description: args.description as string,
        port: args.port as number, projectDirectory: relative, worktree: args.worktree as string | undefined, branch: args.branch as string | undefined, coordinator: false };
      if (candidate.sessionId === id) fail('cannot configure coordinator as worker');
      const previous = config.agents.find(a => a.sessionId === candidate.sessionId);
      if (fencedClose(previous?.closeJob)) fail('worker close is active or uncertain; configuration is fenced');
      requireWorkspaceFor(mode, candidate);
      validateConfig({ ...config, agents: [...config.agents.filter(a => a.sessionId !== candidate.sessionId), candidate] });
      if (previous?.worktree && previous.branch && (previous.worktree !== candidate.worktree || previous.branch !== candidate.branch)) {
        // A last-observed activity log is not a live idle check. Unknown or
        // unreachable workers cannot authorize changing an existing workspace.
        const connection = await (this.options.probe ?? probeWorker)(previous, { signal: this.probeController.signal });
        assertConfigurable();
        if (connection.state !== 'connected' || connection.busy !== false) fail('worktree/branch changes require a verified idle worker; busy or unknown worker refused');
      }
      await this.store.configure(id, args as unknown as Omit<Agent, 'coordinator'>, assertConfigurable, current => {
        if (JSON.stringify(current ?? null) !== JSON.stringify(previous ?? null)) fail('worker configuration changed during configure check; no update written');
      }, mode);
      record('config.changed', { operation: 'configure_worker', peerSessionId: args.sessionId as string, peerName: args.name as string, outcome: 'written' });
      return { written: true, reloaded: false };
    }
    if (operation === 'set_multiplexer') {
      await this.store.update(id, c => { c.multiplexer = args.multiplexer as Config['multiplexer']; }, assertValid);
      record('config.changed', { operation: 'set_multiplexer', outcome: 'written' }); return { written: true };
    }
    if (operation === 'create_worker') {
      const relative = await directory(this.store.root, (args.projectDirectory as string | undefined) ?? '.');
      assertValid();
      if (relative !== '.') fail('worker working directory must equal the config root; subdirectory launches would read a forbidden parent config');
      return this.launchObserved({ multiplexer: config.multiplexer, cwd: path.resolve(this.store.root, relative), workspaceRoot: this.store.root });
    }
    const target = named(config, args.to as string);
    if (target.coordinator) fail('operation requires a worker target');
    if (operation === 'close_worker') {
      if (!this.options.closeProvider || !this.handoff || config.multiplexer !== 'herdr') fail('Owned-pane close requires supported Linux Herdr provider; no closure attempted');
      if (this.resumeFences.has(target.sessionId)) fail('resume is in flight; close is fenced');
      if (fencedClose(target.closeJob) && !this.handoff.isClosing(target.sessionId)) fail('worker close is active or uncertain; close is fenced');
      return { job: await this.handoff.request(target), completion: 'not awaited', contract: 'best-effort owned-pane closure; not all-child-process termination' };
    }
    if (['reload_worker', 'resume_worker', 'remove_worker'].includes(operation) && (this.handoff?.isClosing(target.sessionId) || fencedClose(target.closeJob))) fail('worker close is active or uncertain; operation is fenced');
    if (operation === 'reload_worker' || operation === 'request_status') {
      await this.transmit(target.name, operation === 'reload_worker' ? 'reload' : 'request_status');
      return { accepted: true, completion: 'not awaited' };
    }
    if (operation === 'resume_worker') {
      await this.validateWorkspace(target, await this.workspaceMode(config));
      assertValid();
      if (args.confirmClosed !== true) fail('Resume requires explicit user confirmation that the previous worker session is closed (confirmClosed:true). Disconnected alone is not proof of closure.');
      if (this.resumeFences.has(target.sessionId)) fail('Resume already in flight or awaiting worker status; outcome may be uncertain. Inspect the worker before any retry; no automatic relaunch.');
      const relative = await directory(this.store.root, target.projectDirectory);
      assertValid();
      if (relative !== '.') fail('worker working directory must equal the config root; subdirectory resumes would read a forbidden parent config');
      const cwd = path.resolve(this.store.root, relative);
      // Directory validation is read-only; recheck admission after that await.
      if (this.resumeFences.has(target.sessionId)) fail('Resume already in flight or awaiting worker status; outcome may be uncertain. Inspect the worker before any retry; no automatic relaunch.');
      if (this.handoff?.isClosing(target.sessionId)) fail('worker close is active or uncertain; resume is fenced');
      const fence = { inFlight: true, submitted: false, announced: false };
      this.resumeFences.set(target.sessionId, fence);
      let completed = false;
      try {
        const connection = await (this.options.probe ?? probeWorker)(target, { signal: this.probeController.signal });
        assertValid();
        if (connection.state === 'connected') fail('Worker endpoint is still connected; refusing to resume the same session twice.');
        const fresh = await this.state();
        assertValid();
        requireCoordinator(fresh.config, id);
        const current = fresh.config.agents.find(agent => agent.sessionId === target.sessionId && !agent.coordinator);
        if (!current || current.port !== target.port || !sameResponsibility(current, target)) fail('Worker configuration changed during resume check; no launch submitted.');
        if (this.handoff?.isClosing(target.sessionId) || fencedClose(current.closeJob)) fail('worker close is active or uncertain; resume is fenced');
        fence.submitted = true;
        const result = await this.launchObserved({ multiplexer: fresh.config.multiplexer, cwd, workspaceRoot: this.store.root, sessionId: current.sessionId });
        completed = true;
        return result;
      } finally {
        fence.inFlight = false;
        if ((!fence.submitted || (completed && fence.announced)) && this.resumeFences.get(target.sessionId) === fence) this.resumeFences.delete(target.sessionId);
      }
    }
    if (operation === 'remove_worker') {
      // No live process claim: the caller must explicitly ensure closure first.
      await this.store.update(id, c => {
        const current = c.agents.find(a => a.sessionId === target.sessionId);
        if (this.handoff?.isClosing(target.sessionId) || this.resumeFences.has(target.sessionId) || fencedClose(current?.closeJob)) fail('worker lifecycle operation is active or uncertain; removal is fenced');
        c.agents = c.agents.filter(a => a.sessionId !== target.sessionId);
      }, assertValid);
      record('config.changed', { operation: 'remove_worker', peerSessionId: target.sessionId, peerName: target.name, outcome: 'removed' });
      return { removed: true, processStopped: false, sessionDeleted: false };
    }
    fail(`unknown operation ${operation}`);
  }
  private startUpdateCheck(last: string | undefined): void {
    const update = this.options.update;
    if (!update || this.updateCheck) return;
    let now: number;
    try { now = (update.now ?? Date.now)(); if (!checkDue(last, now)) return; } catch { return; }
    const check: Promise<void> = this.checkForUpdate(update, now).catch(() => { /* Silent: next attempt in the next daily window. */ })
      .finally(() => { if (this.updateCheck === check) this.updateCheck = undefined; });
    this.updateCheck = check;
  }
  /** Notices go to the Pi UI only. Nothing is delivered to the model's conversation. */
  private async checkForUpdate(update: UpdateOperations, now: number): Promise<void> {
    const assertValid = this.validity(), id = this.id(), root = this.store.root;
    if (!await update.managed(root)) return;
    assertValid();
    // Record the attempt before checking, inside the serialized config update: an offline
    // machine tries once a day, and a second check that raced this one stops here.
    await this.store.update(id, config => {
      if (!checkDue(config.lastUpdateCheck, now)) fail('update check is not due');
      config.lastUpdateCheck = new Date(now).toISOString();
    }, assertValid);
    assertValid();
    const latest = await update.latest();
    assertValid();
    if (!newer(latest, update.current)) return;
    let installed = await update.installed();
    assertValid();
    if (newer(latest, installed)) {
      let failed = false;
      try { await update.install(root); } catch { failed = true; }
      assertValid();
      // Another project's coordinator can run the same update at the same moment, and npm then fails
      // one of them although the package was installed. What is on disk decides, not the exit code.
      try { installed = await update.installed(); } catch (error) { if (!failed) throw error; }
      assertValid();
      if (failed && newer(latest, installed)) {
        this.host.notify(`Intercom ${latest} is available but could not be installed automatically. Run \`pi update ${UPDATE_SOURCE}\` yourself, then Pi /reload in every session.`);
        return;
      }
    }
    // A pinned version or an unchanged folder is neither an install nor a failure.
    if (!newer(installed, update.current)) return;
    this.host.notify(`Intercom ${installed} is installed; this session still runs ${update.current}. Run Pi /reload in every session, coordinator and workers, and reopen the worker overview.`);
  }
  private async launchObserved(request: LaunchRequest): Promise<unknown> {
    const record = this.captureObserver();
    const metadata: EventMetadata = { operation: request.sessionId ? 'resume_worker' : 'create_worker', peerSessionId: request.sessionId };
    record('launch.result', { ...metadata, outcome: 'attempted' });
    try {
      const result = await this.options.launch(request);
      record('launch.result', { ...metadata, outcome: 'returned' });
      return result;
    } catch (error) {
      record('launch.result', { ...metadata, outcome: 'failed', errorCode: observationError(error) });
      throw error;
    }
  }
}
