import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, rm, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ConfigStore, requireWorkspace, validateConfig } from '../dist/config.js';
import { detectWorkspaceMode, validateWorkerWorkspace } from '../dist/workspace.js';
import { Intercom } from '../dist/runtime.js';
import { renderMonitor } from '../dist/monitor-view.js';
import { workerStatusPage } from '../dist/worker-status.js';
import { createGitWorkspace, workspaceFields, git } from './workspace-fixture.mjs';
import { logWritersClosed } from './log-teardown.mjs';

async function repository(t) {
  const base = await mkdtemp(path.join(tmpdir(), 'intercom-workspace-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'project with spaces');
  await mkdir(root); await createGitWorkspace(root);
  return { root, base, worktree: path.join(root, workspaceFields.worktree) };
}
// A real folder outside any repository; detection is never faked for it.
async function plainFolder(t) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'intercom-shared-folder-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'project with spaces');
  await mkdir(root);
  assert.equal(await detectWorkspaceMode(root), 'shared-folder', 'the temporary directory must not be inside a Git repository');
  return { root, base };
}
async function runtimes(t, options = {}, folder = repository) {
  const all = [], checks = [], messages = [], launches = [];
  // Registered before the folder's removal hook, so the log writers finish first.
  t.after(async () => { for (const runtime of all) await runtime.close(); await logWritersClosed(); });
  const f = await folder(t);
  await new ConfigStore(f.root).initialize('c', 12345);
  const shared = { launch: async request => { launches.push(request); return { launched: true }; },
    validateWorkspace: async (root, worker) => { checks.push(worker.sessionId); return validateWorkerWorkspace(root, worker); }, ...options };
  async function start(id) {
    const host = { cwd: f.root, sessionId: () => id, busy: () => false, setName: async () => {}, notify() {}, deliver: text => messages.push({ id, text }) };
    const runtime = new Intercom(host, shared); all.push(runtime); await runtime.start(); return runtime;
  }
  const c = await start('c'), w = await start('w');
  const values = { sessionId: 'w', name: 'Builder', description: 'Assigned work', projectDirectory: '.', port: w.endpoint.port, ...(folder === repository ? workspaceFields : {}) };
  const configure = async () => { await c.tool('configure_worker', values); await c.tool('reload_worker', { to: 'Builder' }); };
  return { ...f, c, w, checks, messages, launches, start, values, configure };
}

test('required workspace fields reject absent, blank, none, control characters and main; legacy schema stays readable', async t => {
  const { root } = await repository(t), store = new ConfigStore(root);
  await store.initialize('c', 12345);
  const worker = { sessionId: 'w', name: 'Worker', description: 'Review', port: 12346, projectDirectory: '.' };
  await assert.rejects(store.configure('c', worker), /requires worktree and branch/);
  for (const field of ['worktree', 'branch']) {
    for (const value of ['', ' ', 'none', 'NONE', ' none ', 'bad\nvalue', '\0']) {
      const candidate = { ...worker, ...workspaceFields, [field]: value };
      assert.throws(() => requireWorkspace(candidate), /invalid/);
      await assert.rejects(store.configure('c', candidate), /invalid/);
    }
  }
  for (const field of ['sessionId', 'name', 'description', 'projectDirectory']) {
    await assert.rejects(store.configure('c', { ...worker, ...workspaceFields, [field]: 'none' }), /invalid/);
  }
  assert.throws(() => requireWorkspace({ ...workspaceFields, branch: 'main' }), /main branch/);
  const config = await store.read(); config.agents.push({ ...worker, coordinator: false });
  const contents = JSON.stringify(config); await writeFile(store.file, contents);
  assert.equal(validateConfig(config).agents[1].worktree, undefined);
  assert.equal((await store.read()).agents[1].branch, undefined);
  assert.equal(await readFile(store.file, 'utf8'), contents);
  await store.configure('c', { ...worker, ...workspaceFields });
  assert.equal((await store.read()).agents[1].worktree, workspaceFields.worktree);
  const invalidCoordinator = await store.read(); invalidCoordinator.agents[0].branch = 'main';
  assert.throws(() => validateConfig(invalidCoordinator), /worker-only/);
});

test('real read-only checks resolve absolute and sibling paths without changing checkout or files', async t => {
  const f = await repository(t);
  const sibling = path.join(f.base, 'sibling worker');
  await git(f.root, 'worktree', 'add', '-b', 'work/sibling', sibling);
  const before = await git(f.root, 'worktree', 'list', '--porcelain');
  for (const worktree of [sibling, '../sibling worker']) {
    assert.deepEqual(await validateWorkerWorkspace(f.root, { worktree, branch: 'work/sibling' }), { worktree: await realpath(sibling), branch: 'work/sibling' });
  }
  assert.equal(await git(f.root, 'worktree', 'list', '--porcelain'), before);
  assert.equal(await git(sibling, 'status', '--porcelain'), '');
  assert.equal(await git(f.root, 'branch', '--show-current'), 'main');
});

test('real checks reject wrong repository, wrong branch, detached HEAD, subdirectory, project root and missing folder', async t => {
  const f = await repository(t);
  const other = path.join(f.base, 'other'); await mkdir(other); await createGitWorkspace(other);
  await assert.rejects(validateWorkerWorkspace(f.root, { worktree: path.join(other, '.worker'), branch: workspaceFields.branch }), /different repository/);
  await assert.rejects(validateWorkerWorkspace(f.root, { ...workspaceFields, branch: 'work/wrong' }), /configured branch/);
  await mkdir(path.join(f.worktree, 'nested'));
  await assert.rejects(validateWorkerWorkspace(f.root, { worktree: '.worker/nested', branch: workspaceFields.branch }), /not a subdirectory/);
  await assert.rejects(validateWorkerWorkspace(f.root, { worktree: '.', branch: 'work/root' }), /separate from the project root/);
  await assert.rejects(validateWorkerWorkspace(f.root, { worktree: '../missing', branch: 'work/missing' }), /missing or inaccessible/);
  await git(f.worktree, 'checkout', '--detach');
  await assert.rejects(validateWorkerWorkspace(f.root, workspaceFields), /Git check failed/);
});

test('Git environment overrides cannot redirect validation into another checkout', async t => {
  const f = await repository(t);
  const original = process.env.GIT_DIR;
  process.env.GIT_DIR = path.join(f.base, 'does-not-exist');
  try { assert.equal((await validateWorkerWorkspace(f.root, workspaceFields)).worktree, await realpath(f.worktree)); }
  finally { if (original === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = original; }
});

test('worker loads its own entry, validates before each run but not each tool, and resumes without starting work', async t => {
  const f = await runtimes(t); await f.configure();
  assert.equal(f.w.responsibility.branch, workspaceFields.branch);
  assert.deepEqual(f.checks, ['w']);
  const messageCount = f.messages.length;
  for (let i = 0; i < 2; i++) {
    const prompt = await f.w.beforeRunInstructions();
    assert.ok(prompt.includes(`Worktree: ${await realpath(f.worktree)}`));
    assert.match(prompt, /Branch: work\/test/);
    assert.match(prompt, /tools still start in the project root/);
  }
  assert.deepEqual(f.checks, ['w', 'w', 'w']);
  await f.w.tool('list', {}); await f.w.tool('list', {});
  assert.equal(f.checks.length, 3); assert.equal(f.messages.length, messageCount);
  const status = await f.c.tool('worker_status', { name: 'Builder' });
  assert.equal(status.workers[0].worktree, workspaceFields.worktree);
  assert.equal(status.workers[0].branch, workspaceFields.branch);
  assert.equal(status.workers[0].description, 'Assigned work');
  const roster = await f.c.tool('list', {});
  assert.equal(roster.agents.find(a => a.sessionId === 'w').branch, workspaceFields.branch);
  await f.w.close(); const restarted = await f.start('w');
  assert.equal(restarted.responsibility.worktree, workspaceFields.worktree);
  assert.equal(f.messages.filter(message => message.id === 'w').length, 0);
  await restarted.report();
  assert.match(f.messages.at(-1).text, /"workspaceState":"loaded"/);
  assert.match(f.messages.at(-1).text, /"branch":"work\/test"/);
});

test('legacy workers remain readable, get migration instructions, and cannot reload/resume until explicitly reconfigured', async t => {
  const f = await runtimes(t);
  await f.c.store.update('c', config => {
    const { worktree, branch, ...legacy } = f.values;
    config.agents.push({ ...legacy, coordinator: false });
  });
  const original = await readFile(f.c.store.file, 'utf8');
  for (let i = 0; i < 2; i++) {
    const prompt = await f.c.beforeRunInstructions();
    assert.match(prompt, /Workers with incomplete configuration: \["Builder"\]/);
    assert.match(prompt, /Do not guess missing values; ask the user/);
  }
  assert.equal(await readFile(f.c.store.file, 'utf8'), original);
  await assert.rejects(f.c.tool('reload_worker', { to: 'Builder' }), /requires worktree and branch/);
  await assert.rejects(f.c.tool('resume_worker', { to: 'Builder', confirmClosed: true }), /requires worktree and branch/);
  assert.match(await f.w.beforeRunInstructions(), /NOT READY/);
  await f.w.tool('report_work', { status: 'blocked', subject: 'Test subject', summary: 'My workspace configuration is incomplete.' });
  await assert.rejects(f.c.tool('send', { to: 'Builder', subject: 'Test subject', message: 'Premature assignment' }), /load responsibility/);
  assert.equal(f.launches.length, 0);
  await f.configure();
  assert.doesNotMatch(await f.c.beforeRunInstructions(), /Workers with incomplete configuration/);
  assert.match(await f.w.beforeRunInstructions(), /Identity: Builder/);
  await f.c.tool('send', { to: 'Builder', subject: 'Test subject', message: 'Explicit assignment' });
  assert.match(f.messages.at(-1).text, /Explicit assignment/);
});

test('a failed per-run check discards readiness, permits reporting, and requires reload after repair', async t => {
  const f = await runtimes(t); await f.configure();
  await git(f.worktree, 'checkout', '-b', 'work/unexpected');
  assert.match(await f.w.beforeRunInstructions(), /NOT READY.*configured branch/);
  assert.equal(f.w.responsibility, undefined);
  await f.w.tool('send', { to: 'Coordinator', subject: 'Test subject', message: 'Workspace branch mismatch; waiting.' });
  await assert.rejects(f.w.tool('report_work', { status: 'ready_for_review', subject: 'Test subject', summary: 'Not allowed' }), /configured/);
  await git(f.worktree, 'checkout', workspaceFields.branch);
  assert.match(await f.w.beforeRunInstructions(), /NOT READY/);
  await f.c.tool('reload_worker', { to: 'Builder' });
  assert.match(await f.w.beforeRunInstructions(), /Identity: Builder/);
  await rename(f.worktree, `${f.worktree}-moved`);
  assert.match(await f.w.beforeRunInstructions(), /NOT READY.*missing or inaccessible/);
  await rename(`${f.worktree}-moved`, f.worktree);
  await f.w.reload();
  assert.match(await f.w.beforeRunInstructions(), /Identity: Builder/);
});

test('failed reload cannot leave old responsibility active; startup failures keep an endpoint but not readiness', async t => {
  const f = await runtimes(t); await f.configure();
  await f.c.store.update('c', config => { config.agents.find(a => a.sessionId === 'w').branch = 'work/absent'; });
  await assert.rejects(f.w.reload(), /configured branch/);
  assert.equal(f.w.responsibility, undefined);
  await f.w.close(); const restarted = await f.start('w');
  assert.ok(restarted.endpoint); assert.equal(restarted.responsibility, undefined);
  assert.match(await restarted.beforeRunInstructions(), /NOT READY/);
});

test('live busy check refuses workspace changes and reload; unknown endpoints cannot authorize reassignment', async t => {
  const f = await runtimes(t); await f.configure();
  const before = await readFile(f.c.store.file, 'utf8');
  f.w.host.busy = () => true;
  await assert.rejects(f.c.tool('configure_worker', { ...f.values, branch: 'work/next' }), /verified idle/);
  assert.equal(await readFile(f.c.store.file, 'utf8'), before);
  await assert.rejects(f.c.tool('reload_worker', { to: 'Builder' }), /idle worker/);
  f.w.host.busy = () => false;
  await f.w.reload();
  await f.c.tool('configure_worker', { ...f.values, branch: 'work/next' });
  assert.match(await f.w.beforeRunInstructions(), /NOT READY.*configuration changed/);
  await f.w.close();
  await assert.rejects(f.c.tool('configure_worker', { ...f.values, branch: 'work/another' }), /verified idle/);
});

test('configuration changes during validation do not apply a mixed snapshot', async t => {
  const f = await runtimes(t); await f.configure();
  f.w.options.validateWorkspace = async (root, agent) => {
    const result = await validateWorkerWorkspace(root, agent);
    await f.c.store.update('c', config => { config.agents.find(a => a.sessionId === 'w').description = 'Changed while checking'; });
    return result;
  };
  assert.match(await f.w.beforeRunInstructions(), /NOT READY.*configuration changed during validation/);
  assert.equal(f.w.responsibility, undefined);
});

test('JSON status, not the monitor panel, shows workspace fields and legacy migration markers', () => {
  const worker = { sessionId: 'w', name: 'Builder', description: 'Review', coordinator: false, ...workspaceFields };
  const snapshot = { version: 1, generatedAt: new Date().toISOString(), staleAfterMs: 60000, config: { multiplexer: 'herdr', agents: [worker] }, events: [], errors: [], truncated: false };
  assert.doesNotMatch(renderMonitor(snapshot, 120, 24).join('\n'), /\.worker|work\/test|Worktree|Branch/);
  let [status] = workerStatusPage(snapshot).workers;
  assert.equal(status.worktree, '.worker'); assert.equal(status.branch, 'work/test');
  assert.match(status.configuration, /^configured/);
  delete worker.worktree; delete worker.branch;
  [status] = workerStatusPage(snapshot).workers;
  assert.equal(status.worktree, null); assert.equal(status.branch, null);
  assert.equal(status.configuration, 'reconfiguration_required');
});

test('mode detection reads only the filesystem: repository root, nested folder, .git file, and no repository', async t => {
  const f = await repository(t);
  assert.equal(await detectWorkspaceMode(f.root), 'worktrees');
  const nested = path.join(f.root, 'packages', 'deep'); await mkdir(nested, { recursive: true });
  assert.equal(await detectWorkspaceMode(nested), 'worktrees');
  const plain = await plainFolder(t);
  assert.equal(await detectWorkspaceMode(plain.root), 'shared-folder');
  // Linked worktrees and submodules have a .git file, not a directory. Content is never parsed.
  const linked = path.join(plain.base, 'linked'), below = path.join(linked, 'src');
  await mkdir(below, { recursive: true }); await writeFile(path.join(linked, '.git'), 'gitdir: elsewhere\n');
  assert.equal(await detectWorkspaceMode(linked), 'worktrees');
  assert.equal(await detectWorkspaceMode(below), 'worktrees');
  assert.equal(await detectWorkspaceMode(plain.root), 'shared-folder', 'a sibling repository does not change the mode');
  // No Git on PATH must not change the answer in either direction.
  const original = process.env.PATH; process.env.PATH = '';
  try {
    assert.equal(await detectWorkspaceMode(f.root), 'worktrees');
    assert.equal(await detectWorkspaceMode(plain.root), 'shared-folder');
  } finally { process.env.PATH = original; }
});

test('mode detection fails closed: a missing or unreadable folder is an error, never shared-folder', async t => {
  const plain = await plainFolder(t);
  await assert.rejects(detectWorkspaceMode(path.join(plain.root, 'missing')), /cannot determine whether the project folder is inside a Git repository \(ENOENT\)/);
  if (process.platform === 'win32' || process.getuid?.() === 0) return t.diagnostic('permission case skipped: needs POSIX permissions and a non-root user');
  // The folder resolves, but its .git entry cannot be looked up.
  await chmod(plain.root, 0o000);
  try { await assert.rejects(detectWorkspaceMode(plain.root), /cannot determine whether the project folder is inside a Git repository \(EACCES\); not assuming a shared folder/); }
  finally { await chmod(plain.root, 0o700); }
});

test('an undetermined mode blocks configure, reload, resume and runs instead of sharing the folder', async t => {
  const f = await runtimes(t); await f.configure();
  const before = await readFile(f.c.store.file, 'utf8');
  const unknown = async () => { throw new Error('PiIntercom: cannot determine whether the project folder is inside a Git repository (EACCES); not assuming a shared folder'); };
  f.c.options.detectWorkspaceMode = unknown;
  const { worktree, branch, ...withoutWorkspace } = f.values;
  for (const values of [f.values, withoutWorkspace]) await assert.rejects(f.c.tool('configure_worker', values), /cannot determine/);
  await assert.rejects(f.c.tool('resume_worker', { to: 'Builder', confirmClosed: true }), /cannot determine/);
  await assert.rejects(f.c.tool('list', {}), /cannot determine/);
  await assert.rejects(f.c.tool('worker_status', {}), /cannot determine/);
  assert.match(await f.c.beforeRunInstructions(), /NOT READY.*cannot determine/);
  // Both runtimes share these options: the loaded worker loses readiness rather than sharing the folder.
  const blocked = await f.w.beforeRunInstructions();
  assert.match(blocked, /NOT READY.*cannot determine/);
  assert.doesNotMatch(blocked, /you work directly|Worktree:/);
  assert.equal(f.w.responsibility, undefined);
  await assert.rejects(f.w.reload(), /cannot determine/);
  assert.equal(await readFile(f.c.store.file, 'utf8'), before);
  assert.equal(f.launches.length, 0);
  f.c.options.detectWorkspaceMode = undefined;
  assert.match(await f.w.beforeRunInstructions(), /NOT READY/, 'a later successful check is not a reload');
  await f.c.tool('reload_worker', { to: 'Builder' });
  const prompt = await f.w.beforeRunInstructions();
  assert.match(prompt, /Identity: Builder/);
  assert.match(prompt, /Branch: work\/test/);
});

test('worktrees mode still requires both fields through the tool and stores nothing without them', async t => {
  const f = await runtimes(t);
  const before = await readFile(f.c.store.file, 'utf8');
  const { worktree, branch, ...withoutWorkspace } = f.values;
  for (const values of [withoutWorkspace, { ...withoutWorkspace, worktree }, { ...withoutWorkspace, branch }]) {
    await assert.rejects(f.c.tool('configure_worker', values), /requires worktree and branch/);
  }
  assert.equal(await readFile(f.c.store.file, 'utf8'), before);
  assert.doesNotMatch(await f.c.beforeRunInstructions(), /Workspace mode/);
  assert.equal((await f.c.tool('list', {})).workspace, undefined);
  await f.configure();
  const status = (await f.c.tool('worker_status', { name: 'Builder' })).workers[0];
  assert.equal(status.configuration, 'configured (not proof of loaded configuration)');
  assert.equal(Object.hasOwn(status, 'workspace'), false);
});

test('ConfigStore keeps requiring workspace fields by default and stores shared-folder workers without them', async t => {
  const { root } = await plainFolder(t), store = new ConfigStore(root);
  await store.initialize('c', 12345);
  const worker = { sessionId: 'w', name: 'Worker', description: 'Review', port: 12346, projectDirectory: '.' };
  await assert.rejects(store.configure('c', worker), /requires worktree and branch/);
  for (const extra of [workspaceFields, { worktree: '.worker' }, { branch: 'work/test' }]) {
    await assert.rejects(store.configure('c', { ...worker, ...extra }, undefined, undefined, 'shared-folder'), /cannot have a worktree or branch/);
  }
  await store.configure('c', worker, undefined, undefined, 'shared-folder');
  const saved = JSON.parse(await readFile(store.file, 'utf8')).agents[1];
  assert.deepEqual(saved, { ...worker, coordinator: false });
});

test('shared-folder mode: a folder outside any repository configures, reloads, runs and resumes workers without Git', async t => {
  const validateWorkspace = async () => assert.fail('shared-folder mode must not run Git validation');
  const f = await runtimes(t, { validateWorkspace }, plainFolder);
  const before = await readFile(f.c.store.file, 'utf8');
  for (const extra of [workspaceFields, { worktree: '.worker' }, { branch: 'work/test' }]) {
    await assert.rejects(f.c.tool('configure_worker', { ...f.values, ...extra }), /not inside a Git repository.*cannot have a worktree or branch/);
  }
  assert.equal(await readFile(f.c.store.file, 'utf8'), before);
  assert.match(await f.w.beforeRunInstructions(), /Anonymous\/unloaded worker/);

  await f.configure();
  const saved = JSON.parse(await readFile(f.c.store.file, 'utf8')).agents.find(a => a.sessionId === 'w');
  assert.equal(Object.hasOwn(saved, 'worktree'), false); assert.equal(Object.hasOwn(saved, 'branch'), false);
  assert.equal(f.w.responsibility.name, 'Builder');
  const prompt = await f.w.beforeRunInstructions();
  assert.match(prompt, /Identity: Builder/);
  assert.ok(prompt.includes(`you work directly in the project folder ${f.root}.`));
  assert.match(prompt, /shared with every other session and is not a Git repository/);
  assert.doesNotMatch(prompt, /Worktree:|Branch:|NOT READY/);
  const coordinator = await f.c.beforeRunInstructions();
  assert.match(coordinator, /Workspace mode: shared-folder\./);
  assert.doesNotMatch(coordinator, /incomplete configuration/);

  await f.c.tool('send', { to: 'Builder', subject: 'Test subject', message: 'Change only notes.txt' });
  assert.match(f.messages.at(-1).text, /Change only notes\.txt/);
  await f.w.tool('report_work', { status: 'ready_for_review', subject: 'Test subject', summary: 'Changed notes.txt' });
  await f.w.report();
  const report = JSON.parse(f.messages.at(-1).text.split('\n')[1]);
  assert.equal(report.workspaceState, 'loaded');
  assert.equal(Object.hasOwn(report, 'worktree'), false);

  const roster = await f.c.tool('list', {});
  assert.match(roster.workspace, /shared project folder/);
  assert.equal(roster.agents.find(a => a.sessionId === 'w').worktree, undefined);
  const status = (await f.c.tool('worker_status', { name: 'Builder', probe: true })).workers[0];
  assert.equal(status.configuration, 'configured (not proof of loaded configuration)');
  assert.match(status.workspace, /shared project folder/);
  assert.equal(status.worktree, null); assert.equal(status.branch, null);
  assert.equal(status.connection.state, 'connected');

  await f.w.close();
  await f.c.tool('resume_worker', { to: 'Builder', confirmClosed: true });
  assert.deepEqual(f.launches.map(launch => launch.sessionId), ['w']);
  const restarted = await f.start('w');
  assert.equal(restarted.responsibility.name, 'Builder');
  assert.match(await restarted.beforeRunInstructions(), /you work directly in the project folder/);
  assert.match(f.messages.at(-1).text, /"workspaceState":"loaded"/);
});

test('shared-folder mode: a leftover worktree or branch is not ready until reconfigured, never a fallback to the project folder', async t => {
  const f = await runtimes(t, {}, plainFolder);
  await f.c.store.update('c', config => { config.agents.push({ ...f.values, ...workspaceFields, coordinator: false }); });
  await assert.rejects(f.c.tool('reload_worker', { to: 'Builder' }), /cannot have a worktree or branch/);
  assert.equal(f.w.responsibility, undefined);
  const prompt = await f.w.beforeRunInstructions();
  assert.match(prompt, /NOT READY.*cannot have a worktree or branch; configure the worker without them/);
  assert.doesNotMatch(prompt, /you work directly/);
  await assert.rejects(f.c.tool('resume_worker', { to: 'Builder', confirmClosed: true }), /cannot have a worktree or branch/);
  assert.equal(f.launches.length, 0);
  await f.w.report();
  assert.match(f.messages.at(-1).text, /"workspaceState":"not_ready"/);
  assert.equal((await f.c.tool('worker_status', { name: 'Builder' })).workers[0].configuration, 'reconfiguration_required');
  await assert.rejects(f.c.tool('send', { to: 'Builder', subject: 'Test subject', message: 'Premature assignment' }), /load responsibility/);
  await f.configure();
  assert.match(await f.w.beforeRunInstructions(), /you work directly in the project folder/);
  assert.equal((await f.c.tool('worker_status', { name: 'Builder' })).workers[0].configuration, 'configured (not proof of loaded configuration)');
});

test('git init turns a shared folder into worktrees mode on the next check; loaded workers become incomplete until given a worktree', async t => {
  const f = await runtimes(t, {}, plainFolder); await f.configure();
  assert.match(await f.w.beforeRunInstructions(), /you work directly in the project folder/);
  await createGitWorkspace(f.root);
  assert.equal(await detectWorkspaceMode(f.root), 'worktrees');

  const coordinator = await f.c.beforeRunInstructions();
  assert.match(coordinator, /Workers with incomplete configuration: \["Builder"\]/);
  assert.doesNotMatch(coordinator, /Workspace mode: shared-folder/);
  const prompt = await f.w.beforeRunInstructions();
  assert.match(prompt, /NOT READY.*requires worktree and branch/);
  assert.equal(f.w.responsibility, undefined);
  await f.w.report();
  assert.match(f.messages.at(-1).text, /"workspaceState":"not_ready"/);
  assert.equal((await f.c.tool('worker_status', { name: 'Builder' })).workers[0].configuration, 'reconfiguration_required');
  assert.equal((await f.c.tool('list', {})).workspace, undefined);
  await assert.rejects(f.c.tool('configure_worker', f.values), /requires worktree and branch/);
  await assert.rejects(f.c.tool('reload_worker', { to: 'Builder' }), /requires worktree and branch/);
  await assert.rejects(f.c.tool('resume_worker', { to: 'Builder', confirmClosed: true }), /requires worktree and branch/);

  // The existing legacy-entry path: supply the real worktree and branch, then reload.
  await f.c.tool('configure_worker', { ...f.values, ...workspaceFields });
  await f.c.tool('reload_worker', { to: 'Builder' });
  const migrated = await f.w.beforeRunInstructions();
  assert.ok(migrated.includes(`Worktree: ${path.join(f.root, workspaceFields.worktree)}`));
  assert.match(migrated, /Branch: work\/test/);
  assert.doesNotMatch(await f.c.beforeRunInstructions(), /incomplete configuration/);
});
