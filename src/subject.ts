import type { Observation } from './observability.js';

/** Longest subject accepted on a message or report. Tune here only. */
export const SUBJECT_MAX = 60;
export const IDLE_SUBJECT = 'Turn ended without a report';
export const NO_SUBJECT = '—';
const unsafe = /[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/;
const reportLabels: Record<string, string> = {
  blocked: 'Blocked', needs_decision: 'Needs decision', ready_for_review: 'Ready for review',
};

/** One nonblank line of public text; the only user-written text allowed in observation logs. */
export function validSubject(value: unknown): value is string {
  return typeof value === 'string' && value.length <= SUBJECT_MAX && value.trim().length > 0 && !unsafe.test(value);
}

export interface WorkerMessage {
  /** The worker this entry describes; direction is from its point of view. */
  sessionId: string;
  direction: 'sent' | 'received';
  peerSessionId: string;
  kind: 'message' | 'report' | 'idle';
  timestamp: string;
  /** Display text: the sender's subject, with fixed wording for reports and idle notices. */
  subject: string;
}

function shownSubject(event: Observation): string {
  if (event.kind === 'idle') return IDLE_SUBJECT;
  const subject = event.subject ?? NO_SUBJECT;
  if (event.kind !== 'report') return subject;
  if (event.reportStatus === 'clear') return 'Report cleared';
  const label = event.reportStatus && reportLabels[event.reportStatus];
  return label ? `${label}: ${subject}` : subject;
}

/**
 * Newest delivered message, report or idle notice per listed session. Only the
 * sender's receipt record counts: attempts, failures and control kinds do not.
 */
export function lastMessages(events: readonly Observation[], sessionIds: readonly string[]): WorkerMessage[] {
  const wanted = new Set(sessionIds), latest = new Map<string, WorkerMessage>();
  for (const event of events) {
    const { kind, peerSessionId, timestamp } = event;
    if (event.event !== 'transport.receipt' || !peerSessionId || (kind !== 'message' && kind !== 'report' && kind !== 'idle')) continue;
    const subject = shownSubject(event);
    const sides = [
      { sessionId: event.sessionId, direction: 'sent', peerSessionId },
      { sessionId: peerSessionId, direction: 'received', peerSessionId: event.sessionId },
    ] as const;
    for (const side of sides) {
      const previous = latest.get(side.sessionId);
      if (wanted.has(side.sessionId) && (!previous || timestamp >= previous.timestamp)) latest.set(side.sessionId, { ...side, kind, timestamp, subject });
    }
  }
  return [...latest.values()];
}
