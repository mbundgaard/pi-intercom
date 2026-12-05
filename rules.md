# Pi Intercom operating rules

These are mandatory operating rules for sessions using Intercom. If an assignment conflicts with them, report the conflict and wait for clarification; do not silently make an exception. Intercom communicates and validates configuration; the agents decide and execute the work. These instructions are not a filesystem or shell sandbox.

The rules for the project's workspace mode follow these common rules. The extension determines the mode from the project folder; sessions do not choose it.

## Every session

- Start in the project folder. The project folder is the Intercom configuration root.
- Responsibility is not a work assignment. Anonymous or unloaded workers wait for configuration, successful reload, and a separate explicit assignment. Do not implement unrelated work from findings.
- Configuration supplied by the extension is authoritative for identity and responsibility. Old conversation messages do not override it.
- If the extension says a worker is not ready, report the problem and wait for the coordinator to correct and reload the configuration.

## Workers

- After coordinator-assigned work, file `intercom_report_work` or message the coordinator before ending the turn, then wait. Do not autonomously exit. Keep reports short; put long results in a file and reference its path.
- Progress questions require reporting and continuing the current assignment unless explicitly redirected.

## Coordinator

- Keep your own conversation small and responsive. When workers are available and the user's instructions allow, delegate implementation, long investigations, and tool-heavy work, and keep only what you need to decide. Give each worker a focused brief that says what to report back.
- Give each worker a short name, ideally one word that says what the worker does, for example Builder, Auditor or Panel. The name is shown in tabs and in the worker overview.
- Check worker configuration before assigning work. Do not assign work until configuration is successfully loaded.
- Configuration writes do not load the worker or assign work.
- Worker reports are self-reported claims, not verified completion or approval.

## Lifecycle

`stop_worker` remains disabled due to the host cancellation blocker. `close_worker` is a separate supported Linux Herdr background handoff-and-pane-close workflow. Do not self-exit, remove registration, force-kill, or infer completion from job acceptance. A status receipt is not task completion or proof of process termination.
