import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Intercom } from '../dist/runtime.js';
import { ConfigStore, validateConfig } from '../dist/config.js';
import { CHECK_INTERVAL_MS, checkDue, installUpdate, latestVersion, managedInstall, newer, piInvocation } from '../dist/update.js';
import { fakeWorkspace, workspaceFields } from './workspace-fixture.mjs';
import { logWritersClosed } from './log-teardown.mjs';

// No test here reaches the network or runs a real install: fetch, the installer and the clock are injected.
const START = Date.parse('2026-12-05T12:00:00.000Z'), HOUR = 60 * 60 * 1000;
const SENT = { accepted: true, completion: 'not awaited' };

async function fixture(t, overrides = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'intercom-update-')));
  await new ConfigStore(root).initialize('c', 12345);
  const endpoints = new Map(), all = [];
  const calls = { managed: 0, latest: 0, installed: 0, install: [] };
  const state = { now: START, disk: '0.14.0', latestVersion: '0.14.0', installs: '0.15.0' };
  const update = {
    current: '0.14.0',
    managed: async () => { calls.managed++; return true; },
    latest: async () => { calls.latest++; return state.latestVersion; },
    installed: async () => { calls.installed++; return state.disk; },
    install: async folder => { calls.install.push(folder); state.disk = state.installs; },
    now: () => state.now,
    ...overrides,
  };
  let nextPort = 30000;
  const options = { ...fakeWorkspace, update,
    launch: async () => assert.fail('must not launch'), observe: () => ({ record() {}, close() {} }),
    listen: async (_port, accept) => { const port = nextPort++; endpoints.set(port, accept); return { port, close: async () => { endpoints.delete(port); } }; },
    send: async (port, message) => { const accept = endpoints.get(port); if (!accept) throw new Error('unreachable'); await accept(message); },
    probe: async agent => ({ sessionId: agent.sessionId, state: 'disconnected', checkedAt: new Date().toISOString(), reason: 'refused' }) };
  async function start(id) {
    const messages = [], notices = [];
    const host = { cwd: root, sessionId: () => id, busy: () => false, deliver: text => messages.push(text), setName: async () => {}, notify: text => notices.push(text) };
    const runtime = new Intercom(host, options); all.push(runtime); await runtime.start();
    return { runtime, messages, notices };
  }
  t.after(async () => { for (const runtime of all) await runtime.close(); await logWritersClosed(); await rm(root, { recursive: true, force: true }); });
  const c = await start('c'), w = await start('w');
  await c.runtime.tool('configure_worker', { ...workspaceFields, sessionId: 'w', port: w.runtime.endpoint.port, projectDirectory: '.', name: 'Builder', description: 'Build assigned tasks' });
  await c.runtime.tool('reload_worker', { to: 'Builder' });
  const send = (message = 'Assignment') => c.runtime.tool('send', { to: 'Builder', subject: 'Test subject', message });
  // The check is a background task of the runtime; tests wait for it explicitly.
  const settled = async () => { while (c.runtime.updateCheck) await c.runtime.updateCheck; };
  const saved = async () => JSON.parse(await readFile(c.runtime.store.file, 'utf8')).lastUpdateCheck;
  const updates = () => c.notices.filter(notice => /Intercom \d+\.\d+\.\d+ is /.test(notice));
  // Registration and status from setup are already in the coordinator's conversation; nothing may be added to it.
  return { root, c, w, calls, state, update, send, settled, saved, updates, conversation: c.messages.length };
}

test('version comparison is strict and stable-only; the 24-hour window treats missing, unreadable and future times as due', () => {
  for (const [candidate, current] of [['0.14.1', '0.14.0'], ['0.15.0', '0.14.9'], ['1.0.0', '0.99.99'], ['0.14.10', '0.14.9']]) assert.equal(newer(candidate, current), true, `${candidate} > ${current}`);
  for (const [candidate, current] of [['0.14.0', '0.14.0'], ['0.13.9', '0.14.0'], ['0.15.0-rc.1', '0.14.0'], ['v0.15.0', '0.14.0'], ['0.15', '0.14.0'], ['banana', '0.14.0'], [undefined, '0.14.0'], [15, '0.14.0'], ['0.15.0', 'unknown'], ['9007199254740993.0.0', '0.14.0']]) {
    assert.equal(newer(candidate, current), false, `${candidate} vs ${current}`);
  }
  const at = ms => new Date(START - ms).toISOString();
  assert.equal(checkDue(undefined, START), true);
  assert.equal(checkDue(at(0), START), false);
  assert.equal(checkDue(at(CHECK_INTERVAL_MS - 1), START), false);
  assert.equal(checkDue(at(CHECK_INTERVAL_MS), START), true);
  assert.equal(checkDue(at(-1000), START), true, 'a time in the future must not postpone the check');
  assert.equal(checkDue('yesterday', START), true);
  assert.equal(CHECK_INTERVAL_MS, 24 * HOUR);
});

test('config accepts an absent or exact ISO lastUpdateCheck and rejects anything else', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'intercom-update-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new ConfigStore(root); await store.initialize('c', 12345);
  const config = await store.read();
  assert.equal(config.lastUpdateCheck, undefined, 'an old config means never checked');
  assert.equal(validateConfig({ ...config, lastUpdateCheck: '2026-12-05T12:00:00.000Z' }).lastUpdateCheck, '2026-12-05T12:00:00.000Z');
  for (const value of ['', 'yesterday', '2026-12-05', '2026-12-05T12:00:00Z', '2026-12-05T13:00:00.000+01:00', 1764936000000, null, {}]) {
    assert.throws(() => validateConfig({ ...config, lastUpdateCheck: value }), /invalid lastUpdateCheck/, JSON.stringify(value));
  }
  await store.update('c', current => { current.lastUpdateCheck = '2026-12-05T12:00:00.000Z'; });
  assert.equal((await store.read()).lastUpdateCheck, '2026-12-05T12:00:00.000Z');
});

test('the registry request is one bounded fetch; every bad answer rejects', async () => {
  const requests = [];
  const answer = (body, status = 200) => async (url, init) => { requests.push({ url, init }); return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }); };
  assert.equal(await latestVersion(answer({ name: '@comput/pi-intercom', version: '0.15.0' })), '0.15.0');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://registry.npmjs.org/@comput%2fpi-intercom/latest');
  assert.equal(requests[0].init.redirect, 'error');
  assert.ok(requests[0].init.signal instanceof AbortSignal);
  assert.equal(requests[0].init.signal.aborted, true, 'the request is released once settled');
  assert.equal(requests[0].init.method, undefined); assert.equal(requests[0].init.body, undefined);
  // Just under the 64 KiB cap is still an answer.
  const padded = JSON.stringify({ name: '@comput/pi-intercom', version: '0.15.0' }) + ' '.repeat(64 * 1024 - 60);
  assert.equal(await latestVersion(answer(padded)), '0.15.0');
  for (const bad of [
    answer({ name: '@comput/pi-intercom', version: '0.15.0' }, 500), answer({ name: '@comput/pi-intercom', version: '0.15.0' }, 404),
    answer({ name: '@comput/other', version: '0.15.0' }),
    answer({ name: '@comput/pi-intercom', version: '0.15.0-rc.1' }),
    answer({ name: '@comput/pi-intercom', version: 15 }),
    answer({ name: '@comput/pi-intercom' }), answer(null), answer('<html>'), answer([]), answer(''), answer('{"name":'),
    async () => new Response(null, { status: 200 }),
    async () => { throw new TypeError('fetch failed'); },
  ]) await assert.rejects(latestVersion(bad));
  // A registry that never answers is cut off at the limit.
  const hanging = (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  const started = Date.now();
  await assert.rejects(latestVersion(hanging, 30), /timed out/);
  assert.ok(Date.now() - started < 2000);
});

// Headers arrive, then the body: part of it and nothing more, or more and more without end.
function bodyResponse(t, { endless = false } = {}) {
  const stream = { cancelled: false, pulled: 0 };
  const chunk = new TextEncoder().encode(endless ? ' '.repeat(16 * 1024) : '{"name":"@comput/pi-intercom",');
  const body = new ReadableStream({
    start(controller) { if (!endless) controller.enqueue(chunk); },
    pull(controller) { if (endless) { stream.pulled++; controller.enqueue(chunk); } },
    cancel() { stream.cancelled = true; },
  }, { highWaterMark: 0 });
  const request = async (_url, init) => { stream.signal = init.signal; return new Response(body, { status: 200 }); };
  return { stream, request };
}

test('a body that stalls after the headers settles at the limit and cancels the stream', async t => {
  const { stream, request } = bodyResponse(t);
  const started = Date.now();
  await assert.rejects(latestVersion(request, 50), /update check timed out/);
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 45 && elapsed < 2000, `settled after ${elapsed} ms`);
  assert.equal(stream.signal.aborted, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stream.cancelled, true, 'the connection is released');
});

test('an endless or oversized body is refused at 64 KiB instead of being buffered', async t => {
  const { stream, request } = bodyResponse(t, { endless: true });
  await assert.rejects(latestVersion(request, 5000), /answer is too large/);
  assert.ok(stream.pulled >= 4 && stream.pulled <= 6, `read ${stream.pulled} chunks of 16 KiB`);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stream.cancelled, true);
  const large = JSON.stringify({ name: '@comput/pi-intercom', version: '0.15.0', readme: 'x'.repeat(64 * 1024) });
  await assert.rejects(latestVersion(async () => new Response(large)), /answer is too large/);
});

test('a stalled registry no longer blocks the session: the next daily check runs', async t => {
  const stalled = [];
  const f = await fixture(t, { latest: () => { f.calls.latest++; const { stream, request } = bodyResponse(t); stalled.push(stream); return latestVersion(request, 50); } });
  assert.deepEqual(await f.send(), { accepted: true, completion: 'not awaited' });
  await f.settled();
  assert.equal(f.c.runtime.updateCheck, undefined, 'the in-flight guard is released');
  f.state.now = START + 24 * HOUR;
  await f.send(); await f.settled();
  assert.equal(f.calls.latest, 2);
  assert.ok(stalled.every(stream => stream.signal.aborted));
  assert.deepEqual(f.updates(), []);
});

test('only the folders Pi installs npm packages into count as a managed install', async t => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'intercom-update-install-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const agent = path.join(base, 'agent'), project = path.join(base, 'project'), other = path.join(base, 'other project');
  const personal = path.join(agent, 'npm', 'node_modules', '@comput', 'pi-intercom');
  const local = path.join(project, '.pi', 'npm', 'node_modules', '@comput', 'pi-intercom');
  const checkout = path.join(base, 'checkout'), temporary = path.join(agent, 'tmp', 'extensions', 'npm', 'node_modules', '@comput', 'pi-intercom');
  const sibling = path.join(agent, 'npm', 'node_modules', '@comput', 'pi-telegram'), git = path.join(agent, 'git', 'github.com', 'mbundgaard', 'pi-intercom');
  for (const folder of [personal, local, checkout, temporary, sibling, git, other]) await mkdir(folder, { recursive: true });
  assert.equal(await managedInstall(personal, agent, project), true);
  assert.equal(await managedInstall(personal, agent, other), true, 'a personal install serves every project');
  assert.equal(await managedInstall(local, agent, project), true);
  assert.equal(await managedInstall(local, agent, other), false, "another project's local install is not this project's");
  const link = path.join(base, 'link'); await symlink(personal, link);
  assert.equal(await managedInstall(link, agent, project), true, 'compared by real path');
  // A source checkout (settings path or -e), a temporary -e copy, a git package and other packages never install.
  for (const folder of [checkout, temporary, sibling, git, path.join(personal, 'src'), path.join(base, 'missing')]) assert.equal(await managedInstall(folder, agent, project), false, folder);
  assert.equal(await managedInstall(personal, path.join(base, 'no-agent'), other), false);
  // A symlinked agent folder is still the agent folder; a checkout linked into the managed location is still a checkout.
  const agentLink = path.join(base, 'agent-link'); await symlink(agent, agentLink);
  assert.equal(await managedInstall(personal, agentLink, other), true);
  await rm(personal, { recursive: true }); await symlink(checkout, personal);
  assert.equal(await managedInstall(personal, agent, project), false);
  assert.equal(await managedInstall(checkout, agent, project), false);
});

test("only a script that is Pi's own CLI is run: an SDK host, a compiled binary or anything unclear runs nothing", async t => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'intercom-update-pi-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const pkg = async (folder, manifest) => { await mkdir(folder, { recursive: true }); await writeFile(path.join(folder, 'package.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest)); };
  const file = async (target, text = '') => { await mkdir(path.dirname(target), { recursive: true }); await writeFile(target, text); return target; };
  const pi = path.join(base, 'release', 'node_modules', '@earendil-works', 'pi-coding-agent');
  await pkg(pi, { name: '@earendil-works/pi-coding-agent', bin: { pi: 'dist/bundle/cli.js' } });
  const cli = await file(path.join(pi, 'dist', 'bundle', 'cli.js'));
  const otherScript = await file(path.join(pi, 'dist', 'cli.js'));
  const binLink = path.join(base, 'release', 'node_modules', '.bin', 'pi');
  await mkdir(path.dirname(binLink)); await symlink(cli, binLink);
  const at = (script, exec = '/n/node') => piInvocation(['update', 'x'], ['/n/node', script], exec);
  assert.deepEqual(await at(cli), { command: '/n/node', args: [cli, 'update', 'x'] });
  assert.deepEqual(await at(binLink), { command: '/n/node', args: [cli, 'update', 'x'] }, 'the .bin link resolves to the CLI');
  assert.deepEqual(await at(cli, '/usr/bin/bun'), { command: '/usr/bin/bun', args: [cli, 'update', 'x'] }, 'run with the runtime that runs Pi');
  // A program embedding Pi through the SDK: its own script, with Pi as a dependency next to it.
  const host = path.join(base, 'host');
  await pkg(host, { name: 'my-agent-host', bin: { pi: 'main.js' } });
  const hostMain = await file(path.join(host, 'main.js'));
  await pkg(path.join(host, 'node_modules', '@earendil-works', 'pi-coding-agent'), { name: '@earendil-works/pi-coding-agent', bin: { pi: 'dist/bundle/cli.js' } });
  // A package that only claims Pi's name, a malformed manifest and no manifest at all.
  const impostor = path.join(base, 'impostor');
  await pkg(impostor, { name: '@earendil-works/pi-coding-agent', bin: { pi: 'cli.js' } });
  const impostorOther = await file(path.join(impostor, 'tool.js'));
  const broken = path.join(base, 'broken'); await pkg(broken, '{ not json');
  const brokenScript = await file(path.join(broken, 'cli.js'));
  const stringBin = path.join(base, 'string-bin'); await pkg(stringBin, { name: '@earendil-works/pi-coding-agent', bin: 'cli.js' });
  const stringBinScript = await file(path.join(stringBin, 'cli.js'));
  const loose = await file(path.join(base, 'loose', 'cli.js'));
  for (const script of [hostMain, otherScript, impostorOther, brokenScript, stringBinScript, loose, path.join(base, 'missing.js'), '/$bunfs/root/pi', 'B:\\~BUN\\root\\pi.exe']) {
    assert.equal(await at(script), undefined, script);
  }
  assert.equal(await piInvocation(['update', 'x'], ['/opt/pi'], '/opt/pi'), undefined, 'no script: a compiled binary is not trusted');
  // Reaching the filesystem root without any package.json is not Pi either.
  assert.equal(await at(path.join(path.parse(base).root, 'no-such-dir', 'cli.js')), undefined);
});

test("the install runs the running Pi's own `update` command once: no shell, no terminal output, bounded", async () => {
  const spawned = [];
  const run = behaviour => (command, args, options) => {
    const child = new EventEmitter(); child.killed = 0; child.kill = () => { child.killed++; };
    spawned.push({ command, args, options, child });
    queueMicrotask(() => behaviour(child));
    return child;
  };
  const located = [];
  const locate = async args => { located.push(args); return { command: '/n/node', args: ['/pi/cli.js', ...args] }; };
  await installUpdate('/project', run(child => child.emit('exit', 0)), undefined, locate);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].command, '/n/node');
  assert.deepEqual(spawned[0].args, ['/pi/cli.js', 'update', 'npm:@comput/pi-intercom']);
  assert.deepEqual(located, [['update', 'npm:@comput/pi-intercom']]);
  assert.deepEqual(spawned[0].options, { cwd: '/project', stdio: 'ignore', windowsHide: true });
  await assert.rejects(installUpdate('/project', run(child => child.emit('exit', 1)), undefined, locate), /update command failed/);
  await assert.rejects(installUpdate('/project', run(child => child.emit('exit', null, 'SIGTERM')), undefined, locate), /update command failed/);
  await assert.rejects(installUpdate('/project', run(child => child.emit('error', Object.assign(new Error('spawn pi ENOENT'), { code: 'ENOENT' }))), undefined, locate), /ENOENT/);
  await assert.rejects(installUpdate('/project', run(() => {}), 20, locate), /timed out/);
  assert.equal(spawned.at(-1).child.killed, 1);
  assert.equal(spawned.length, 5, 'one attempt each, never a retry');
  // Not Pi's CLI: nothing is spawned, and the caller treats it as a failed install.
  await assert.rejects(installUpdate('/project', run(() => assert.fail('must not spawn')), undefined, async () => undefined), /not Pi's command-line interface/);
  // This test process is node running the test runner, not Pi: the default lookup refuses it too.
  await assert.rejects(installUpdate('/project', run(() => assert.fail('must not spawn'))), /not Pi's command-line interface/);
  assert.equal(spawned.length, 5);
});

test('intercom_list does not return the update timestamp to the model; it stays in the config file', async t => {
  const f = await fixture(t);
  await f.send(); await f.settled();
  assert.equal(await f.saved(), new Date(START).toISOString());
  for (const runtime of [f.c.runtime, f.w.runtime]) {
    const roster = await runtime.tool('list', {});
    assert.equal(Object.hasOwn(roster, 'lastUpdateCheck'), false);
    assert.doesNotMatch(JSON.stringify(roster), /lastUpdateCheck|2026-12-05T12:00:00/);
    assert.equal(roster.agents.length, 2);
  }
  assert.equal(await f.saved(), new Date(START).toISOString(), 'listing does not change the file');
});

test('a coordinator send checks once the last check is 24 hours old, and writes the time before asking the registry', async t => {
  let seenBeforeRegistry;
  const f = await fixture(t, { latest: async () => { f.calls.latest++; seenBeforeRegistry = await f.saved(); return '0.14.0'; } });
  assert.equal(await f.saved(), undefined);
  assert.deepEqual(await f.send(), SENT); await f.settled();
  assert.equal(f.calls.latest, 1, 'never checked means due');
  assert.equal(seenBeforeRegistry, new Date(START).toISOString());
  assert.equal(await f.saved(), new Date(START).toISOString());

  f.state.now = START + 24 * HOUR - 1;
  await f.send(); await f.settled();
  assert.equal(f.calls.latest, 1, 'not due yet');
  assert.equal(f.calls.managed, 1);
  assert.equal(await f.saved(), new Date(START).toISOString());

  f.state.now = START + 24 * HOUR;
  await f.send(); await f.settled();
  assert.equal(f.calls.latest, 2);
  assert.equal(await f.saved(), new Date(START + 24 * HOUR).toISOString());
  assert.deepEqual(f.updates(), []); assert.deepEqual(f.calls.install, []);
});

test('two sends at the same moment start one check; the next one the same day starts none', async t => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { latest: async () => { f.calls.latest++; await gate; return '0.15.0'; } });
  assert.deepEqual(await Promise.all([f.send('First'), f.send('Second')]), [SENT, SENT]);
  await f.send('Third');
  release(); await f.settled();
  await f.send('Fourth'); await f.settled();
  assert.equal(f.calls.managed, 1); assert.equal(f.calls.latest, 1);
  assert.deepEqual(f.calls.install, [f.root]);
  assert.equal(f.updates().length, 1);
});

test('a check recorded by someone else after this send read the config stops before the registry', async t => {
  // The send decided "due" from the config it had read; the write is re-checked inside the serialized update.
  const other = '2026-12-05T11:59:59.000Z';
  const f = await fixture(t, { managed: async () => { f.calls.managed++; await new ConfigStore(f.root).update('c', config => { config.lastUpdateCheck = other; }); return true; } });
  f.state.latestVersion = '0.15.0';
  assert.deepEqual(await f.send(), SENT); await f.settled();
  assert.equal(f.calls.managed, 1); assert.equal(f.calls.latest, 0); assert.deepEqual(f.calls.install, []);
  assert.equal(await f.saved(), other);
  assert.deepEqual(f.updates(), []);
});

test('worker sends, failed sends and every other tool never start a check', async t => {
  const f = await fixture(t);
  await f.w.runtime.tool('send', { to: 'Coordinator', subject: 'Test subject', message: 'Progress' });
  await f.w.runtime.tool('report_work', { status: 'ready_for_review', subject: 'Test subject', summary: 'Done' });
  await f.w.runtime.tool('report_status', {});
  for (const [operation, args] of [['list', {}], ['worker_status', {}], ['request_status', { to: 'Builder' }], ['reload_worker', { to: 'Builder' }],
    ['configure_monitor', { autoOpen: false }], ['configure_models', { worker: null }], ['set_multiplexer', { multiplexer: 'herdr' }]]) await f.c.runtime.tool(operation, args);
  await assert.rejects(f.c.runtime.tool('send', { to: 'Builder', message: 'No subject' }));
  await f.w.runtime.close();
  await assert.rejects(f.send('Nobody is listening'), /unreachable/);
  await f.settled();
  assert.deepEqual(f.calls, { managed: 0, latest: 0, installed: 0, install: [] });
  assert.equal(await f.saved(), undefined);
  assert.equal(f.w.runtime.updateCheck, undefined);
});

test('a registry failure, timeout or unusable answer is silent and is not retried until the next daily window', async t => {
  const answers = [() => { throw new TypeError('fetch failed'); }, () => { throw new DOMException('The operation timed out', 'TimeoutError'); }, () => 'banana', () => '0.15.0-rc.1', () => undefined];
  const f = await fixture(t, { latest: async () => answers[f.calls.latest++]() });
  for (let day = 0; day < answers.length; day++) {
    f.state.now = START + day * 24 * HOUR;
    const delivered = f.w.messages.length;
    assert.deepEqual(await f.send(), SENT); await f.settled();
    assert.deepEqual(await f.send(), SENT); await f.settled();
    assert.equal(f.calls.latest, day + 1, 'one attempt per day');
    assert.equal(await f.saved(), new Date(f.state.now).toISOString(), 'the attempt is recorded even though it failed');
    assert.equal(f.w.messages.length, delivered + 2);
  }
  assert.deepEqual(f.c.notices.filter(notice => /update|install/i.test(notice)), []);
  assert.deepEqual(f.calls.install, []); assert.equal(f.calls.installed, 0);
  assert.equal(f.c.messages.length, f.conversation, 'nothing was added to the coordinator conversation');
});

test('an equal or older registry version does nothing', async t => {
  const f = await fixture(t);
  for (const [day, version] of [[0, '0.14.0'], [1, '0.13.9'], [2, '0.9.99']]) {
    f.state.now = START + day * 24 * HOUR; f.state.latestVersion = version;
    await f.send(); await f.settled();
  }
  assert.equal(f.calls.latest, 3);
  assert.deepEqual(f.calls.install, []); assert.equal(f.calls.installed, 0);
  assert.deepEqual(f.updates(), []);
});

test('a newer version is installed once and announced once, in the Pi UI only', async t => {
  const f = await fixture(t);
  f.state.latestVersion = '0.15.0';
  const before = f.c.notices.length, delivered = f.w.messages.length;
  assert.deepEqual(await f.send('Build the parser'), SENT); await f.settled();
  assert.deepEqual(f.calls.install, [f.root], 'run in the project folder, once');
  assert.equal(f.c.notices.length, before + 1);
  const notice = f.c.notices.at(-1);
  assert.equal(notice, 'Intercom 0.15.0 is installed; this session still runs 0.14.0. Run Pi /reload in every session, coordinator and workers, and reopen the worker overview.');
  // Nothing reaches a conversation: the worker got the one message, the coordinator nothing, the tool result is unchanged.
  assert.equal(f.c.messages.length, f.conversation, 'nothing was added to the coordinator conversation');
  assert.equal(f.w.messages.length, delivered + 1);
  assert.match(f.w.messages.at(-1), /Build the parser/);
  assert.doesNotMatch(f.w.messages.join('\n'), /0\.15\.0|reload|update/i);
  assert.deepEqual(f.w.notices.filter(text => /0\.15\.0/.test(text)), [], 'workers are not notified');
  assert.doesNotMatch(await f.c.runtime.beforeRunInstructions(), /0\.15\.0|installed|\/reload/i, 'no system-prompt text');

  await f.send(); await f.send(); await f.settled();
  assert.equal(f.calls.latest, 1); assert.equal(f.calls.install.length, 1); assert.equal(f.c.notices.length, before + 1);
  // Next day, still not reloaded: the files are already current, so nothing is installed again; one reminder to reload.
  f.state.now = START + 24 * HOUR;
  await f.send(); await f.settled();
  assert.equal(f.calls.install.length, 1);
  assert.equal(f.c.notices.length, before + 2);
  assert.equal(f.c.notices.at(-1), notice);
});

test('a failed install is announced once with the version and the manual command, and not retried that day', async t => {
  const f = await fixture(t, { install: async folder => { f.calls.install.push(folder); throw new Error('PiIntercom: update command failed'); } });
  f.state.latestVersion = '0.15.0';
  const before = f.c.notices.length;
  assert.deepEqual(await f.send(), SENT); await f.settled();
  await f.send(); await f.settled();
  assert.equal(f.calls.install.length, 1);
  assert.equal(f.c.notices.length, before + 1);
  assert.equal(f.c.notices.at(-1), 'Intercom 0.15.0 is available but could not be installed automatically. Run `pi update npm:@comput/pi-intercom` yourself, then Pi /reload in every session.');
  assert.equal(f.c.messages.length, f.conversation, 'nothing was added to the coordinator conversation');
  assert.doesNotMatch(f.w.messages.join('\n'), /0\.15\.0/);
});

test('a failed install after which the new version is on disk anyway (another project updated at the same moment) is announced as installed', async t => {
  // npm can fail one of two simultaneous `pi update` runs with ENOTEMPTY while the other installs the package.
  const f = await fixture(t, { install: async folder => { f.calls.install.push(folder); f.state.disk = '0.15.0'; throw new Error('PiIntercom: update command failed'); } });
  f.state.latestVersion = '0.15.0';
  const before = f.c.notices.length;
  await f.send(); await f.settled();
  assert.equal(f.calls.install.length, 1);
  assert.equal(f.calls.installed, 2, 'read again after the failure');
  assert.equal(f.c.notices.length, before + 1);
  assert.equal(f.c.notices.at(-1), 'Intercom 0.15.0 is installed; this session still runs 0.14.0. Run Pi /reload in every session, coordinator and workers, and reopen the worker overview.');
});

test('a failed install is still a failure when the disk holds less than the offered version, or cannot be read again', async t => {
  // 0.14.1 is on disk (installed earlier, not reloaded); installing 0.15.0 fails and leaves it there.
  let reads = 0;
  const f = await fixture(t, {
    installed: async () => { f.calls.installed++; if (++reads > 1 && f.state.unreadable) throw new Error('EACCES'); return f.state.disk; },
    install: async folder => { f.calls.install.push(folder); throw new Error('PiIntercom: update command failed'); },
  });
  f.state.latestVersion = '0.15.0'; f.state.disk = '0.14.1';
  const before = f.c.notices.length;
  await f.send(); await f.settled();
  assert.equal(f.c.notices.length, before + 1);
  assert.match(f.c.notices.at(-1), /^Intercom 0\.15\.0 is available but could not be installed automatically\./);
  f.state.now = START + 24 * HOUR; f.state.unreadable = true; reads = 0;
  await f.send(); await f.settled();
  assert.equal(f.calls.install.length, 2);
  assert.equal(f.c.notices.length, before + 2);
  assert.match(f.c.notices.at(-1), /^Intercom 0\.15\.0 is available but could not be installed automatically\./);
});

test('an install that changes nothing (a pinned version) is neither announced nor reported as a failure', async t => {
  const f = await fixture(t);
  f.state.latestVersion = '0.15.0'; f.state.installs = '0.14.0';
  const before = f.c.notices.length;
  await f.send(); await f.settled();
  assert.equal(f.calls.install.length, 1);
  assert.equal(f.c.notices.length, before);
  // Whatever really is on disk is what gets announced, not the registry's answer.
  f.state.now = START + 24 * HOUR; f.state.installs = '0.14.2';
  await f.send(); await f.settled();
  assert.match(f.c.notices.at(-1), /^Intercom 0\.14\.2 is installed; this session still runs 0\.14\.0\./);
});

test('a session loaded from a local path or source checkout never checks, writes or installs', async t => {
  const f = await fixture(t, { managed: async () => { f.calls.managed++; return false; } });
  f.state.latestVersion = '0.15.0';
  const before = f.c.notices.length;
  for (let day = 0; day < 3; day++) { f.state.now = START + day * 24 * HOUR; assert.deepEqual(await f.send(), SENT); await f.settled(); }
  assert.equal(f.calls.managed, 3);
  assert.equal(f.calls.latest, 0); assert.equal(f.calls.installed, 0); assert.deepEqual(f.calls.install, []);
  assert.equal(await f.saved(), undefined);
  assert.equal(f.c.notices.length, before);
});

test('a slow, hanging or throwing check never delays, fails or changes the send', async t => {
  const never = new Promise(() => {});
  for (const overrides of [
    { latest: () => never }, { managed: () => never }, { install: () => never, latest: async () => '0.15.0' }, { installed: () => never, latest: async () => '0.15.0' },
    { now: () => { throw new Error('clock'); } }, { managed: () => { throw new Error('sync'); } }, { latest: () => { throw new Error('sync'); } },
    { installed: async () => { throw new Error('unreadable'); }, latest: async () => '0.15.0' },
  ]) {
    const f = await fixture(t, overrides);
    const before = f.c.notices.length, started = Date.now();
    assert.deepEqual(await f.send('Delivered regardless'), SENT);
    assert.ok(Date.now() - started < 1000, 'the send did not wait for the check');
    assert.match(f.w.messages.at(-1), /Delivered regardless/);
    assert.deepEqual(await f.send('Again'), SENT);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.c.notices.length, before);
    assert.equal(f.c.messages.length, f.conversation, 'nothing was added to the coordinator conversation');
  }
});

test('a check that outlives its session announces nothing', async t => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { install: async folder => { f.calls.install.push(folder); await gate; f.state.disk = '0.15.0'; } });
  f.state.latestVersion = '0.15.0';
  await f.send();
  while (!f.calls.install.length) await new Promise(resolve => setImmediate(resolve));
  const pending = f.c.runtime.updateCheck, before = f.c.notices.length;
  await f.c.runtime.close();
  release(); await pending;
  assert.equal(f.c.notices.length, before);
});
