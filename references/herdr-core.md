# Herdr core/app compatibility and validation

## Target topology and tested contracts

- Core: current `hc` / `herdr-core`, running on Linux or Windows. Product release numbers are not pinned or range-gated. The baseline schema examined was 0.1.18; compatibility is checked through protocol negotiation, required methods and actual response shapes.
- UI: Windows `herdr-app`, local or connected to a remote core.
- Examined app source: public tag **v0.1.13**, commit `93b097f6e29fcb2d90a30dea2f03ce4e5dee7981`.
- `HC_TERMINAL_ID` identifies a core terminal, not an app pane or tab. `herdr.space` and `herdr.tab` labels are placement IDs, not names.

## Shared document adapter

The app's `src/mirror_sync.rs` reads/writes its machine-owned `herdr-app` document through core `doc.get`/`doc.set`, using an expected version. `src/mirror.rs` separates shared spaces/tabs/layout from screen-private focus. `src/window.rs` applies document updates and qualifies remote IDs.

Intercom uses this route to change the **actual tab name**, not merely a session title or label. Naming changes only the tab uniquely mapped to the session's own terminal: a worker's tab takes the worker's name, the coordinator's tab is named `Main`. The coordinator's Pi session name is preserved; a failed coordinator tab rename is reported once and never blocks startup. Launch preflight, terminal creation and dedicated-tab attachment share one bounded verified connection. Disconnects, timeouts and uncertain mutations are not replayed.

One rejection is different. When two writers change the layout at the same moment, the core refuses the later `doc.set` because its expected version is no longer current: JSON-RPC error code `-32000` with `data.kind` `conflict` (the schema states that `data.kind` is stable and lists `conflict` for `doc.set` only). That answer proves nothing was written. Intercom then reads the document again, recomputes its change from that read and writes again, at most four attempts in total, on the same connection. This applies to every layout write: tab renaming, worker tab attachment, monitor pane open and close, and worker pane removal. A previously computed document is never sent twice. Any other rejection, including the same code with another kind, keeps the no-replay rule.

This is a **source-backed private-format adapter**, not an upstream promise of a stable versioned UI API. Core documents are opaque JSON; core's version does not establish the connected app's version. Intercom accepts compatible later product releases and prerelease labels without a release allowlist. Protocol generation/framing, permanent identity and supported document operations are still validated because they determine whether an operation can be performed correctly. Rows/columns and terminal/mod blocks are supported; the naming helper also accepts mod-only floats. Monitor layout intentionally requires a narrower float-free subset. Stacks, terminal floats, dynamic content and ambiguous identities fail closed.

Unix uses an explicit `HC_SOCKET`, or the documented default endpoint only if no core config file could override it. This connects without spawning a core. An existing config requires explicit `HC_SOCKET`; its contents are not scraped for credentials. Windows can use an explicit endpoint, otherwise existing-core status is checked before `hc connect`; that preflight is not atomic protection against the core disappearing before connect.

## Monitor and worker closure

Monitor ownership is persisted separately from project configuration, with core/session/caller identities, a token, original argv and terminal creation timestamp. Open supports a top-quarter panel or separate tab without changing private focus state. Old legacy records cannot grant new-core ownership. Completed records matching the session are archived under the existing lock after new-core preflight succeeds, rather than blocking every startup. No old terminal is stopped or adopted. Submitted core records are similarly retired only after a successful complete inventory proves the terminal missing or finished and its layout reference is gone. Failed queries and uncertain launch/close intents never count as absence evidence.

Monitor open saves its intent (`run_pending`) before it asks the core to create the terminal, then reads the layout a second time and compares it with the first read. Everything up to that request only reads the core and writes Intercom's own record, so two cases are handled without a fence:

- The layout changed between the two reads (a worker tab was renamed, the app saved its layout): the open starts again from a fresh read, at most four attempts in total. Each new attempt replaces the record of the one before.
- Any failure before the terminal request is sent (the fourth attempt also saw a change, the caller moved, the core changed or stopped answering, the request was superseded by a reload): the saved intent is removed, because nothing was created. The next open starts clean.

From the moment the terminal request is sent, the record is a fence as before: a lost answer, a failed attachment or an unconfirmed layout write keeps `run_pending` or `attach_pending`, and later opens refuse until someone has inspected it. A process that dies between saving the intent and sending the request also leaves the record and the lock; that cannot be told apart from a lost answer and is not cleaned up automatically.

Monitor close:
1. Validate the owned terminal, pane, caller and complete descendant inventory.
2. Refuse any observed live descendant, including one behind a finished intermediate parent.
3. Persist `close_pending`, then repeat steps 1 and 2 on a fresh read and require the same complete inventory as in the read before. If a terminal started or ended anywhere in the core in between, the fresh read becomes the one to repeat, at most four times.
4. Submit one terminal stop and verify finished state.
5. CAS-remove only the owned pane, preserving siblings and the coordinator layout.
6. Verify absence and persist `closed`. Only confirmed closure permits a new open.

Until the stop in step 4 is submitted, nothing has been stopped or removed. A failure before that point (a live descendant appeared, the caller, monitor or pane no longer matches, the inventory changed at every check, the core stopped answering, the request was superseded) puts the record back to `submitted` exactly as it was, so a later close or open works. The refusals themselves are unchanged. From the stop request on, the record is a fence as before: a lost answer, an unconfirmed stop or a failed pane removal keeps `close_pending`.

This is best-effort, not an atomic compare-and-stop primitive. Core completion may terminate `die_with_parent` children; clients must not concurrently register children against an owned monitor/closing worker. No all-descendants or atomic quiescence guarantee is made. Any uncertainty retains the fence; no automatic retry, cleanup or replacement is permitted.

Linux worker closure additionally checks canonical session headers and process start ticks, and retains the existing successful handoff-result persistence, final settlement and same-epoch commit protocol. Windows worker closure remains disabled because equivalent process-identity proof is not implemented. No graceful cancellation support was enabled.

Immediately before the stop, worker closure reads one inventory with `terminal.list` and `all: true` and requires all of the following. Each failure refuses the close before the handoff commit, so nothing is stopped.

- **The inventory is complete.** `hidden_finished` must be 0. The field counts the finished terminals a listing left out: with `all` it is 0 however many finished terminals the history holds, and without `all` it is the number hidden. Zero therefore proves the core honoured `all`; it does not require an empty history.
- **No other machine is added to this core**, connected or not. Core 0.1.18 includes `machines` in the listing only when at least one machine has been added, although its schema lists the key as required. An absent key is not taken as the answer: Intercom then asks `machine.list` and requires an empty list. A key that is present must be an empty array. A core that does not offer `machine.list` is refused.
- **Target and coordinator are live, local terminals** with the recorded creation time and foreground process, and no live terminal descends from the target. Every live terminal must show complete ancestry in the inventory, through finished ancestors up to a terminal without a parent. A live terminal whose parent has been removed from the core's history refuses the close, because it could descend from the target; that includes the target itself. A finished terminal cannot be a live descendant, so a finished record whose parent was removed is ignored.

## Validation boundaries

Local validation covers transport framing/errors, core identity/version checks, bounded CAS conflict retries from a fresh read, no-replay behavior for everything else, missing/ambiguous layout refusal, quoting/root isolation, ownership, descendant refusal, handoff commit ordering, process-exit observation, monitor close/reopen and sibling preservation. Tests use mocked API connections and disposable files; no real workers are needed.

Adapter fixtures strip inherited `HC_*` and `HERDR_*` variables. A prior development test inherited the coordinator terminal and changed its tab to a fixture name; this was an isolation bug. The owner restored the title to **Main**. The test isolation fix prevents those mocked sessions from accessing the live connection again.

A read-only check verified that the real core's document maps this coordinator to its actual Windows-app tab. That does not establish complete native Windows execution or rendered UI behavior. End-to-end worker startup/reload and Windows rendering still require an authorized live acceptance test. No workers are to be created merely to satisfy this checklist without owner authorization.

Worker closure on the current core was run end to end on a disposable hc 0.1.18 core (own `HC_SESSION` and scratch state): two real Intercom runtimes in two core terminals, the handoff workflow over loopback HTTP, the production close provider with its default process and session-header checks, one real `terminal.kill` and the layout write. The Pi host and its model were stand-ins, the session files held only a header, and the layout document was written by the test because no Herdr app was attached, so the app's own reconciliation after a terminal ends was not exercised. The real core was only read: a dry run with every mutating method refused locally reached the stop request for a real worker without sending it.

No package release, installation or session reload is implied by a successful build.
