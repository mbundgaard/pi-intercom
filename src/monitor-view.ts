import { stripVTControlCharacters } from 'node:util';
import { truncateToWidth, visibleWidth } from 'pi-intercom-tui';
import type { ObservationSnapshot } from './snapshot.js';
import { workerObservation } from './worker-status.js';
import { currentConnection, sortWorkersByConnection } from './connections.js';
import { NO_SUBJECT } from './subject.js';
import { INTERCOM_VERSION } from './version.js';

const safe = (value: string) => stripVTControlCharacters(value).replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, ' ');
const clip = (value: string, width: number) => stripVTControlCharacters(truncateToWidth(safe(value), Math.max(0, width), '…'));
const cell = (value: string, width: number) => {
  const text = clip(value, width);
  return text + ' '.repeat(Math.max(0, width - visibleWidth(text)));
};
const INDENT = 2, GAP = 3;
// Widest values: "disconnected", "thinking", "Direction". Summary takes the rest,
// and is left out when too little remains to say anything.
const WORKER = 6, CONNECTION = 12, ACTIVITY = 8, DIRECTION = 9, SUMMARY = 10;
const STATUS = INDENT + GAP + CONNECTION + GAP + ACTIVITY + GAP + DIRECTION;

/** Presentation only. All user-controlled text is sanitized before trusted ANSI styling. */
export function renderMonitor(snapshot: ObservationSnapshot | undefined, width: number, height: number, now = Date.now(), color = false): string[] {
  width = Math.max(0, Math.min(1000, Math.floor(width)));
  height = Math.max(0, Math.min(1000, Math.floor(height)));
  if (!width || !height) return [];
  const paint = (code: string, text: string) => color && code && text ? `\x1b[${code}m${text}\x1b[0m` : text;
  const dim = (text: string) => paint('90', text);
  const line = (text: string) => clip(text, width);
  const lines: string[] = [];
  if (!snapshot?.config) {
    lines.push(paint('33', line('  Status unavailable — waiting for local observations')));
  } else {
    const workers = sortWorkersByConnection(snapshot.config.agents.filter(agent => !agent.coordinator), snapshot.connections, now);
    const longestName = Math.max(0, ...workers.map(worker => visibleWidth(safe(worker.name))));
    // The name gives way before any status column does, down to its header's width.
    const widths = [Math.max(WORKER, Math.min(width >= 100 ? 22 : 14, longestName, width - STATUS)), CONNECTION, ACTIVITY, DIRECTION];
    // Columns are laid out left to right, each in the room still left on the line.
    // A narrowing pane loses Summary first, then whole columns from the right; a
    // cell never runs into or overwrites its neighbour.
    const row = (values: string[], codes: string[]) => {
      let room = Math.max(0, width - INDENT), text = ' '.repeat(Math.min(INDENT, width));
      for (const [index, value] of values.entries()) {
        const fixed = widths[index];
        if (index && room < (fixed ?? SUMMARY)) break;
        const size = Math.min(room, fixed ?? room);
        text += paint(codes[index], fixed === undefined ? clip(value, size) : cell(value, size));
        room -= size;
        const gap = Math.min(room, GAP);
        text += ' '.repeat(gap);
        room -= gap;
      }
      return text;
    };
    lines.push(row(['Worker', 'Connection', 'Activity', 'Direction', 'Summary'], ['1', '1', '1', '1', '1']));
    lines.push(dim(line(' '.repeat(INDENT) + '─'.repeat(Math.max(0, width - INDENT)))));
    const available = Math.max(0, height - 1 - lines.length);
    const count = workers.length > available ? Math.max(0, available - 1) : workers.length;
    for (const worker of workers.slice(0, count)) {
      // Connection, activity and the last message are independent observations.
      const connection = currentConnection(worker.sessionId, snapshot.connections, now).state;
      const tone = connection === 'disconnected' ? '33' : connection === 'connected' ? '32' : '90';
      const message = snapshot.messages?.find(item => item.sessionId === worker.sessionId);
      lines.push(row(
        [worker.name, connection, workerObservation(snapshot, worker.sessionId, now).observedStatus, message?.direction ?? NO_SUBJECT, message?.subject ?? NO_SUBJECT],
        ['', tone, '90', '90', message ? '' : '90'],
      ));
    }
    if (workers.length > count && available) lines.push(dim(line(`${' '.repeat(INDENT)}+${workers.length - count} more`)));
    if (!workers.length && available) lines.push(dim(line('  No workers configured yet')));
  }
  // Nothing but the version on the last line, flush with the right edge.
  const version = `v${safe(INTERCOM_VERSION)}`, full = `Intercom ${version}`;
  const label = line(visibleWidth(full) + INDENT <= width ? full : version);
  lines.splice(Math.max(0, height - 1));
  while (lines.length < height - 1) lines.push('');
  lines.push(dim(' '.repeat(Math.max(0, width - visibleWidth(label))) + label));
  return lines.slice(0, height);
}
