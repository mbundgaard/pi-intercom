# Local observations and terminal monitor

Intercom's terminal monitor is a standalone Node/pi-tui process above the coordinator in Herdr. It reads local configuration and local observation logs; it is not an agent, scheduler, durable task journal, or proof of liveness. The basic monitor was included in npm release 0.4.1, replacing the browser dashboard. Connectivity checks/disconnected sorting described below are included in 0.5.1. See [README](../README.md) for installation and validation scope.

## Terminal-first monitoring

Coordinator startup checks its saved monitor ownership only when the roster contains a worker, and either preserves the existing pane or creates one above the coordinator. An empty roster skips monitor setup; configuring the first worker triggers setup, and retained disconnected workers count. Existing monitor panes are not automatically closed when the roster becomes empty. Worker sessions do not create monitors. The coordinator's Pi session name is preserved rather than overwritten with the internal Coordinator role; its Herdr tab is named `Main`. The pane is named `Intercom monitor`; its generic label alone is not proof of ownership. Machine-local `monitor-*.json` files record the coordinator/workspace/pane identities and partial-launch state. Uncertain operations are fenced rather than blindly repeated.

The monitor refreshes from disk and performs bounded loopback identity checks, then schedules the next pass approximately three seconds after completion. It never launches model turns or resends messages. Probes do not write config or observation logs; cancelling the monitor aborts in-flight probes. The panel is a plain list and is not interactive: there is no selection, details view or key hint. q/Ctrl+C quit the monitor only (the terminal is in raw mode, so Ctrl+C arrives as input). The Intercom version is shown in the lower-right corner.

- **Worker:** configured name. A roster entry does not prove a process exists.
- **Connection:** connected, disconnected or unknown, separate from activity. Disconnected workers sort last; names, responsibilities and session IDs remain registered.
- **Activity:** last observed working, thinking, idle, closed or unknown. Closed means extension runtime closure, not guaranteed process death. Idle is not a task-completion assertion.
- **Direction:** `sent` or `received`, from that worker's point of view, for the newest message, report or idle notice delivered to or from it; `—` when none is known. A message between two workers is `sent` on the sender's row and `received` on the recipient's. No peer, arrow, age or timestamp is shown.
- **Summary:** the sender's `subject` for that message, taking the remaining width. Reports are prefixed with their status (`Blocked:`, `Needs decision:`, `Ready for review:`); a cleared report shows `Report cleared`; the code-sent idle notice shows `Turn ended without a report`; a missing subject (older sender) shows `—`. It is never coordinator approval or inferred from observed activity.
- **Unknown/partial:** missing, conflicting, future-dated or unreadable evidence is not guessed. Bounded history and dropped observations can make the view incomplete.

Names and subjects are sanitized for terminal controls and clipped to available display columns. Columns are separated by three blank columns. As a pane narrows, Summary shrinks and is dropped first, then whole columns from the right; the name column shortens (to no less than its header) before a status column is dropped, and no cell overwrites another. More workers than rows produce a single `+N more` line; there is no scrolling. The UI supports short panes and `NO_COLOR`. Report summaries, responsibility, workspace fields, observation ages, check reasons and saved handoffs are not shown; `intercom_worker_status` returns them.

### Last message per worker

The sender's `transport.receipt` record is the only evidence used: it is written after the recipient's listener accepted the message, and it carries the sender (`sessionId`), the recipient (`peerSessionId`), the time, the kind, the optional `subject` and, for reports, `reportStatus`. Attempts (`transport.send`), failures and the recipient's own `transport.received` records are ignored, as are all kinds other than `message`, `report` and `idle`. For each configured worker the newest such receipt in which it is sender or recipient wins. The subject is not sent over the wire, so nothing is added to the recipient's conversation and older recipients are unaffected.

`readObservationSnapshot` derives this from every record it reads, before cutting `events` to the newest 500, and returns it as `messages`. Logs are still read as bounded tails (see below), so a receipt can scroll out of its writer's tail while that session stays busy: at roughly 260 bytes per record, 128 KiB holds about 500 records of one writer. The monitor process therefore remembers the newest message it has seen for each configured worker and replaces it only with a newer one. A monitor started after the receipt left the tail shows `—` for that worker until its next message. This is a display aid, not a delivery journal.

## Retired browser dashboard

Version 0.4.1 no longer starts a dashboard HTTP server, ships browser assets, or returns `dashboardUrl` from `intercom_list`. Only Intercom's loopback agent HTTP listeners remain; 0.5.1 adds a side-effect-free health route to those existing listeners.

Old coordinator-only `dashboardPort` fields are accepted for compatibility and removed through a guarded coordinator config update at startup. Listing never advertises the retired port, even if migration failed; a migration warning does not disable messaging. Reload an older running coordinator to close its existing dashboard listener and load the new implementation.

## Privacy and event contract

Logs live under `<coordinator-root>/.pi-intercom/logs/`. They are metadata-only with **one exception: the `subject`** of a delivered message or report. A subject is one line of public, non-secret text written by the sending agent for the monitor: at most 60 characters (`SUBJECT_MAX` in `src/subject.ts`), nonblank, without control or bidirectional-override characters. It is accepted only on `transport.receipt` records, on write and again when reading logs from disk; anything else is dropped. Message bodies, report summaries, tool arguments/results, reasoning/text deltas, credentials, raw errors/stacks and responsibility text are never copied into these logs. Do not put secrets in subjects or configuration. Names, session IDs, timings, endpoints and communication patterns can still be sensitive. Do not commit or publish logs.

Shared `config.json` remains the source-controlled agent configuration; logging and monitor pane ownership do not move agent IDs/ports into a separate runtime registry.

Version 1 fields:

| Field | Meaning |
|---|---|
| `version` | `1` |
| `timestamp` | UTC ISO observation time, not a global ordering guarantee |
| `sessionId` | Pi session identity |
| `writerId` | Ephemeral log-writer UUID, not agent identity |
| `event` | Allowlisted event type |
| `peerSessionId`, `peerName` | Optional peer metadata |
| `correlationId` | One transport attempt, not a task/completion token |
| `kind`, `operation`, `role`, `outcome` | Allowlisted metadata values |
| `busy`, `port` | Observed boolean / port |
| `phase`, `detail` | Fixed public activity enums |
| `subject` | `transport.receipt` only: the sender's public one-line subject (at most 60 characters). The only user-written text in these logs |
| `reportStatus` | `transport.receipt` of a report only: `blocked`, `needs_decision`, `ready_for_review` or `clear` |
| `errorCode` | Fixed safe error label |

Event types: `runtime.starting`, `runtime.ready`, `runtime.closed`, `runtime.failed`, `config.changed`, `config.reloaded`, `transport.send`, `transport.receipt`, `transport.failed`, `transport.received`, `transport.rejected`, `registration.received`, `status.received`, `launch.result`, `host.submission`, `host.activity`, `host.ui_prompt`.

Activity phases are `working`, `thinking`, `responding`, `tool`, `idle`. Details are `processing`, `thinking`, `responding`, `reading_files`, `editing_files`, `running_command`, `using_tool`, `multiple_tools`, `settled`. Only event discriminants and built-in tool categories are inspected. Repeated streaming phases are deduplicated, and concurrent tools take precedence over streaming hints. Thinking events are provider-dependent; missing events do not establish absence of reasoning.

## Connectivity and retained sessions

`GET /intercom/health` projects only version and Pi session ID after the originating runtime's lifecycle guard. It does not call the model/message acceptance path or expose prompts, arguments, results or host internals. Identity matching is correlation on trusted loopback, not authentication or a process-lock guarantee.

`connections.ts` sends HTTP only to configured `127.0.0.1` ports, without redirects/proxies/retries. Limits: 4 KiB response headers, 1 KiB body, 750 ms total per-request deadline by default (including slow bodies), 4 s batch budget, 16 concurrent checks, first 256 inputs/outputs. Skipped/cancelled work is unknown, not disconnected. Missing health support, malformed data and unsupported versions remain unknown; refusal/deadline failure or mismatched session ID means disconnected/unmatched endpoint, never proven process termination.

Checks expire to unknown after 30 seconds. Monitor batches rotate to avoid starvation; skipped checks may retain previous unexpired evidence. Saved-port changes/removal invalidate cached checks. Shared classification/sorting preserves config order within connected-or-unknown and disconnected groups.

Closing a worker does not remove config. Explicit resume uses the saved session ID, name and responsibility and requires user-confirmed closure (`confirmClosed:true`). A live matching health endpoint rejects duplicate resume. In-flight/uncertain submissions are fenced within this coordinator runtime until a later configured status announcement; preflight announcements do not qualify, and uncertain launch errors preserve the fence. Config/identity/lifecycle are rechecked before launch. These safeguards do not guarantee cross-process uniqueness, survive coordinator restart or certify OS process death. Connectivity monitoring never automatically closes, retries, restarts or assigns work. An explicit close request (0.6.1) may separately initiate the handoff workflow described below.

## Public handoff and background pane-close jobs (0.6.1)

`Agent.handoff` saves only `{version, jobId, summary, updatedAt}`; the summary is explicitly public worker-authored context, at most 4000 characters. `Agent.closeJob` stores bounded workflow ID/state/timestamps and a fixed reason. Both remain alongside registration after a close. No PID, private session path, terminal ID or readiness nonce is saved in these public config fields. Config validation rejects extra metadata fields; snapshot/status views explicitly project supported fields. Old saved handoffs may precede a newer failed close job; they are not merged or treated as current acceptance.

Explicit `close_worker` returns acceptance while the coordinator extension continues in the background. It requests a correlated handoff, awaits atomic config-save acknowledgment, then requires a successful exact report tool-result ID in the current branch plus final `agent_settled`. The adapter reads only tool-result metadata (role, toolCallId, isError), never arguments, results or reasoning content. New input/agent starts invalidate readiness. No model polling on the coordinator is required.

Closing intent is durable before mutation. After final Linux Herdr pane/session/PID/start-identity checks, a nonce-bound worker commit is checked immediately before one pane-close command. No summary alone, timeout, save failure or busy/stale worker permits a close. Job deadlines are checked again at config publication and before pane mutation. Failed/uncertain outcomes preserve registration/handoff. Interrupted jobs are not replayed after reload; closing intent recovers as uncertain.

JSON status exposes public handoff age and close workflow separately from connectivity/activity/reports; the monitor panel does not show them. `closed` means this workflow verified pane absence and original worker-process exit; it does not certify all descendants terminated. The workflow is available in npm 0.6.1 for Linux Herdr only. See README for retained race/flush limits and operator recovery requirements.

## Read-only JSON status

`intercom_worker_status` reads this same bounded snapshot, using the same `workerObservation` projection as the monitor. It returns configured workers only, optionally selected by name, with last-observed status/activity, timestamp, age, stale/unknown/conflicting evidence, and independent public reports. Missing or future evidence does not imply health. Clear tombstones appear as null reports. Default reads remain local-only with unknown/not_checked connections. `probe:true` checks only the selected page and returns separate connection data; disconnected entries sort last within that page. Page boundaries remain in saved config order, not global connection order.

Pages default to 10 entries (limit 1–20), capped at 40 KiB before the final pagination field, below Pi's tool truncation limits. Follow `nextOffset`; each page is a new local snapshot, not a transaction spanning changing rosters. Snapshot truncation/errors are retained. No model calls, status requests, worker messages, Telegram dependencies or hidden reasoning are involved. Any presentation layer can consume the JSON.

## Explicit public reports

`intercom_report_work` sends a dedicated `report` envelope from a configured, responsibility-loaded worker to the coordinator. Sender identity comes from the envelope/config, not a payload-supplied session ID. The coordinator rechecks permission before saving; writes are serialized with a bounded 64-report in-flight/queued limit and lifecycle guards. One atomic per-worker report file lives under `.pi-intercom/reports/`, named by a SHA-256 hash of the Pi session ID. Files use owner-only permissions where the platform supports them. A clear report is an empty tombstone.

These files are **not metadata-only**: they intentionally contain worker-authored public summaries of at most 2000 characters. Notifications can also place summaries into Pi conversation history. No report summary is copied into observation events; only the report's separate short `subject` and its status are recorded with the delivery receipt. Do not put secrets or private reasoning into reports. This is current report state, not an assignment history or durable delivery journal; there is no automatic report retry, acceptance, approval or task completion.

Readers consider only configured workers, at most 256 IDs and 8 KiB per file. Unsafe, invalid, oversized or unreadable files are skipped. Such absence is not proof no blocker exists. Reports can remain after process closure; JSON status gives the report age independently. Retired workers' files are not automatically pruned. Atomic replacement and path checks do not guarantee crash durability or defend against hostile concurrent filesystem manipulation.

## What observations do not establish

- HTTP acceptance is not guaranteed Pi input acceptance, injection, or task completion.
- `host.submission` records a synchronous host call. Pi 0.84.4's void `sendUserMessage` can report manual-compaction rejection asynchronously after receipt; logging does not repair or reliably observe that rejection.
- `agent_settled` supplies the idle boundary, not `agent_end`. Activity observations are not availability guarantees or assignment states.
- `status.received` describes the reporting peer, not the event writer's own activity. It is not used as the writer's status.
- Launch submission does not establish readiness. A correlation ID is not deduplication or a reply promise.
- Graceful stop remains disabled. The explicit handoff-and-pane-close workflow is separate from monitoring; monitoring adds no cancellation, recovery, retries, commit or rollback.

## Storage bounds and failure behavior

Writers append JSONL to `writer-<UUID>.jsonl`, rotating through `.jsonl.1` and `.jsonl.2`.

| Bound | Policy |
|---|---|
| File size | 1 MiB each, up to three data files per writer |
| Record size | At most 4 KiB |
| Queue | At most 256 queued entries plus one in-flight entry; excess dropped |
| Closed-group retention | Seven days; earlier pruning can target 32 MiB aggregate |
| Cleanup scan | At most 4096 entries per maintenance pass |
| Maintenance | Coordinator startup and every 60 seconds |

A graceful close renames the active file to `.jsonl.closed`, marking the group eligible for pruning. Only closed groups are pruned; active/crash-orphan groups remain untouched. Thus 32 MiB is a best-effort target, not a hard disk cap. Filesystem failures can leave files behind.

Logging never determines communication success. Size/sanitization/queue limits can drop observations; append/rotation failure disables a writer and drops its queue without retrying. Ordinary communication does not await logging I/O. Teardown invalidates the runtime and closes messaging before waiting at most 250 ms for logging shutdown. This is not a guaranteed flush; in-flight filesystem work cannot be cancelled.

The writer rejects pre-existing symlinks at `.pi-intercom` and `logs`; this is best effort, not protection against hostile concurrent filesystem manipulation. Logs are not fsynced as a durable delivery journal.

## Bounded local snapshot reader

`src/snapshot.ts` exposes `readObservationSnapshot` without starting a server:

```text
{ version: 1, generatedAt, staleAfterMs: 60000,
  config: { multiplexer, agents: [selected validated fields] } | null,
  events: [sanitized events, oldest first], reports: [public worker reports],
  messages: [{ sessionId, direction, peerSessionId, kind, timestamp, subject } per worker with a delivered message],
  truncated, errors }
```

Limits: config at most 1 MiB / 256 agents; scan at most 512 log entries; select up to 32 newest matching files among those scanned; tail at most 128 KiB per file / 2 MiB total; retain at most 500 latest events. Bounded directory scans do not necessarily find globally newest files. Reads can overlap rotation and are not a transactional global snapshot.

Malformed/partial/unsupported records are ignored. Safe errors include `config_unavailable`, `logs_unavailable`, and `log_read_failed`; raw paths/errors are not displayed. Linked/redirected config/log path components are rejected. This is not a security boundary against hostile local processes; the project and local processes remain trusted.

## Validation scope

Tests cover bounded filesystem reading, sanitization, metadata migration, lifecycle fences, subject validation and recording, last-message derivation, rendering at several widths, quitting and refresh behavior. They do not by themselves establish live Pi queue acceptance, resumed-agent startup, process cancellation, or every terminal client's visual behavior. Live monitor tests are reported separately; no status display proves unobserved work complete.
