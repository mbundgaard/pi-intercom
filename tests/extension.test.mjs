import test from 'node:test';
import { workspaceFields, createGitWorkspace, git } from './workspace-fixture.mjs';
import { logWritersClosed } from './log-teardown.mjs';
import assert from 'node:assert/strict';
import extension, { readPackagedRules } from '../dist/index.js';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { AgentSession } from '@earendil-works/pi-coding-agent';
import { mkdtemp, mkdir, rm, access, writeFile, readFile, realpath } from 'node:fs/promises';
import { Server } from 'node:net';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ConfigStore } from '../dist/config.js';
import { Intercom } from '../dist/runtime.js';
import { listen, send } from '../dist/transport.js';
import { readObservationSnapshot } from '../dist/snapshot.js';
import { SUBJECT_MAX } from '../dist/subject.js';

// These exercise the Windows/Linux adapter, but never construct a Pi host or launch a process.
async function adapter(t, { repository = true } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'intercom-quality-adapter-'));
  if (repository) await createGitWorkspace(root);
  // Never let a mocked worker use the real host terminal or desktop connection.
  const isolatedKeys = Object.keys(process.env).filter(key => key.startsWith('HC_') || key.startsWith('HERDR_'));
  const inheritedHerdr = new Map(isolatedKeys.map(key => [key, process.env[key]]));
  for (const key of isolatedKeys) delete process.env[key];
  const tools = new Map(), events = new Map(), flags = new Map(), flagValues = new Map(), messages = [], notices = [], names = [], widgets = [];
  let id = 'adapter-coordinator', idle = true, name = '', failName = false;
  const pi = {
    registerTool: tool => tools.set(tool.name, tool), on: (event, handler) => events.set(event, handler),
    registerFlag: (name, options) => flags.set(name, options), getFlag: name => flagValues.get(name),
    getSessionName: () => name,
    setSessionName: value => { if (failName) throw new Error('injected name failure'); name = value; names.push(value); },
    sendUserMessage: (content, options) => messages.push({ content, options }),
  };
  extension(pi);
  const ctx = { cwd: root, mode: 'tui', isProjectTrusted: () => true, isIdle: () => idle,
    sessionManager: { getSessionId: () => id, getBranch: () => [], getSessionFile: () => undefined }, ui: { notify: (text, level) => notices.push({ text, level }),
      setWidget: (...args) => widgets.push(args) } };
  t.after(async () => {
    try { await events.get('session_shutdown')(); }
    finally {
      for (const key of Object.keys(process.env)) if (key.startsWith('HC_') || key.startsWith('HERDR_')) delete process.env[key];
      for (const [key, value] of inheritedHerdr) if (value !== undefined) process.env[key] = value;
      await logWritersClosed();
      await rm(root, { recursive: true, force: true });
    }
  });
  return { root, ctx, tools, events, flags, messages, notices, names, widgets,
    setRootFlag: value => flagValues.set('intercom-root', value),
    setId: value => { id = value; }, setIdle: value => { idle = value; }, failName: value => { failName = value; },
    setDelivery: deliver => { pi.sendUserMessage = deliver; },
    setModelAdapter: (find, set) => { ctx.modelRegistry = { find }; pi.setModel = set; },
    // Existing active-runtime tests opt in explicitly. Passive startup is tested separately.
    start: async () => {
      await events.get('session_start')({}, ctx);
      if (flagValues.get('intercom-root') === undefined && !await access(path.join(ctx.cwd, '.pi-intercom', 'config.json')).then(() => true, () => false))
        await tools.get('intercom_activate').execute('activate-test', {}, undefined, undefined, ctx);
    },
    passiveStart: () => events.get('session_start')({}, ctx),
    prompt: () => events.get('before_agent_start')({ systemPrompt: 'Original system prompt' }, ctx),
    invoke: (operation, args = {}) => tools.get(`intercom_${operation}`).execute('test', args, undefined, undefined, ctx) };
}
const supportedHost = { skip: !['win32', 'linux'].includes(process.platform) ? 'Windows/Linux extension startup adapter' : false };

test('configless startup is inactive until explicit activation, which is idempotent', supportedHost, async t => {
  const a = await adapter(t);
  await a.passiveStart(); await a.passiveStart();
  await assert.rejects(access(path.join(a.root, '.pi-intercom')));
  assert.deepEqual(a.names, []); assert.deepEqual(a.messages, []); assert.deepEqual(a.notices, []);
  assert.equal(await a.prompt(), undefined);
  await assert.rejects(a.invoke('list'), /inactive/);
  const activated = JSON.parse((await a.invoke('activate')).content[0].text);
  assert.equal(activated.role, 'coordinator');
  const store = new ConfigStore(a.root), before = await store.read();
  assert.equal(before.agents[0].sessionId, 'adapter-coordinator');
  await a.invoke('activate'); assert.deepEqual(await store.read(), before);
  await a.passiveStart();
  assert.match((await a.prompt()).systemPrompt, /Identity: Coordinator/);
  assert.equal((await store.read()).agents[0].sessionId, 'adapter-coordinator');
  a.setId('later-session'); await a.passiveStart();
  assert.match((await a.prompt()).systemPrompt, /Anonymous\/unloaded worker/);
  assert.equal(JSON.parse((await a.invoke('activate')).content[0].text).role, 'anonymous');
  assert.equal((await store.read()).agents[0].sessionId, 'adapter-coordinator');
});

test('ancestor config does not activate a child project; malformed config is never overwritten', supportedHost, async t => {
  const a = await adapter(t), store = new ConfigStore(a.root);
  await store.initialize('parent-coordinator', 12345);
  const child = path.join(a.root, 'child'); await mkdir(child); a.ctx.cwd = child;
  await a.passiveStart(); assert.equal(await a.prompt(), undefined);
  await assert.rejects(access(path.join(child, '.pi-intercom')));
  await a.invoke('activate');
  assert.equal((await new ConfigStore(child).read()).agents[0].sessionId, 'adapter-coordinator');
  assert.equal((await store.read()).agents[0].sessionId, 'parent-coordinator');
  await a.events.get('session_shutdown')();
  await writeFile(new ConfigStore(child).file, '{broken');
  await a.passiveStart();
  await assert.rejects(a.invoke('activate'));
  assert.equal(await readFile(new ConfigStore(child).file, 'utf8'), '{broken');
});

test('adapter without root flag ignores ancestor config and inherited root env', supportedHost, async t => {
  const a = await adapter(t), store = new ConfigStore(a.root);
  await store.initialize('parent-coordinator', 12345);
  const before = await readFile(store.file, 'utf8');
  const child = path.join(a.root, 'independent-child'); await mkdir(child);
  const oldEnv = process.env.PI_INTERCOM_ROOT;
  process.env.PI_INTERCOM_ROOT = a.root;
  t.after(() => { if (oldEnv === undefined) delete process.env.PI_INTERCOM_ROOT; else process.env.PI_INTERCOM_ROOT = oldEnv; });
  a.ctx.cwd = child; await a.start();
  assert.equal((await new ConfigStore(child).read()).agents[0].sessionId, 'adapter-coordinator');
  assert.equal(await readFile(store.file, 'utf8'), before);
  assert.match((await a.prompt()).systemPrompt, /Identity: Coordinator/);
});
test('explicit CLI root equal to cwd survives replacement but never widens changed cwd', supportedHost, async t => {
  const a = await adapter(t), registrations = [];
  const coordinator = await listen(undefined, async message => { registrations.push(message); });
  t.after(() => coordinator.close());
  await new ConfigStore(a.root).initialize('workspace-coordinator', coordinator.port);
  a.setRootFlag(a.root); a.setId('same-root-worker'); await a.start();
  assert.equal(registrations[0].from, 'same-root-worker');
  assert.match((await a.prompt()).systemPrompt, /Anonymous\/unloaded worker/);
  a.setId('replacement-worker'); await a.start();
  assert.equal(registrations.at(-1).from, 'replacement-worker');
  const child = path.join(a.root, "worker O'Brien"); await mkdir(child);
  a.ctx.cwd = child; await a.start();
  await assert.rejects(a.invoke('list'), /not initialized/);
  assert.ok(a.notices.some(notice => notice.level === 'error'));
  await assert.rejects(access(path.join(child, '.pi-intercom')), /ENOENT/);
});
test('explicit parent root rejects before reading valid parent config or creating resources', supportedHost, async t => {
  const a = await adapter(t), store = new ConfigStore(a.root);
  await store.initialize('parent-coordinator', 12345);
  const before = await readFile(store.file, 'utf8');
  const child = path.join(a.root, 'child'); await mkdir(child);
  a.ctx.cwd = child; a.setRootFlag(a.root);
  const originalRead = ConfigStore.prototype.read, originalListen = Server.prototype.listen;
  let reads = 0, listens = 0;
  ConfigStore.prototype.read = async function() { reads++; return originalRead.call(this); };
  Server.prototype.listen = function() { listens++; assert.fail('no listener for parent root'); };
  try { await a.start(); }
  finally { ConfigStore.prototype.read = originalRead; Server.prototype.listen = originalListen; }
  assert.equal(reads, 0); assert.equal(listens, 0);
  await assert.rejects(a.invoke('list'), /not initialized/);
  assert.equal(await readFile(store.file, 'utf8'), before);
  await assert.rejects(access(path.join(child, '.pi-intercom')), /ENOENT/);
});
test('empty, relative or configless explicit roots never fall back or start a listener', supportedHost, async t => {
  const a = await adapter(t), originalListen = Server.prototype.listen;
  Server.prototype.listen = function() { assert.fail('invalid root must fail before listening'); };
  try {
    for (const root of ['', '.', a.root]) {
      a.setRootFlag(root); await a.start();
      await assert.rejects(a.invoke('list'), /not initialized/);
      await assert.rejects(access(path.join(a.root, '.pi-intercom')), /ENOENT/);
    }
  } finally { Server.prototype.listen = originalListen; }
});

test('empty roster skips monitor; first registered worker requests it without probing liveness', supportedHost, async t => {
  const a = await adapter(t); await a.start();
  assert.equal(a.widgets.length, 0);
  assert.equal(a.messages.length, 0);
  assert.equal(a.notices.some(n => /monitor|Herdr/i.test(n.text)), false);
  await a.invoke('configure_worker', {...workspaceFields,sessionId:'saved-worker',name:'Builder',description:'Saved worker',port:12346,projectDirectory:'.'});
  assert.ok(a.notices.some(n => /not inside Herdr/.test(n.text)));
  await a.invoke('send', {to:'Coordinator',subject: 'Test subject', message:'Messaging works without monitor'});
  assert.equal(a.messages.length, 1);
  const count = a.notices.filter(n => /monitor|Herdr/i.test(n.text)).length;
  a.setId('monitor-replacement-worker'); await a.start();
  assert.equal(a.widgets.length, 0);
  assert.equal(a.notices.filter(n => /monitor|Herdr/i.test(n.text)).length, count, 'worker sessions do not request a monitor');
});

test('monitor settings suppress automatic opening; explicit tools use runtime guards without live Herdr', supportedHost, async t => {
  const a = await adapter(t), store = new ConfigStore(a.root);
  await store.initialize('adapter-coordinator', 12345);
  await store.update('adapter-coordinator', config => { config.monitor = { autoOpen: false, placement: 'new-tab' }; });
  await store.configure('adapter-coordinator', {...workspaceFields,sessionId:'saved-worker',name:'Worker',description:'Saved',port:12346,projectDirectory:'.'});
  await a.start();
  assert.equal(a.notices.some(n => /monitor|Herdr/i.test(n.text)), false);
  await a.invoke('configure_worker', {...workspaceFields,sessionId:'other-worker',name:'Other',description:'Saved',port:12347,projectDirectory:'.'});
  assert.equal(a.notices.some(n => /monitor|Herdr/i.test(n.text)), false);
  await a.invoke('configure_monitor', { autoOpen: true });
  assert.equal(a.notices.some(n => /monitor|Herdr/i.test(n.text)), false, 'settings alone never open a pane');
  const original = Intercom.prototype.tool;
  let opened;
  Intercom.prototype.tool = async function(operation, args, ...rest) {
    if (operation === 'open_monitor') {
      const previous = this.options.monitor.open;
      this.options.monitor.open = async request => { opened = request; request.assertCurrent(); return { outcome: 'test-opened' }; };
      try { return await original.call(this, operation, args, ...rest); }
      finally { this.options.monitor.open = previous; }
    }
    return original.call(this, operation, args, ...rest);
  };
  try {
    await assert.rejects(a.invoke('open_monitor'), /explicit monitor placement is required/);
    await assert.rejects(a.invoke('open_monitor', { placement: undefined }), /explicit monitor placement is required/);
    assert.equal(opened, undefined);
    await a.invoke('open_monitor', { placement: 'new-tab' });
    assert.equal(opened.placement, 'new-tab'); assert.equal(opened.sessionId, 'adapter-coordinator');
    assert.equal(opened.root, (await store.constructor.discover(a.root)).root);
    const closed = await a.invoke('close_monitor');
    assert.match(closed.content[0].text, /not inside Herdr/);
  } finally { Intercom.prototype.tool = original; }
});

test('automatic opening honors saved placement and explicit opening works with empty roster', supportedHost, async t => {
  const a = await adapter(t), store = new ConfigStore(a.root), original = Intercom.prototype.tool;
  const originalAuto = Intercom.prototype.autoOpenMonitor;
  const requests = [];
  Intercom.prototype.autoOpenMonitor = async function(guard) {
    const previous = this.options.monitor.open;
    this.options.monitor.open = async request => { request.assertCurrent(); requests.push(request); return { outcome: 'test-opened' }; };
    try { return await originalAuto.call(this, guard); }
    finally { this.options.monitor.open = previous; }
  };
  Intercom.prototype.tool = async function(operation, args, ...rest) {
    if (operation !== 'open_monitor') return original.call(this, operation, args, ...rest);
    const previous = this.options.monitor.open;
    this.options.monitor.open = async request => { request.assertCurrent(); requests.push(request); return { outcome: 'test-opened' }; };
    try { return await original.call(this, operation, args, ...rest); }
    finally { this.options.monitor.open = previous; }
  };
  try {
    await a.start(); assert.equal(requests.length, 0);
    await a.invoke('open_monitor', { placement: 'coordinator-tab' }); assert.equal(requests.length, 1); assert.equal(requests[0].placement, 'coordinator-tab');
    await a.invoke('configure_monitor', { placement: 'new-tab' }); assert.equal(requests.length, 1);
    await a.invoke('configure_worker', {...workspaceFields,sessionId:'saved-worker',name:'Worker',description:'Saved',port:12346,projectDirectory:'.'});
    assert.equal(requests.length, 2); assert.equal(requests[1].placement, 'new-tab');
    assert.deepEqual((await store.read()).monitor, { autoOpen: true, placement: 'new-tab' });
  } finally { Intercom.prototype.tool = original; Intercom.prototype.autoOpenMonitor = originalAuto; }
});

test('manual close fences in-flight automatic open and queued passes without retrying a lock refusal', supportedHost, async t => {
  const a = await adapter(t); await a.start();
  const original = Intercom.prototype.autoOpenMonitor, originalTool = Intercom.prototype.tool;
  let release, entered, secondWritten, attempts = 0, sideEffects = 0, closeAttempts = 0;
  const written = new Promise(resolve => { secondWritten = resolve; });
  Intercom.prototype.tool = async function(operation, args, ...rest) {
    const result = await originalTool.call(this, operation, args, ...rest);
    if (operation === 'configure_worker' && args.sessionId === 'second-worker') secondWritten();
    return result;
  };
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  Intercom.prototype.autoOpenMonitor = async function(guard) {
    attempts++;
    this.options.monitor.open = async request => { entered(); await gate; request.assertCurrent(); sideEffects++; return { outcome: 'test-opened' }; };
    this.options.monitor.close = async () => { closeAttempts++; throw new Error('Monitor locked; inspect before retry'); };
    return original.call(this, guard);
  };
  try {
    const first = a.invoke('configure_worker', {...workspaceFields,sessionId:'first-worker',name:'First',description:'Saved',port:12346,projectDirectory:'.'});
    await started;
    const second = a.invoke('configure_worker', {...workspaceFields,sessionId:'second-worker',name:'Second',description:'Saved',port:12347,projectDirectory:'.'});
    await written; await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(a.invoke('close_monitor'), /locked/);
    release(); await Promise.all([first, second]);
  } finally { release(); Intercom.prototype.autoOpenMonitor = original; Intercom.prototype.tool = originalTool; }
  assert.equal(sideEffects, 0); assert.equal(attempts, 1); assert.equal(closeAttempts, 1);
});

test('startup with a saved disconnected worker still requests monitor without renaming coordinator', supportedHost, async t => {
  const a = await adapter(t), store = new ConfigStore(a.root);
  await store.initialize('adapter-coordinator', 12345);
  await store.configure('adapter-coordinator', {...workspaceFields,sessionId:'offline-worker',name:'Offline',description:'Retained worker',port:12346,projectDirectory:'.'});
  await a.start();
  assert.ok(a.notices.some(n => /not inside Herdr/.test(n.text)));
  assert.deepEqual(a.names, []);
});

test('phase telemetry uses only public discriminants and never reads reasoning or tool payloads', supportedHost, async t => {
  const a = await adapter(t); await a.start();
  await a.events.get('agent_start')({}, a.ctx);
  const privatePayload = { get delta() { assert.fail('must not read reasoning'); }, type: 'thinking_delta' };
  await a.events.get('message_update')({ assistantMessageEvent: privatePayload, get message() { assert.fail('must not read message'); } }, a.ctx);
  await a.events.get('message_update')({ assistantMessageEvent: privatePayload }, a.ctx);
  await a.events.get('tool_execution_start')({ toolCallId: 't', toolName: 'read', get args() { assert.fail('must not read arguments'); } }, a.ctx);
  await a.events.get('tool_execution_end')({ toolCallId: 't', get result() { assert.fail('must not read result'); } }, a.ctx);
  await a.events.get('agent_settled')({}, a.ctx);
  await a.events.get('session_shutdown')();
  const snapshot = await readObservationSnapshot(a.root);
  const phases = snapshot.events.filter(e => e.event === 'host.activity');
  assert.deepEqual(phases.map(e => [e.phase, e.detail]), [
    ['working', 'processing'], ['thinking', 'thinking'], ['tool', 'reading_files'], ['working', 'processing'], ['idle', 'settled'],
  ]);
});

test('handoff settlement observes only persisted successful tool IDs and new input invalidates readiness', supportedHost, async t => {
  const a = await adapter(t); await a.start();
  const originalSettled = Intercom.prototype.workerSettled, originalStarted = Intercom.prototype.workerStarted;
  let ids, invalidations = 0;
  Intercom.prototype.workerSettled = function(value) { ids = [...value]; };
  Intercom.prototype.workerStarted = function() { invalidations++; };
  t.after(() => { Intercom.prototype.workerSettled = originalSettled; Intercom.prototype.workerStarted = originalStarted; });
  const privateBody = () => assert.fail('must not inspect message bodies or reasoning');
  a.ctx.sessionManager.getBranch = () => [
    {type:'message',message:{role:'assistant',get content(){return privateBody();}}},
    {type:'message',message:{role:'toolResult',toolCallId:'saved',isError:false,get content(){return privateBody();}}},
    {type:'message',message:{role:'toolResult',toolCallId:'failed',isError:true,get content(){return privateBody();}}},
    {type:'custom',get message(){return privateBody();}},
  ];
  await a.events.get('input')({},a.ctx);
  await a.events.get('agent_start')({},a.ctx);
  await a.events.get('agent_settled')({},a.ctx);
  assert.equal(invalidations,2); assert.deepEqual(ids,['saved']);
});

test('SDK blocks nested handoff execution while top-level persisted-result proof remains valid', supportedHost, async t => {
  const a = await adapter(t); await a.start();
  const definition = a.tools.get('intercom_report_handoff');
  assert.equal(definition.exposure, 'model-only');
  for (const [name, tool] of a.tools) if (name !== definition.name) assert.equal(tool.exposure, 'direct');
  const originalTool = Intercom.prototype.tool, originalSettled = Intercom.prototype.workerSettled;
  let executions = 0, settledIds;
  Intercom.prototype.tool = async function(operation, _args, id) {
    executions++; assert.equal(operation, 'report_handoff'); assert.equal(id, 'top-level-handoff');
    return { saved: true, closure: 'awaiting_turn_settlement' };
  };
  Intercom.prototype.workerSettled = function(ids) { settledIds = [...ids]; };
  t.after(() => { Intercom.prototype.tool = originalTool; Intercom.prototype.workerSettled = originalSettled; });
  // Use the installed SDK's callable filter AND execution pipeline, not a copied
  // exposure rule: even a caller that knows the hidden name cannot invoke it.
  const sdk = AgentSession.prototype;
  assert.equal(typeof sdk._getCallableTools, 'function');
  assert.equal(typeof sdk._executeNestedToolCall, 'function');
  const host = {
    _toolDefinitions: new Map([...a.tools].map(([name, tool]) => [name, { definition: tool }])),
    _toolRegistry: new Map([...a.tools].map(([name, tool]) => [name, { ...tool,
      execute: (id, args, signal, update) => tool.execute(id, args, signal, update, a.ctx),
    }])),
    getActiveToolNames: () => [...a.tools.keys()],
    _getToolExposure: sdk._getToolExposure,
    _getCallableTools: sdk._getCallableTools,
    _findLastAssistantMessage: () => ({ role: 'assistant', content: [] }),
    agent: { toolExecution: 'parallel', state: { messages: [], tools: [] } },
    _extensionRunner: { emit: async () => {} }, _emit: () => {},
  };
  assert.ok(!host._getCallableTools().some(tool => tool.name === definition.name));
  assert.ok(host._getCallableTools().some(tool => tool.name === 'intercom_worker_status'));
  const result = await sdk._executeNestedToolCall.call(host, 'parent', definition.name, { jobId: 'job', summary: 'Public handoff' }, {});
  assert.equal(result.isError, true);
  assert.match(result.result.content[0].text, /not found/);
  assert.equal(executions, 0, 'nested invocation must not enter Intercom or save a handoff');
  await definition.execute('top-level-handoff', { jobId: 'job', summary: 'Public handoff' }, undefined, undefined, a.ctx);
  assert.equal(executions, 1);
  a.ctx.sessionManager.getBranch = () => [{ type: 'message', message: { role: 'toolResult', toolCallId: 'top-level-handoff', isError: false } }];
  await a.events.get('agent_settled')({}, a.ctx);
  assert.deepEqual(settledIds, ['top-level-handoff']);
});

test('single extension registers all agreed tools without starting resources in factory', async () => {
  const tools = new Map(), events = new Map(), flags = new Map();
  extension({ registerTool: t => tools.set(t.name, t), on: (name, handler) => events.set(name, handler),
    registerFlag: (name, options) => flags.set(name, options), getFlag: () => assert.fail('flags resolve only during session_start') });
  assert.equal(flags.get('intercom-root').type, 'string');
  assert.equal(flags.get('intercom-root').default, undefined);
  assert.equal(tools.size, 21);
  assert.equal(tools.get('intercom_configure_monitor').parameters.minProperties, 1);
  assert.equal(tools.get('intercom_configure_monitor').parameters.additionalProperties, false);
  for (const name of ['intercom_open_monitor', 'intercom_configure_monitor']) {
    const tool = tools.get(name);
    assert.equal(tool.parameters.properties.placement.type, 'string');
    assert.equal(tool.parameters.properties.placement.minLength, 1);
    assert.equal(Object.hasOwn(tool.parameters.properties.placement, 'enum'), false);
    assert.match(tool.description, /'coordinator-tab' \(pane above the coordinator in its current tab\)/);
    assert.match(tool.description, /'new-tab' \(separate tab\)/);
  }
  assert.equal(tools.get('intercom_configure_monitor').parameters.required?.includes('placement') ?? false, false);
  assert.deepEqual(tools.get('intercom_open_monitor').parameters.required, ['placement']);
  assert.match(tools.get('intercom_open_monitor').description, /ask the user if unknown; never guess or fall back/);
  assert.deepEqual(Object.keys(tools.get('intercom_close_monitor').parameters.properties), []);
  assert.deepEqual([...events.keys()], ['session_start', 'session_shutdown', 'input', 'agent_start', 'agent_settled', 'message_update', 'tool_execution_start', 'tool_execution_end', 'before_agent_start']);
  const configure = tools.get('intercom_configure_worker');
  // The workspace mode decides at call time whether worktree/branch are required or refused.
  assert.deepEqual([...configure.parameters.required].sort(), ['description', 'name', 'port', 'projectDirectory', 'sessionId']);
  for (const field of ['worktree', 'branch']) assert.equal(configure.parameters.properties[field].minLength, 1);
  assert.match(configure.description, /Keep name short, ideally one word/);
  const sendTool = tools.get('intercom_send'), reportTool = tools.get('intercom_report_work');
  assert.deepEqual([...sendTool.parameters.required].sort(), ['message', 'subject', 'to']);
  assert.deepEqual([...reportTool.parameters.required], ['status']); // clear has no subject or summary.
  for (const tool of [sendTool, reportTool]) {
    assert.equal(tool.parameters.properties.subject.type, 'string');
    assert.equal(tool.parameters.properties.subject.maxLength, SUBJECT_MAX);
    assert.match(tool.description, /subject is required/);
    assert.ok(tool.description.includes(`one line of public, non-secret text (at most ${SUBJECT_MAX} characters)`));
    assert.match(tool.description, /for a person glancing at a status list, for example "/);
    assert.match(tool.description, /shown in the status monitor and saved in local logs; it is NOT /);
  }
  assert.equal(sendTool.parameters.properties.message.maxLength, 48000);
  assert.equal(reportTool.parameters.properties.summary.maxLength, 2000);
  assert.match(tools.get('intercom_stop_worker').description, /disabled/);
  assert.match(tools.get('intercom_reload_worker').description, /NOT Pi extension reload/);
  assert.equal(tools.has('intercom_stop_reminders'), false); // No timed context injection.
  await assert.rejects(tools.get('intercom_list').execute('test', {}, undefined, undefined, {}), /not initialized/);
  await events.get('session_shutdown')();
  await events.get('session_shutdown')();
});

test('adapter rejects untrusted/noninteractive startup before creating config', supportedHost, async t => {
  const a = await adapter(t);
  a.ctx.isProjectTrusted = () => false;
  await a.passiveStart();
  await assert.rejects(a.invoke('activate'), /trust/);
  await assert.rejects(access(path.join(a.root, '.pi-intercom', 'config.json')), /ENOENT/);
  await assert.rejects(a.invoke('list'), /not initialized/);
  a.ctx.isProjectTrusted = () => true; a.ctx.mode = 'rpc';
  await a.passiveStart();
  await assert.rejects(a.invoke('activate'), /interactive/);
  await assert.rejects(access(path.join(a.root, '.pi-intercom', 'config.json')), /ENOENT/);
  assert.equal(a.messages.length, 0);
});

test('packaged rules are injected once per run and worker checks are silent until invalid', supportedHost, async t => {
  const a = await adapter(t); await a.start();
  const [common, worktrees, sharedFolder] = await Promise.all(['rules.md', 'rules-worktrees.md', 'rules-shared-folder.md'].map(file => readFile(new URL(`../${file}`, import.meta.url), 'utf8')));
  const rules = `${common}\n${worktrees}`;
  let prompt = (await a.prompt()).systemPrompt;
  assert.equal(prompt.split(rules).length, 2);
  assert.ok(!prompt.includes(sharedFolder), 'a repository never receives shared-folder rules');
  assert.doesNotMatch(prompt, /Workspace mode: shared-folder/, 'worktrees coordinator instructions are unchanged');
  assert.equal(a.events.has('tool_call'), false, 'no file/shell operation blocking');
  await a.invoke('configure_worker', { ...workspaceFields, sessionId: 'rules-worker', name: 'Builder', description: 'Scoped implementation', port: 12346, projectDirectory: '.' });
  a.setId('rules-worker'); await a.start();
  const before = a.messages.length;
  prompt = (await a.prompt()).systemPrompt;
  assert.equal(prompt.split(rules).length, 2);
  assert.match(prompt, /Identity: Builder/);
  assert.match(prompt, /Branch: work\/test/);
  assert.equal(a.messages.length, before, 'validation does not submit agent messages');
  await git(path.join(a.root, '.worker'), 'checkout', '-b', 'work/changed');
  prompt = (await a.prompt()).systemPrompt;
  assert.ok(prompt.includes(rules));
  assert.match(prompt, /NOT READY.*configured branch/);
  assert.doesNotMatch(prompt, /Identity: Builder/);
});

test('a project folder outside any repository gets the shared-folder rules; git init switches the next run to worktrees rules', supportedHost, async t => {
  const a = await adapter(t, { repository: false }); await a.start();
  const root = await realpath(a.root);
  const [common, worktrees, sharedFolder] = await Promise.all(['rules.md', 'rules-worktrees.md', 'rules-shared-folder.md'].map(file => readFile(new URL(`../${file}`, import.meta.url), 'utf8')));
  let prompt = (await a.prompt()).systemPrompt;
  assert.equal(prompt.split(`${common}\n${sharedFolder}`).length, 2);
  assert.ok(!prompt.includes(worktrees), 'no Git rules outside a repository');
  assert.match(prompt, /Identity: Coordinator/);
  assert.match(prompt, /Workspace mode: shared-folder\./);
  await assert.rejects(a.invoke('configure_worker', { ...workspaceFields, sessionId: 'shared-worker', name: 'Builder', description: 'Scoped implementation', port: 12346, projectDirectory: '.' }), /cannot have a worktree or branch/);
  await a.invoke('configure_worker', { sessionId: 'shared-worker', name: 'Builder', description: 'Scoped implementation', port: 12346, projectDirectory: '.' });
  a.setId('shared-worker'); await a.start();
  prompt = (await a.prompt()).systemPrompt;
  assert.equal(prompt.split(`${common}\n${sharedFolder}`).length, 2);
  assert.match(prompt, /Identity: Builder/);
  assert.ok(prompt.includes(`you work directly in the project folder ${root}.`));
  assert.doesNotMatch(prompt, /Worktree:|Branch:|NOT READY/);
  await git(a.root, 'init', '--initial-branch=main');
  prompt = (await a.prompt()).systemPrompt;
  assert.equal(prompt.split(`${common}\n${worktrees}`).length, 2);
  assert.ok(!prompt.includes(sharedFolder));
  assert.match(prompt, /NOT READY.*requires worktree and branch/);
  assert.doesNotMatch(prompt, /Identity: Builder|you work directly/);
});

// Replace what the extension's file reads return, without touching the packaged files that other test processes read.
function interceptRulesReads(t, answer) {
  const original = fsPromises.readFile, reads = [];
  fsPromises.readFile = function (file, ...rest) {
    const name = /(rules(?:-[a-z-]+)?\.md)$/.exec(String(file))?.[1];
    if (!name) return original.call(this, file, ...rest);
    reads.push(name);
    return answer(name) ?? original.call(this, file, ...rest);
  };
  syncBuiltinESMExports();
  t.after(() => { fsPromises.readFile = original; syncBuiltinESMExports(); });
  const packaged = name => original.call(fsPromises, new URL(`../${name}`, import.meta.url), 'utf8');
  return { reads, packaged };
}

test('a repository with worktrees turned off gets the shared-folder rules; turning them on again gets the worktrees rules', supportedHost, async t => {
  const a = await adapter(t); await a.start();
  const [common, worktrees, sharedFolder] = await Promise.all(['rules.md', 'rules-worktrees.md', 'rules-shared-folder.md'].map(file => readFile(new URL(`../${file}`, import.meta.url), 'utf8')));
  assert.equal((await a.prompt()).systemPrompt.split(`${common}\n${worktrees}`).length, 2);
  await a.invoke('configure_workspace', { requireWorktrees: false });
  let prompt = (await a.prompt()).systemPrompt;
  assert.equal(prompt.split(`${common}\n${sharedFolder}`).length, 2);
  assert.ok(!prompt.includes(worktrees), 'no worktree rules with the requirement off');
  assert.match(prompt, /Workspace mode: shared-folder\. Worktrees are turned off for this project;/);
  // The shared-folder rules hold in a repository too: shared checkout, workers do not commit, the coordinator does.
  assert.match(sharedFolder, /If the project folder is a Git repository, all sessions share one checkout and one branch\./);
  assert.match(sharedFolder, /In a Git repository, do not commit, switch branches, stash, reset or push unless your assignment says so\./);
  assert.match(sharedFolder, /In a Git repository, you make the commits\./);
  assert.match(sharedFolder, /If the project folder is not a Git repository, there is no history at all\. Do not run `git init`/);
  assert.doesNotMatch(sharedFolder, /^The project folder is not inside a Git repository/m);
  await a.invoke('configure_workspace', { requireWorktrees: true });
  prompt = (await a.prompt()).systemPrompt;
  assert.equal(prompt.split(`${common}\n${worktrees}`).length, 2);
  assert.ok(!prompt.includes(sharedFolder));
  const tool = a.tools.get('intercom_configure_workspace');
  assert.deepEqual(tool.parameters.required, ['requireWorktrees']);
  assert.equal(tool.parameters.additionalProperties, false);
  assert.match(tool.description, /^Coordinator only\./);
});

test('rules are read once when the extension loads; files replaced on disk afterwards do not reach a session that has not reloaded', supportedHost, async t => {
  let replaced = false;
  const { reads, packaged } = interceptRulesReads(t, name => replaced ? Promise.resolve(`# Rules of a newer version (${name})\n`) : undefined);
  const [common, worktrees, sharedFolder] = await Promise.all(['rules.md', 'rules-worktrees.md', 'rules-shared-folder.md'].map(packaged));
  const a = await adapter(t, { repository: false }); await a.start();
  const first = (await a.prompt()).systemPrompt;
  assert.equal(first.split(`${common}\n${sharedFolder}`).length, 2);
  assert.deepEqual([...reads].sort(), ['rules-shared-folder.md', 'rules-worktrees.md', 'rules.md'], 'all three, once, whatever the current mode');

  // A package update replaces the files while this session keeps running its old code.
  replaced = true;
  for (let run = 0; run < 3; run++) assert.equal((await a.prompt()).systemPrompt, first);
  // The mode can change while running: the other mode's rules also come from what was loaded.
  await git(a.root, 'init', '--initial-branch=main');
  const flipped = (await a.prompt()).systemPrompt;
  assert.equal(flipped.split(`${common}\n${worktrees}`).length, 2);
  assert.doesNotMatch(flipped, /Rules of a newer version/);
  await a.events.get('session_shutdown')(); await a.start();
  assert.doesNotMatch((await a.prompt()).systemPrompt, /Rules of a newer version/, 'a new session in the same loaded extension keeps them too');
  assert.equal(reads.length, 3, 'never read again');

  // Loading the extension again, as Pi /reload does, reads the files that are on disk now.
  const reloaded = await adapter(t, { repository: false }); await reloaded.start();
  const next = (await reloaded.prompt()).systemPrompt;
  assert.ok(next.includes('# Rules of a newer version (rules.md)\n\n# Rules of a newer version (rules-shared-folder.md)\n'));
  assert.equal(reads.length, 6);
});

test('an unreadable packaged rules file keeps the session NOT READY, only in the mode that needs it', supportedHost, async t => {
  interceptRulesReads(t, name => name === 'rules-worktrees.md' ? Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })) : undefined);
  const a = await adapter(t); await a.start();
  for (let run = 0; run < 2; run++) {
    const prompt = (await a.prompt()).systemPrompt;
    assert.match(prompt, /^Original system prompt\n\nIntercom NOT READY: packaged rules\.md or rules-worktrees\.md is unavailable\. Report the problem and do not continue assigned work until the installation is repaired\.$/);
  }
  const shared = await adapter(t, { repository: false }); await shared.start();
  assert.match((await shared.prompt()).systemPrompt, /Identity: Coordinator/);
  const loaded = await readPackagedRules(async file => { if (file === 'rules.md') throw new Error('unreadable'); return `text of ${file}`; });
  assert.deepEqual([...loaded], [['rules-worktrees.md', 'text of rules-worktrees.md'], ['rules-shared-folder.md', 'text of rules-shared-folder.md']]);
});

test('the real update wiring never checks, writes or installs when the extension runs from a source checkout', supportedHost, async t => {
  // This test process loads the extension from the repository, exactly as a source checkout does.
  const originalFetch = globalThis.fetch, requests = [];
  globalThis.fetch = async (...args) => { requests.push(args); throw new Error('no test may reach the network'); };
  t.after(() => { globalThis.fetch = originalFetch; });
  const a = await adapter(t); await a.start();
  const notices = a.notices.length;
  for (let i = 0; i < 2; i++) {
    const result = JSON.parse((await a.invoke('send', { to: 'Coordinator', subject: 'Test subject', message: `Message ${i}` })).content[0].text);
    assert.deepEqual(result, { accepted: true, completion: 'not awaited' });
  }
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual(requests, []);
  assert.equal((await new ConfigStore(a.root).read()).lastUpdateCheck, undefined);
  assert.equal(a.notices.length, notices);
  assert.equal(a.messages.length, 2);
});

test('adapter startup is passive, adds responsibility, routes idle/steering and replaces session listener', supportedHost, async t => {
  const a = await adapter(t); await a.start();
  assert.equal(a.messages.length, 0);
  assert.deepEqual(a.names, []);
  const prompt = await a.prompt();
  assert.match(prompt.systemPrompt, /^Original system prompt/);
  assert.match(prompt.systemPrompt, /Identity: Coordinator \(adapter-coordinator\)/);
  assert.match(prompt.systemPrompt, /Responsibility is not a work assignment/);
  const store = new ConfigStore(a.root), old = (await store.read()).agents[0];
  await a.invoke('send', { to: 'Coordinator', subject: 'Test subject', message: 'Idle message' });
  assert.deepEqual(a.messages.at(-1).options, { deliverAs: 'steer' });
  a.setIdle(false);
  await a.invoke('send', { to: 'Coordinator', subject: 'Test subject', message: 'Busy message' });
  assert.deepEqual(a.messages.at(-1).options, { deliverAs: 'steer' });
  // A replaced session must not inherit the old coordinator role or listener.
  a.setId('replacement-worker');
  await a.start();
  await assert.rejects(a.invoke('create_worker'), /permission/);
  assert.match((await a.prompt()).systemPrompt, /Anonymous\/unloaded worker/);
  await assert.rejects(send(old.port, { version: 1, kind: 'message', from: old.sessionId, to: old.sessionId,
    payload: { message: 'Must not reach old session' } }));
  await a.events.get('session_shutdown')();
  await assert.rejects(a.invoke('list'), /not initialized/);
  assert.equal(await a.prompt(), undefined);
});

test('adapter always supplies steering: installed host keeps idle normal and handles idle-snapshot to busy-acceptance race', supportedHost, async t => {
  // Source-backed mocked compatibility probe, not a live Pi session. Deliberately
  // fail if the pinned host changes this branch rather than testing stale copied behavior.
  const hostSource = await readFile(fileURLToPath(new URL('./core/agent-session.js', import.meta.resolve('@earendil-works/pi-coding-agent'))), 'utf8');
  assert.match(hostSource, /streamingBehavior: options\?\.deliverAs/);
  // Pi 1.8 moved the queue branch out of prompt() into _queuePrompt() and enters it only
  // behind an isStreaming guard (after input hooks and again after auth validation).
  // Accept only that shape: every _queuePrompt call site must be such a guard.
  const signature = '    async _queuePrompt(text, images, options) {\n';
  const start = hostSource.indexOf(signature), end = hostSource.indexOf('\n    }\n', start);
  assert.ok(start >= 0 && end > start, 'installed prompt streaming branch must remain identifiable');
  const guards = hostSource.match(/if \(this\.isStreaming\) \{\s*await this\._queuePrompt\(prepared\.text, prepared\.images, options\);\s*return;\s*\}/g) ?? [];
  assert.ok(guards.length >= 1, 'installed prompt must queue only while streaming');
  assert.equal(hostSource.split('this._queuePrompt(').length - 1, guards.length, 'unguarded installed queue call');
  const AsyncFunction = Object.getPrototypeOf(async function() {}).constructor;
  const accept = new AsyncFunction('options', 'expandedText', 'currentImages',
    `const prepared = { text: expandedText, images: currentImages }; ${guards[0]} return 'normal idle prompt continues';`);
  const queued = [], host = { isStreaming: true,
    _queuePrompt: new AsyncFunction('text', 'images', 'options', hostSource.slice(start + signature.length, end)),
    _queueSteer: async text => { queued.push(text); },
    _queueFollowUp: async () => assert.fail('must not switch to follow-up delivery') };
  await assert.rejects(accept.call(host, undefined, 'negative control'), /Agent is already processing/);
  const a = await adapter(t); await a.start();
  const submissions = [];
  let busyAtAcceptance = false;
  a.setDelivery((content, options) => {
    // Pi can await input hooks after Intercom samples isIdle; another message can
    // start processing there. Reproduce that change without launching any host.
    submissions.push(Promise.resolve().then(() => {
      host.isStreaming = busyAtAcceptance;
      return accept.call(host, { streamingBehavior: options?.deliverAs }, content);
    }).then(value => ({ value }), error => ({ error })));
  });
  await a.invoke('send', { to: 'Coordinator', subject: 'Test subject', message: 'Idle normal prompt' });
  assert.deepEqual(await submissions[0], { value: 'normal idle prompt continues' });
  assert.equal(queued.length, 0, 'explicit steering does not queue when host is idle');
  // ctx.isIdle remains true: the runtime snapshot is deliberately stale.
  busyAtAcceptance = true;
  await a.invoke('send', { to: 'Coordinator', subject: 'Test subject', message: 'Race-safe incoming prompt' });
  assert.equal((await submissions[1]).error, undefined);
  assert.equal(queued.length, 1); assert.match(queued[0], /Race-safe incoming prompt/);
});

test('adapter anonymous configure/reload loads responsibility without a work turn; name errors remain explicit', supportedHost, async t => {
  const a = await adapter(t), registrations = [];
  const coordinator = await listen(undefined, async message => { registrations.push(message); });
  t.after(() => coordinator.close());
  const store = new ConfigStore(a.root); await store.initialize('other-coordinator', coordinator.port);
  a.setId('adapter-worker'); await a.start();
  assert.equal(registrations.length, 1); assert.equal(registrations[0].kind, 'registration');
  assert.match((await a.prompt()).systemPrompt, /Anonymous\/unloaded worker/);
  const workerPort = registrations[0].payload.port;
  await store.configure('other-coordinator', { ...workspaceFields, sessionId: 'adapter-worker', name: 'Quality', port: workerPort,
    projectDirectory: '.', description: 'Only review explicitly assigned work' });
  assert.match((await a.prompt()).systemPrompt, /NOT READY/);
  const control = { version: 1, kind: 'reload', from: 'other-coordinator', to: 'adapter-worker', payload: {} };
  a.failName(true);
  await assert.rejects(send(workerPort, control), /injected name failure/);
  assert.equal(a.messages.length, 0);
  assert.match((await a.prompt()).systemPrompt, /NOT READY/);
  // Failed name sync retains the endpoint, but cannot authorize work until successful reload.
  a.failName(false); await send(workerPort, control);
  assert.deepEqual(a.names, ['Quality']);
  assert.equal(a.messages.length, 0);
  await send(workerPort, { ...control, kind: 'message', payload: { message: 'Explicit review task' } });
  assert.equal(a.messages.length, 1);
  assert.match(a.messages[0].content, /Explicit review task/);
});

test('coordinator startup opens only the messaging listener and activity hooks stay passive', supportedHost, async t => {
  const a = await adapter(t), bound = [];
  const originalListen = Server.prototype.listen;
  Server.prototype.listen = function(...args) {
    this.once('listening', () => { const address = this.address(); if (address && typeof address !== 'string') bound.push(address.port); });
    return originalListen.apply(this, args);
  };
  try { await a.start(); } finally { Server.prototype.listen = originalListen; }
  const config = await new ConfigStore(a.root).read();
  assert.deepEqual(bound, [config.agents[0].port]);
  assert.equal(a.notices.some(n => /read-only dashboard:|http:\/\//.test(n.text)), false);
  const list = JSON.parse((await a.invoke('list')).content[0].text);
  assert.equal(list.dashboardUrl, undefined);
  a.setIdle(false);
  await a.events.get('agent_start')({ message: 'PRIVATE_EVENT_BODY' }, a.ctx);
  a.setIdle(true);
  await a.events.get('agent_settled')({ message: 'PRIVATE_EVENT_BODY' }, a.ctx);
  assert.equal(a.messages.length, 0, 'activity telemetry must not prompt a worker');
  await a.events.get('session_shutdown')();
  await assert.rejects(send(bound[0], { version: 1, kind: 'message', from: 'adapter-coordinator', to: 'adapter-coordinator', payload: { message: 'closed' } }));
  const snapshot = await readObservationSnapshot(a.root);
  const activity = snapshot.events.filter(event => event.event === 'host.activity');
  assert.deepEqual(activity.map(event => [event.outcome, event.busy]), [['started', true], ['settled', false]]);
  assert.doesNotMatch(JSON.stringify(snapshot.events), /PRIVATE_EVENT_BODY|task\.completed/);
});

test('failed legacy metadata migration leaves messaging usable', supportedHost, async t => {
  const a = await adapter(t), store = new ConfigStore(a.root);
  await store.initialize('adapter-coordinator', 12345);
  const legacy = await store.read(); legacy.agents[0].dashboardPort = 34568;
  await writeFile(store.file, JSON.stringify(legacy));
  const originalUpdate = ConfigStore.prototype.update;
  ConfigStore.prototype.update = function(id, mutate, guard) {
    return originalUpdate.call(this, id, async config => {
      const hadLegacy = config.agents.some(agent => agent.dashboardPort !== undefined);
      await mutate(config);
      if (hadLegacy && !config.agents.some(agent => agent.dashboardPort !== undefined)) throw new Error('injected migration failure');
    }, guard);
  };
  try { await a.start(); } finally { ConfigStore.prototype.update = originalUpdate; }
  assert.ok(a.notices.some(notice => ['warning', 'error'].includes(notice.level) && /legacy|migration|metadata/i.test(notice.text)));
  assert.equal(JSON.parse(await readFile(store.file, 'utf8')).agents[0].dashboardPort, 34568);
  await a.invoke('send', { to: 'Coordinator', subject: 'Test subject', message: 'Messaging survives migration failure' });
  assert.equal(a.messages.length, 1);
});

test('coordinator startup removes legacy dashboardPort without exposing a browser URL', supportedHost, async t => {
  const a = await adapter(t), store = new ConfigStore(a.root);
  await store.initialize('adapter-coordinator', 12345);
  const legacy = await store.read(); legacy.agents[0].dashboardPort = 34568;
  await writeFile(store.file, JSON.stringify(legacy));
  await a.start();
  assert.equal(JSON.parse(await readFile(store.file, 'utf8')).agents[0].dashboardPort, undefined);
  const list = JSON.parse((await a.invoke('list')).content[0].text);
  assert.equal(list.dashboardUrl, undefined);
  await a.invoke('send', { to: 'Coordinator', subject: 'Test subject', message: 'Messaging survives browser retirement' });
  assert.equal(a.messages.length, 1);
});

test('shutdown during pending legacy migration fences the write and new monitor setup', supportedHost, async t => {
  const a = await adapter(t), store = new ConfigStore(a.root), bound = [];
  // Force the supported occupied-port fallback deterministically. Counting bind
  // attempts as listeners previously made this test flaky when 12345 was busy.
  const occupied = new Server();
  await new Promise((resolve, reject) => { occupied.once('error', reject); occupied.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  await store.initialize('adapter-coordinator', occupied.address().port);
  const legacy = await store.read(); legacy.agents[0].dashboardPort = 34568;
  await writeFile(store.file, JSON.stringify(legacy));
  const originalUpdate = ConfigStore.prototype.update, originalListen = Server.prototype.listen;
  let entered, release;
  const pendingWrite = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  ConfigStore.prototype.update = function(id, mutate, guard) {
    return originalUpdate.call(this, id, async config => {
      const hadLegacy = config.agents.some(agent => agent.dashboardPort !== undefined);
      await mutate(config);
      if (hadLegacy && !config.agents.some(agent => agent.dashboardPort !== undefined)) { entered(); await gate; }
    }, guard);
  };
  Server.prototype.listen = function(...args) {
    const failed = () => this.off('listening', listening);
    const listening = () => {
      this.off('error', failed);
      const address = this.address();
      if (address && typeof address !== 'string') bound.push(address.port);
    };
    this.once('listening', listening);
    this.once('error', failed);
    try { return originalListen.apply(this, args); }
    catch (error) { this.off('listening', listening); this.off('error', failed); throw error; }
  };
  let starting;
  try {
    starting = a.start();
    await Promise.race([pendingWrite, starting.then(() => { throw new Error('startup ended before migration'); })]);
    await a.events.get('session_shutdown')();
    release(); await starting;
  } finally {
    release();
    ConfigStore.prototype.update = originalUpdate; Server.prototype.listen = originalListen;
    await starting;
  }
  assert.equal(bound.length, 1);
  assert.equal(a.notices.some(notice => /monitor|Herdr/i.test(notice.text)), false, 'obsolete startup never reaches monitor ensure');
  const saved = JSON.parse(await readFile(store.file, 'utf8'));
  assert.equal(saved.agents[0].dashboardPort, 34568, 'guard prevents obsolete migration write');
  await assert.rejects(send(bound[0], { version: 1, kind: 'message', from: 'adapter-coordinator', to: 'adapter-coordinator', payload: { message: 'closed' } }));
  await assert.rejects(a.invoke('list'), /not initialized/);
});

test('worker name-sync failure still retains its endpoint and configured permissions', supportedHost, async t => {
  const a = await adapter(t); await a.start();
  await a.invoke('configure_worker', {...workspaceFields,sessionId:'name-failure-worker',name:'Builder',description:'Saved worker',port:12346,projectDirectory:'.'});
  a.setId('name-failure-worker'); a.failName(true); await a.start();
  assert.ok(a.notices.some(n => /Name\/responsibility synchronization failed/.test(n.text)));
  await a.invoke('list');
});

test('coordinator startup does not attempt name synchronization; malformed config reports failure', supportedHost, async t => {
  const a = await adapter(t); a.failName(true); await a.start();
  assert.equal(a.notices.some(n => /Name\/responsibility synchronization failed/.test(n.text)), false);
  assert.deepEqual(a.names, []);
  assert.equal(a.messages.length, 0);
  await a.invoke('list');
  await a.invoke('send', { to: 'Coordinator', subject: 'Test subject', message: 'Endpoint retained' });
  assert.equal(a.messages.length, 1);
  await a.events.get('session_shutdown')();
  const store = new ConfigStore(a.root); await writeFile(store.file, '{broken');
  await a.start();
  assert.ok(a.notices.some(n => n.level === 'error'));
  await assert.rejects(a.invoke('list'), /not initialized/);
});


test('model defaults persist without immediate switching and apply by role on startup', supportedHost, async t => {
  const a = await adapter(t), calls = [];
  a.setModelAdapter((provider, id) => ({ provider, id }), async model => { calls.push(model); return true; });
  await a.start(); assert.deepEqual(calls, []);
  await a.invoke('configure_models', { coordinator: { provider: 'test', model: 'lead' }, worker: { provider: 'test', model: 'small' } });
  assert.deepEqual(calls, []);
  await a.start(); assert.deepEqual(calls, [{provider:'test',id:'lead'}]);
  await a.invoke('configure_worker', {...workspaceFields,sessionId:'model-worker',name:'Builder',description:'Saved',port:12346,projectDirectory:'.'});
  a.setId('model-worker'); await a.start();
  assert.deepEqual(calls.at(-1), {provider:'test',id:'small'});
  await assert.rejects(a.invoke('configure_models', {worker:null}), /coordinator/i);
  a.setId('anonymous-model-worker'); await a.start();
  assert.deepEqual(calls.at(-1), {provider:'test',id:'small'});
  assert.equal(calls.length, 3);
  a.setId('model-worker'); await a.start();
  const store = new ConfigStore(a.root);
  await store.update('adapter-coordinator', config => { config.models.worker.model = 'renamed'; });
  const configBeforeReload = await store.read();
  await send(configBeforeReload.agents.find(x => x.sessionId === 'model-worker').port, { version:1, from:'adapter-coordinator', to:'model-worker', kind:'reload', payload:{} });
  assert.deepEqual(calls.at(-1), {provider:'test',id:'renamed'});
  a.setId('adapter-coordinator'); await a.start();
  await a.invoke('configure_models', {coordinator:null});
  const before = calls.length; await a.start(); assert.equal(calls.length,before);
  const config = await new ConfigStore(a.root).read();
  assert.deepEqual(config.models, {worker:{provider:'test',model:'renamed'}});
});

test('model configuration rejects malformed values and preserves previous configuration', supportedHost, async t => {
  const a = await adapter(t); await a.start();
  for (const value of [{}, {other:{}}, {worker:{}}, {worker:{provider:'p',model:' '}}, {worker:{provider:'p',model:'m',extra:true}}, {worker:[]}]) {
    await assert.rejects(a.invoke('configure_models', value));
    assert.equal((await new ConfigStore(a.root).read()).models, undefined);
  }
});

test('unavailable models, failed selection and busy startup report errors without fallback', supportedHost, async t => {
  const a = await adapter(t); await a.start();
  await a.invoke('configure_models', {coordinator:{provider:'missing',model:'m'}});
  let attempts = 0;
  a.setModelAdapter(() => undefined, async () => { attempts++; return true; });
  await a.start(); assert.equal(attempts,0);
  assert.ok(a.notices.some(n => n.text.includes('configured model unavailable')));
  a.setModelAdapter((provider,id) => ({provider,id}), async () => { attempts++; return false; });
  await a.start(); assert.equal(attempts,1);
  assert.ok(a.notices.some(n => n.text.includes('could not select configured model')));
  a.setIdle(false); await a.start(); assert.equal(attempts,1);
  assert.ok(a.notices.some(n => n.text.includes('reload when idle')));
});

test('agent_settled sends the idle notice through the real adapter hook, once', supportedHost, async t => {
  const a = await adapter(t); await a.start();
  await a.invoke('configure_worker', { ...workspaceFields, sessionId: 'idle-worker', name: 'Builder', description: 'Saved', port: 12346, projectDirectory: '.' });
  const received = [];
  const coordinator = await listen(undefined, async message => { received.push(message); });
  t.after(() => coordinator.close());
  a.setId('idle-worker'); await a.start(); // Replaces the coordinator runtime with the worker's.
  const store = new ConfigStore(a.root);
  await store.update('adapter-coordinator', config => { config.agents.find(agent => agent.coordinator).port = coordinator.port; });
  const original = Intercom.prototype.workerSettled; let notice;
  Intercom.prototype.workerSettled = function (...args) { notice = original.apply(this, args); return notice; };
  t.after(() => { Intercom.prototype.workerSettled = original; });
  const worker = (await store.read()).agents.find(agent => agent.sessionId === 'idle-worker');
  received.length = 0;
  await a.events.get('agent_settled')({}, a.ctx); await notice;
  assert.deepEqual(received.filter(m => m.kind === 'idle'), []); // Nothing assigned: silence.
  await send(worker.port, { version: 1, from: 'adapter-coordinator', to: 'idle-worker', kind: 'message', payload: { message: 'Assignment' } });
  assert.match(a.messages.at(-1).content, /Assignment/);
  await a.events.get('agent_settled')({}, a.ctx); await notice;
  await a.events.get('agent_settled')({}, a.ctx); await notice;
  const idle = received.filter(m => m.kind === 'idle');
  assert.equal(idle.length, 1);
  assert.deepEqual({ from: idle[0].from, to: idle[0].to, payload: idle[0].payload }, { from: 'idle-worker', to: 'adapter-coordinator', payload: {} });
});
