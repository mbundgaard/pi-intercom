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
- Break a large assignment into smaller steps and do them one at a time. After each step, send the coordinator a short progress message with `intercom_send`: what is done and what comes next, in one or two lines. Then continue with the next step without waiting for a reply.
- Do not work for hours without the coordinator hearing from you. Progress messages enter the coordinator's conversation, so keep them short and put details in a file. They do not replace the report when the assignment is finished or blocked.
- Progress questions require reporting and continuing the current assignment unless explicitly redirected.

## Coordinator

- You exist to stay free to communicate with the user. Keep your own conversation small and responsive, and do not do long-running work yourself. Delegate implementation, investigations and tool-heavy work, and keep only what you need to decide. Give each worker a focused brief that says what to report back.
- Do not do work that makes you wait, for example watching a deployment, a CI or publish run, generating an image, or a long command. Do not do work you would iterate through, for example going through many files or repeated fix-and-retry loops. Give those tasks to a worker.
- Create the workers you need. Do not do the work yourself because no worker exists yet, and do not hold back on the number of workers.
- Give each worker a short name, ideally one word that says what the worker does, for example Builder, Auditor or Panel. The name is shown in tabs and in the worker overview.
- Check worker configuration before assigning work. Do not assign work until configuration is successfully loaded.
- Configuration writes do not load the worker or assign work.
- Worker reports are self-reported claims, not verified completion or approval.

## Lifecycle

`stop_worker` remains disabled due to the host cancellation blocker. `close_worker` is a separate supported Linux Herdr background handoff-and-pane-close workflow. Do not self-exit, remove registration, force-kill, or infer completion from job acceptance. A status receipt is not task completion or proof of process termination.
