import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createCoreCloseProvider } from '../dist/core-pane-close.js';
import { CORE_CONFLICT_ATTEMPTS, CoreConflictError } from '../dist/herdr-core.js';

async function fixture(t) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'hc-close-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = [path.join(dir, 'c.jsonl'), path.join(dir, 'w.jsonl')];
  await Promise.all(files.map((f, i) => writeFile(f, JSON.stringify({ type: 'session', id: i ? 'worker' : 'coordinator' }) + '\n')));
  const core = 'opaque-core-identity', calls = [], processes = new Map([[100, { start: '10', state: 'S' }], [200, { start: '20', state: 'S' }]]);
  const records = new Map([['t1', { address: 't1', state: 'live', created_ms: 1, foreground: { pid: 100 }, parent: null }], ['t2', { address: 't2', state: 'live', created_ms: 2, foreground: { pid: 200 }, parent: 't1' }]]);
  // Like core 0.1.18: `terminal.list` carries `machines` only when one has been added,
  // and `hidden_finished` counts the finished terminals a listing without `all` left out.
  const f = { coreVersion: '2.0.0', version: 1, calls, processes, records, after: undefined, committed: false, machines: [],
    value: { spaces: [{ id: 'sp1', name: 'Project', tabs: [1, 2].map(i => ({ id: `tb${i}`, name: i === 1 ? 'Main' : 'Worker', root: { id: `tb${i}`, type: 'row', children: [{ id: `p${i}`, type: 'block', content: { terminal: `t${i}` } }] } })) }] },
  };
  const call = async (method, params) => {
    calls.push({ method, params });
    await f.before?.(method, params);
    let result;
    if (method === 'server.status') result = { version: f.coreVersion, core: { id: core, name: 'host' }, pid: 99 };
    else if (method === 'terminal.get') result = records.get(params.terminal);
    else if (method === 'terminal.list') {
      const terminals = [...records.values()].filter(r => params.all || r.state !== 'finished');
      result = { terminals, hidden_finished: records.size - terminals.length, ...(f.machines.length ? { machines: f.machines } : {}) };
    } else if (method === 'machine.list') result = { machines: f.machines };
    else if (method === 'doc.get') result = { version: f.version, value: f.value };
    else if (method === 'terminal.kill') {
      assert.equal(f.committed, true, 'kill must follow the handoff commit');
      assert.equal(params.terminal, 't2');
      const r = records.get('t2'); r.state = 'finished'; r.foreground = null; r.finished_ms = 100;
      processes.delete(200); result = r;
    } else if (method === 'doc.set') {
      assert.equal(params.version, f.version); f.value = structuredClone(params.value); result = { version: ++f.version };
    } else assert.fail(method);
    result = structuredClone(result); await f.after?.(method, params, result); return result;
  };
  const options = i => ({ sessionId: () => i ? 'worker' : 'coordinator', sessionFile: () => files[i], env: { HC_TERMINAL_ID: i ? 't2' : 't1' }, platform: 'linux', pid: i ? 200 : 100, processIdentity: async pid => processes.get(pid), call, verificationMs: 0 });
  const c = createCoreCloseProvider(options(0)), w = createCoreCloseProvider(options(1));
  f.c = c; f.identity = await w.getIdentity(); f.guard = () => {}; f.commit = async () => { f.committed = true; }; return f;
}
test('guarded core close commits before one stop, verifies process exit, and removes only worker tab', async t => {
  const f = await fixture(t), main = structuredClone(f.value.spaces[0].tabs[0]);
  await f.c.inspect(f.identity, 'worker', f.guard);
  assert.deepEqual(await f.c.close(f.identity, 'worker', f.guard, f.commit), { paneClosed: true, workerExited: true });
  assert.deepEqual(f.value.spaces[0].tabs, [main]);
  assert.equal(f.calls.filter(c => c.method === 'terminal.kill').length, 1);
  await assert.rejects(f.c.close(f.identity, 'worker', f.guard, f.commit));
  assert.equal(f.calls.filter(c => c.method === 'terminal.kill').length, 1);
});
test('identity mismatch, active descendants and rejected handoff commit prevent termination', async t => {
  for (const kind of ['session', 'pid', 'child', 'commit']) {
    const f = await fixture(t);
    if (kind === 'session') f.identity.sessionId = 'another';
    if (kind === 'pid') f.processes.set(200, { start: '99', state: 'S' });
    if (kind === 'child') f.records.set('t3', { address: 't3', state: 'live', parent: 't2' });
    await assert.rejects(f.c.close(f.identity, 'worker', f.guard, kind === 'commit' ? async () => { throw new Error('epoch invalidated'); } : f.commit));
    assert.equal(f.calls.some(c => c.method === 'terminal.kill'), false);
  }
});
const finished = (address, parent = null) => ({ address, state: 'finished', created_ms: 1, finished_ms: 2, parent });
const machine = state => ({ name: 'rohan', target: 'rohan', id: 'other-core', host: 'rohan', version: '0.1.18', state });
const methods = f => f.calls.map(c => c.method);
test('closes on a core that omits machines and holds finished terminals in its history', async t => {
  const f = await fixture(t);
  for (const address of ['t5', 't6', 't7']) f.records.set(address, finished(address));
  f.after = (method, params, result) => {
    if (method !== 'terminal.list') return;
    assert.deepEqual(params, { all: true });
    assert.deepEqual(Object.keys(result).sort(), ['hidden_finished', 'terminals']);
    assert.equal(result.terminals.length, 5);
  };
  assert.deepEqual(await f.c.close(f.identity, 'worker', f.guard, f.commit), { paneClosed: true, workerExited: true });
  // The absent key is settled by the core's own machine list, once, before the stop.
  assert.equal(methods(f).filter(m => m === 'machine.list').length, 1);
  assert.ok(methods(f).indexOf('terminal.list') < methods(f).indexOf('machine.list'));
  assert.ok(methods(f).indexOf('machine.list') < methods(f).indexOf('terminal.kill'));
});
test('an explicit empty machines list needs no second question', async t => {
  const f = await fixture(t);
  f.after = (method, _params, result) => { if (method === 'terminal.list') result.machines = []; };
  assert.deepEqual(await f.c.close(f.identity, 'worker', f.guard, f.commit), { paneClosed: true, workerExited: true });
  assert.equal(methods(f).includes('machine.list'), false);
});
test('any other machine, an unanswered machine question or an incomplete inventory still refuses before the commit', async t => {
  const cases = {
    'connected machine listed with the terminals': f => { f.machines = [machine('connected')]; },
    'unreachable machine listed with the terminals': f => { f.machines = [machine('unreachable')]; },
    'machines key present but not a list': f => { f.after = (method, _p, result) => { if (method === 'terminal.list') result.machines = null; }; },
    'key absent while machine.list reports a machine': f => { f.after = (method, _p, result) => { if (method === 'machine.list') result.machines = [machine('unreachable')]; }; },
    'key absent and machine.list answers without a list': f => { f.after = (method, _p, result) => { if (method === 'machine.list') delete result.machines; }; },
    'key absent and machine.list is unavailable': f => { f.before = method => { if (method === 'machine.list') throw new Error('unsupported API method machine.list'); }; },
    'finished terminals left out of the inventory': f => { f.after = (method, _p, result) => { if (method === 'terminal.list') result.hidden_finished = 1; }; },
    'inventory without a hidden_finished count': f => { f.after = (method, _p, result) => { if (method === 'terminal.list') delete result.hidden_finished; }; },
  };
  for (const [name, arrange] of Object.entries(cases)) {
    const f = await fixture(t);
    f.records.set('t5', finished('t5'));
    arrange(f);
    await assert.rejects(f.c.close(f.identity, 'worker', f.guard, f.commit), undefined, name);
    assert.equal(f.committed, false, name);
    assert.equal(methods(f).some(m => m === 'terminal.kill' || m === 'doc.set'), false, name);
    assert.equal(f.value.spaces[0].tabs.length, 2, name);
  }
});
test('a finished terminal whose parent was removed from history does not block the close', async t => {
  const f = await fixture(t);
  f.records.set('t5', finished('t5', 't4')); // t4 ended and was removed; only its finished child remains.
  f.records.set('t6', finished('t6', 't5'));
  assert.deepEqual(await f.c.close(f.identity, 'worker', f.guard, f.commit), { paneClosed: true, workerExited: true });
  assert.equal(methods(f).filter(m => m === 'terminal.kill').length, 1);
});
test('live terminals with unknown or looping ancestry, or behind a finished child of the target, still refuse', async t => {
  const live = (address, parent) => ({ address, state: 'live', created_ms: 3, foreground: { pid: 300 }, parent });
  const cases = {
    'live terminal whose parent was removed': f => { f.records.set('t5', live('t5', 't4')); },
    'live terminal behind a finished terminal whose parent was removed': f => { f.records.set('t5', finished('t5', 't4')); f.records.set('t6', live('t6', 't5')); },
    'live terminal behind a finished child of the target': f => { f.records.set('t5', finished('t5', 't2')); f.records.set('t6', live('t6', 't5')); },
    'live terminals that are each other\'s parent': f => { f.records.set('t5', live('t5', 't6')); f.records.set('t6', live('t6', 't5')); },
    'target whose own parent was removed': f => { f.records.get('t2').parent = 't4'; },
  };
  for (const [name, arrange] of Object.entries(cases)) {
    const f = await fixture(t);
    arrange(f);
    await assert.rejects(f.c.close(f.identity, 'worker', f.guard, f.commit), undefined, name);
    assert.equal(f.committed, false, name);
    assert.equal(methods(f).some(m => m === 'terminal.kill' || m === 'doc.set'), false, name);
  }
});
test('lost stop response remains uncertain and never permits replay', async t => {
  const f = await fixture(t);
  f.after = method => { if (method === 'terminal.kill') throw new Error('lost response'); };
  await assert.rejects(f.c.close(f.identity, 'worker', f.guard, f.commit), /uncertain/);
  await assert.rejects(f.c.close(f.identity, 'worker', f.guard, f.commit));
  assert.equal(f.calls.filter(c => c.method === 'terminal.kill').length, 1);
});
test('a lost compare-and-set after termination removes the pane from the fresh document', async t => {
  const f = await fixture(t); let lost = 0;
  f.before = method => {
    if (method !== 'doc.set' || lost >= 2) return;
    f.value.spaces[0].tabs[0].name = `Main ${++lost}`; f.version++; // Another writer landed first.
    throw new CoreConflictError();
  };
  assert.deepEqual(await f.c.close(f.identity, 'worker', f.guard, f.commit), { paneClosed: true, workerExited: true });
  assert.deepEqual(f.calls.filter(c => c.method === 'doc.set').map(c => c.params.version), [1, 2, 3]);
  assert.deepEqual(f.value.spaces[0].tabs.map(tab => tab.name), ['Main 2']);
  assert.equal(f.calls.filter(c => c.method === 'terminal.kill').length, 1);
});
test('conflict retries after termination are bounded and end uncertain, without a second stop', async t => {
  const f = await fixture(t);
  f.before = method => { if (method === 'doc.set') { f.version++; throw new CoreConflictError(); } };
  await assert.rejects(f.c.close(f.identity, 'worker', f.guard, f.commit), /uncertain/);
  assert.equal(f.calls.filter(c => c.method === 'doc.set').length, CORE_CONFLICT_ATTEMPTS);
  assert.equal(f.calls.filter(c => c.method === 'terminal.kill').length, 1);
  assert.equal(f.value.spaces[0].tabs.length, 2);
});
test('unclassified layout rejection after termination is uncertain, with Main preserved', async t => {
  const f = await fixture(t), main = structuredClone(f.value.spaces[0].tabs[0]);
  f.after = method => { if (method === 'doc.set') throw new Error('conflict'); };
  await assert.rejects(f.c.close(f.identity, 'worker', f.guard, f.commit), /uncertain/);
  assert.deepEqual(f.value.spaces[0].tabs[0], main);
});
test('core worker close stays disabled on Windows without process-start identity proof', () => {
  assert.equal(createCoreCloseProvider({ platform: 'win32', env: { HC_TERMINAL_ID: 't1' }, sessionId: () => 'c', sessionFile: () => undefined }), undefined);
});
