import test from 'node:test';
import assert from 'node:assert/strict';
import { stripVTControlCharacters } from 'node:util';
import { visibleWidth } from 'pi-intercom-tui';
import { renderMonitor } from '../dist/monitor-view.js';
import { INTERCOM_VERSION } from '../dist/version.js';
const now = Date.parse('2026-09-26T12:00:00.000Z');
const at = elapsed => new Date(now - elapsed).toISOString();
const message = (sessionId, direction, subject, kind = 'message') => ({ sessionId, direction, peerSessionId: 'c', kind, timestamp: at(5000), subject });
const snapshot = () => ({ config: { agents: [
  { sessionId: 'c', name: 'Coordinator', coordinator: true },
  { sessionId: 'a', name: 'Builder', coordinator: false },
  { sessionId: 'b', name: 'Reviewer', coordinator: false },
] }, events: [
  { sessionId: 'a', event: 'host.activity', busy: true, timestamp: at(3000) },
  { sessionId: 'b', event: 'host.activity', busy: false, timestamp: at(120000) },
], messages: [
  message('a', 'received', 'Implement shared-folder mode'),
  message('b', 'sent', 'Ready for review: Audit clean, 368 tests pass', 'report'),
], staleAfterMs: 60000, errors: [], truncated: false });
const body = lines => lines.slice(2, -1).filter(Boolean);
/** Start column of each header, to prove every row keeps its cells inside its own column. */
const starts = header => ['Worker', 'Connection', 'Activity', 'Direction', 'Summary'].map(name => header.indexOf(name));

test('table has exactly the five agreed columns, in order, and one row per worker', () => {
  const lines = renderMonitor(snapshot(), 100, 12, now);
  assert.equal(lines.length, 12);
  assert.deepEqual(lines[0].trim().split(/\s+/), ['Worker', 'Connection', 'Activity', 'Direction', 'Summary']);
  assert.match(lines[1], /^ {2}─+$/);
  assert.match(lines[2], /^ {2}Builder\s+unknown\s+working\s+received\s+Implement shared-folder mode$/);
  assert.match(lines[3], /^ {2}Reviewer\s+unknown\s+idle\s+sent\s+Ready for review: Audit clean, 368 tests pass$/);
  assert.deepEqual(body(lines).length, 2);
  assert.doesNotMatch(lines.join('\n'), /Coordinator|Report\b|Seen|Last activity|ago|\(old\)|→|←/);
});

test('a worker with no delivered message shows a dash in Direction and Summary', () => {
  const s = snapshot(); s.messages = [s.messages[0]];
  assert.match(renderMonitor(s, 100, 12, now)[3], /^ {2}Reviewer\s+unknown\s+idle\s+—\s+—\s*$/);
  delete s.messages;
  assert.match(renderMonitor(s, 100, 12, now)[2], /^ {2}Builder\s+unknown\s+working\s+—\s+—\s*$/);
});

test('activity shows idle, thinking, working, closed and unknown as before', () => {
  const s = snapshot();
  s.events[0].phase = 'thinking';
  assert.match(renderMonitor(s, 100, 12, now)[2], /Builder\s+unknown\s+thinking\s/);
  s.events.push({ sessionId: 'a', event: 'runtime.closed', timestamp: at(1000) });
  assert.match(renderMonitor(s, 100, 12, now)[2], /Builder\s+unknown\s+closed\s/);
  s.events = [{ sessionId: 'a', event: 'host.activity', busy: true, timestamp: at(3000) }, { sessionId: 'a', event: 'host.activity', busy: false, timestamp: at(3000) }];
  assert.match(renderMonitor(s, 100, 12, now)[2], /Builder\s+unknown\s+unknown\s/);
});

test('nothing on screen offers selection, details, key hints or caveats; the version sits lower-right', () => {
  const s = { ...snapshot(), truncated: true, errors: ['log_read_failed'], reports: [{ version: 1, sessionId: 'a', status: 'blocked', summary: 'STORED SUMMARY', updatedAt: at(1000) }] };
  s.config.agents[1].description = 'RESPONSIBILITY'; s.config.agents[1].worktree = 'WORKTREE'; s.config.agents[1].branch = 'BRANCH';
  for (const width of [20, 46, 80, 100, 140, 200]) for (const height of [1, 4, 12, 40]) {
    const lines = renderMonitor(s, width, height, now), text = lines.join('\n');
    assert.equal(lines.length, height);
    assert.doesNotMatch(text, /›|quit|\bq\b|Esc|Enter|↑|↓|select|details|browse|Partial|pending review|self-reported/i);
    assert.doesNotMatch(text, /STORED SUMMARY|RESPONSIBILITY|WORKTREE|BRANCH|Checked:|Responsibility:/);
    assert.equal(lines.at(-1), `Intercom v${INTERCOM_VERSION}`.padStart(width));
  }
  for (const width of [8, 12, 17]) assert.equal(renderMonitor(s, width, 5, now).at(-1), `v${INTERCOM_VERSION}`.padStart(width));
});

test('columns are clearly separated and every cell stays inside its own column at 80, 100, 140 and 200', () => {
  const s = snapshot();
  s.config.agents.push({ sessionId: 'd', name: 'A-worker-with-a-very-long-configured-name', coordinator: false });
  s.connections = [{ sessionId: 'd', state: 'disconnected', reason: 'refused', checkedAt: at(1000) }];
  s.events.push({ sessionId: 'd', event: 'host.activity', busy: true, phase: 'thinking', timestamp: at(1000) });
  s.messages.push(message('d', 'received', 'S'.repeat(60)));
  for (const width of [80, 100, 140, 200]) {
    const lines = renderMonitor(s, width, 12, now), columns = starts(lines[0]);
    assert.ok(columns.every((column, index) => column > (columns[index - 1] ?? -1)), `all five headers at ${width}`);
    for (const row of body(lines)) {
      assert.ok(visibleWidth(row) <= width);
      // Three blank columns precede every column start, on the widest values too.
      for (const column of columns.slice(1)) assert.match(row.slice(column - 3, column + 1), /^ {3}\S$/);
    }
    const worst = lines[4];
    assert.match(worst.slice(columns[1]), /^disconnected {3}thinking {3}received {4}S+/);
    assert.equal(visibleWidth(worst), Math.min(width, columns[4] + 60));
    assert.equal(worst.endsWith('…'), width < columns[4] + 60, 'Summary is truncated only when it cannot fit');
  }
});

test('narrow panes drop Summary first, then whole columns from the right, never overlapping', () => {
  const s = snapshot();
  s.connections = [{ sessionId: 'a', state: 'disconnected', reason: 'refused', checkedAt: at(1000) }];
  s.events[0].phase = 'thinking';
  const headers = width => renderMonitor(s, width, 8, now)[0].trim().split(/\s+/);
  // Summary needs ten columns to be worth showing; below that it goes first.
  assert.deepEqual(headers(61), ['Worker', 'Connection', 'Activity', 'Direction', 'Summary']);
  assert.match(renderMonitor(s, 61, 8, now)[2], /sent {8}Ready for…$/);
  for (const width of [60, 48, 46]) assert.deepEqual(headers(width), ['Worker', 'Connection', 'Activity', 'Direction']);
  for (const width of [45, 40, 34]) assert.deepEqual(headers(width), ['Worker', 'Connection', 'Activity']);
  for (const width of [33, 30, 23]) assert.deepEqual(headers(width), ['Worker', 'Connection']);
  for (const width of [22, 12, 8]) assert.deepEqual(headers(width), ['Worker']);
  // The name shrinks before a status column is lost, and status words are never cut.
  assert.equal(renderMonitor(s, 48, 8, now)[3], '  Builder    disconnected   thinking   received ');
  assert.equal(renderMonitor(s, 46, 8, now)[3], '  Build…   disconnected   thinking   received ');
  assert.equal(renderMonitor(s, 46, 8, now)[2], '  Revie…   unknown        idle       sent     ');
  for (let width = 1; width <= 120; width++) {
    for (const row of renderMonitor(s, width, 8, now).slice(0, -1)) {
      assert.ok(visibleWidth(row) <= width);
      assert.doesNotMatch(row, /disconnecte?…|thinkin?…|receive?…|\S {0,2}(?:disconnected|thinking|received)/, `width ${width}: ${row}`);
    }
  }
});

test('more workers than rows show a single +N more line and no scrolling', () => {
  const s = snapshot();
  s.config.agents = Array.from({ length: 12 }, (_, i) => ({ sessionId: `w${i}`, name: `Worker-${i}`, coordinator: false }));
  const tall = renderMonitor(s, 100, 15, now);
  assert.match(tall.join('\n'), /Worker-11/); assert.doesNotMatch(tall.join('\n'), /more/);
  const short = renderMonitor(s, 100, 8, now);
  assert.deepEqual(body(short).map(row => row.trim().split(/\s+/)[0]), ['Worker-0', 'Worker-1', 'Worker-2', 'Worker-3', '+8']);
  assert.equal(short[6], '  +8 more');
  assert.equal(short.filter(row => /more/.test(row)).length, 1);
  assert.deepEqual(body(renderMonitor(s, 100, 4, now)), ['  +12 more']);
  assert.deepEqual(body(renderMonitor(s, 100, 3, now)), []);
});

test('status unavailable and empty roster lines are kept', () => {
  assert.match(renderMonitor(undefined, 100, 6, now)[0], /Status unavailable — waiting for local observations/);
  assert.match(renderMonitor({ ...snapshot(), config: null }, 100, 6, now)[0], /Status unavailable/);
  const s = snapshot(); s.config.agents = [s.config.agents[0]];
  const lines = renderMonitor(s, 100, 6, now);
  assert.match(lines[0], /Worker\s+Connection\s+Activity\s+Direction\s+Summary/);
  assert.equal(lines[2], '  No workers configured yet');
  assert.deepEqual(renderMonitor(undefined, 0, 1, now), []);
  assert.deepEqual(renderMonitor(undefined, 40, 0, now), []);
});

test('disconnected workers sort last, connection colours are unchanged and stale checks become unknown', () => {
  const s = snapshot();
  s.connections = [
    { sessionId: 'a', state: 'disconnected', reason: 'refused', checkedAt: at(2000) },
    { sessionId: 'b', state: 'connected', reason: 'verified', checkedAt: at(1000) },
  ];
  const lines = renderMonitor(s, 140, 12, now);
  assert.match(lines[2], /Reviewer\s+connected\s+idle\s+sent/);
  assert.match(lines[3], /Builder\s+disconnected\s+working\s+received/);
  const styled = renderMonitor(s, 140, 12, now, true);
  assert.match(styled[2], /\x1b\[32mconnected\s*\x1b\[0m/);
  assert.match(styled[3], /\x1b\[33mdisconnected\s*\x1b\[0m/);
  assert.deepEqual(styled.map(stripVTControlCharacters), lines);
  const stale = renderMonitor(s, 140, 12, now + 31000);
  assert.match(stale[2], /Builder\s+unknown/);
  assert.doesNotMatch(stale.join('\n'), /disconnected|connected/);
  assert.match(renderMonitor(s, 140, 12, now + 31000, true)[2], /\x1b\[90munknown\s*\x1b\[0m/);
});

test('names and subjects are sanitized; styled output only adds trusted SGR at any size', () => {
  const s = snapshot();
  s.config.agents[1].name = '\x1b]52;c;c2VjcmV0\x07\u202e\x85界👩‍💻é';
  s.messages[0].subject = '\x1b]52;c;U0VDUkVU\x07\u202e\x85\n界👩‍💻é ' + 'subject '.repeat(40);
  for (const color of [false, true]) for (const width of [0, 1, 2, 3, 20, 46, 60, 80, 100, 200]) for (const height of [0, 1, 3, 8, 30]) {
    const lines = renderMonitor(s, width, height, now, color);
    assert.equal(lines.length, width ? height : 0);
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= width);
      assert.doesNotMatch(line.replace(/\x1b\[[0-9;]*m/g, ''), /[\x00-\x1f\x7f-\x9f\u202e]/);
      assert.doesNotMatch(stripVTControlCharacters(line), /c2VjcmV0|U0VDUkVU/);
    }
  }
  assert.match(renderMonitor(s, 100, 8, now)[2], /received {4}.*界👩‍💻é subject subject/);
});
