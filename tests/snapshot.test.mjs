import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readObservationSnapshot } from '../dist/snapshot.js';
import { lastMessages } from '../dist/subject.js';

const writerId = '01900000-0000-7000-8000-000000000001';
async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'intercom-snapshot-'));
  const logs = path.join(root, '.pi-intercom', 'logs');
  await mkdir(logs, { recursive: true });
  const config = { version: 1, multiplexer: 'herdr', ignoredSecret: 'NEVER_RETURN', agents: [{
    sessionId: 'coordinator', name: 'Coordinator', description: 'Coordinate work', coordinator: true,
    projectDirectory: '.', port: 34567, dashboardPort: 34568, ignoredSecret: 'NEVER_RETURN',
  }] };
  const configFile = path.join(root, '.pi-intercom', 'config.json');
  await writeFile(configFile, JSON.stringify(config));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, logs, configFile };
}
const event = (timestamp, busy = false) => ({ version: 1, writerId, sessionId: 'coordinator', timestamp,
  event: 'host.activity', busy, outcome: busy ? 'started' : 'settled' });

test('snapshot projects allowlisted config and ordered log metadata without raw bodies', async t => {
  const f = await fixture(t);
  const first = event('2026-01-01T00:00:00.000Z', true), last = event('2026-01-01T00:00:01.000Z');
  await writeFile(path.join(f.logs, `writer-${writerId}.jsonl`), [
    JSON.stringify({ ...last, message: 'NEVER_RETURN', error: 'NEVER_RETURN' }),
    'not JSON', JSON.stringify(first), '{"incomplete":',
  ].join('\n'));
  const snapshot = await readObservationSnapshot(f.root);
  assert.equal(snapshot.staleAfterMs, 60000);
  assert.deepEqual(snapshot.events, [first, last]);
  assert.equal(snapshot.config.agents[0].name, 'Coordinator');
  assert.equal(snapshot.config.agents[0].dashboardPort, undefined, 'retired browser metadata is not projected');
  assert.doesNotMatch(JSON.stringify(snapshot), /NEVER_RETURN/);
  assert.deepEqual(snapshot.errors, []);
  assert.equal(snapshot.truncated, false);
});

test('snapshot is bounded, marks discarded older observations, and never rewrites files', async t => {
  const f = await fixture(t);
  const records = Array.from({ length: 700 }, (_, i) => event(new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString()));
  const logFile = path.join(f.logs, `writer-${writerId}.jsonl`);
  const content = records.map(x => JSON.stringify(x)).join('\n') + '\n';
  await writeFile(logFile, content);
  const before = await readFile(f.configFile, 'utf8');
  const snapshot = await readObservationSnapshot(f.root);
  assert.equal(snapshot.truncated, true);
  assert.ok(snapshot.events.length <= 500);
  assert.deepEqual(snapshot.events.at(-1), records.at(-1));
  assert.equal(await readFile(logFile, 'utf8'), content);
  assert.equal(await readFile(f.configFile, 'utf8'), before);
});

const receipt = (sessionId, peerSessionId, timestamp, extra = {}) => ({ version: 1, writerId, sessionId, peerSessionId, timestamp,
  event: 'transport.receipt', kind: 'message', outcome: 'http_receipt', ...extra });
const time = seconds => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
const row = (messages, sessionId) => {
  const message = messages.find(item => item.sessionId === sessionId);
  return message && [message.direction, message.peerSessionId, message.subject];
};

test('last message per worker: direction is the worker\'s own, newest wins, only delivered message/report/idle count', () => {
  const ids = ['a', 'b', 'd', 'e', 'f', 'g', 'h'];
  const messages = lastMessages([
    receipt('c', 'a', time(1), { subject: 'Assignment for A' }),
    receipt('a', 'c', time(5), { kind: 'report', reportStatus: 'ready_for_review', subject: 'Audit clean, 368 tests pass' }),
    receipt('c', 'a', time(3), { subject: 'Older follow-up' }),
    receipt('a', 'b', time(4), { subject: 'Peer findings' }),
    receipt('d', 'c', time(2), { kind: 'report', reportStatus: 'blocked', subject: 'Missing credentials' }),
    receipt('e', 'c', time(2), { kind: 'report', reportStatus: 'needs_decision', subject: 'Which branch?' }),
    receipt('f', 'c', time(2), { kind: 'idle', subject: 'ignored for idle' }),
    receipt('c', 'g', time(2)),
    receipt('g', 'c', time(1), { kind: 'report', reportStatus: 'blocked' }),
    receipt('h', 'c', time(2), { kind: 'report', reportStatus: 'ready_for_review', subject: 'Done' }),
    receipt('h', 'c', time(6), { kind: 'report', reportStatus: 'clear' }),
    // Not delivered, or not a message: never shown.
    { ...receipt('c', 'b', time(9), { subject: 'Attempt only' }), event: 'transport.send', outcome: 'attempted' },
    { ...receipt('c', 'b', time(9), { subject: 'Failed' }), event: 'transport.failed', outcome: 'failed' },
    { ...receipt('b', 'c', time(9), { subject: 'Recipient side only' }), event: 'transport.received' },
    ...['registration', 'status', 'request_status', 'reload', 'stop', 'close', 'close_prepare', 'close_identity', 'close_request', 'handoff_report', 'close_ready', 'close_commit']
      .flatMap(kind => [receipt('c', 'b', time(9), { kind, subject: 'Control' }), receipt('b', 'c', time(9), { kind, subject: 'Control' })]),
    { ...receipt('c', 'b', time(9), { subject: 'No kind' }), kind: undefined },
    { ...receipt('c', undefined, time(9), { subject: 'No peer' }) },
    receipt('c', 'stranger', time(9), { subject: 'Unlisted session' }),
  ], ids);
  assert.deepEqual(row(messages, 'a'), ['sent', 'c', 'Ready for review: Audit clean, 368 tests pass']);
  assert.deepEqual(row(messages, 'b'), ['received', 'a', 'Peer findings']);
  assert.deepEqual(row(messages, 'd'), ['sent', 'c', 'Blocked: Missing credentials']);
  assert.deepEqual(row(messages, 'e'), ['sent', 'c', 'Needs decision: Which branch?']);
  assert.deepEqual(row(messages, 'f'), ['sent', 'c', 'Turn ended without a report']);
  assert.deepEqual(row(messages, 'g'), ['received', 'c', '—']);
  assert.deepEqual(row(messages, 'h'), ['sent', 'c', 'Report cleared']);
  assert.deepEqual(messages.map(message => message.sessionId).sort(), ids);
  assert.equal(messages.find(message => message.sessionId === 'a').timestamp, time(5));
  assert.deepEqual(row(lastMessages([receipt('g', 'c', time(1), { kind: 'report', reportStatus: 'blocked' })], ['g']), 'g'), ['sent', 'c', 'Blocked: —']);
  assert.deepEqual(lastMessages([], ids), []);
});

test('snapshot finds the newest delivered message across several log files and beyond the retained event window', async t => {
  const f = await fixture(t);
  const config = JSON.parse(await readFile(f.configFile, 'utf8'));
  for (const id of ['a', 'b']) config.agents.push({ sessionId: id, name: `Worker-${id}`, description: 'Remit', coordinator: false, projectDirectory: '.', port: 34570 + id.charCodeAt(0), worktree: '.worker', branch: `work/${id}` });
  await writeFile(f.configFile, JSON.stringify(config));
  const writers = ['2', '3', '4'].map(digit => writerId.slice(0, -1) + digit);
  const file = (writer, suffix = '') => path.join(f.logs, `writer-${writer}.jsonl${suffix}`);
  const lines = records => records.map(record => JSON.stringify(record)).join('\n') + '\n';
  const noise = Array.from({ length: 700 }, (_, i) => ({ ...event(new Date(Date.UTC(2026, 0, 1, 1, 0, i)).toISOString()), sessionId: 'a' }));
  // Coordinator's log: an old assignment for A, a newer one for B, then attempts that were never delivered.
  await writeFile(file(writers[0]), lines([
    receipt('coordinator', 'a', time(10), { subject: 'Old assignment' }),
    receipt('coordinator', 'b', time(30), { subject: 'Assignment for B', message: 'NEVER_RETURN', summary: 'NEVER_RETURN' }),
    { ...receipt('coordinator', 'b', time(50), { subject: 'NEVER_RETURN attempted' }), event: 'transport.send' },
    { ...receipt('coordinator', 'b', time(51), { subject: 'NEVER_RETURN failed' }), event: 'transport.failed' },
  ]));
  // A's rotated and current files: its report is newer than anything it received, and precedes 700 later activity records.
  await writeFile(file(writers[1], '.1'), lines([receipt('a', 'coordinator', time(20), { kind: 'report', reportStatus: 'blocked', subject: 'Earlier blocker' })]));
  await writeFile(file(writers[1]), lines([receipt('a', 'coordinator', time(40), { kind: 'report', reportStatus: 'ready_for_review', subject: 'Audit clean' })]));
  await writeFile(file(writers[2]), lines(noise));
  const snapshot = await readObservationSnapshot(f.root);
  assert.equal(snapshot.events.length, 500);
  assert.ok(snapshot.events.every(item => item.event === 'host.activity'), 'receipts fell outside the retained events');
  assert.deepEqual(row(snapshot.messages, 'a'), ['sent', 'coordinator', 'Ready for review: Audit clean']);
  assert.deepEqual(row(snapshot.messages, 'b'), ['received', 'coordinator', 'Assignment for B']);
  assert.equal(snapshot.messages.length, 2, 'coordinator has no row');
  assert.doesNotMatch(JSON.stringify(snapshot), /NEVER_RETURN/);
});
