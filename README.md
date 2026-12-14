# Pi Intercom

**A coordinator-led workspace for Pi.**

Delegate into separate worker contexts, evaluate their reports, and keep the main conversation focused—with the team visible alongside it.

Pi Intercom lets your main Pi session orchestrate work across a team of worker sessions. You describe the goal; the coordinator breaks it into focused assignments and delegates them to workers, each with its own conversation and model context. Workers report back, and the coordinator evaluates their results, decides what to do next, and brings the outcome back to you.

A core objective is to **keep the coordinator's context clean and concise, and the main conversation responsive**. Delegate implementation details, lengthy investigations, and tool-heavy work to worker contexts; bring back focused findings for the coordinator to evaluate. That helps the main session stay available for your questions and decisions instead of getting bogged down in implementation. It is a workflow goal, not a guarantee of latency or context size—the quality of delegation and reports still matters.

The value is the loop: **delegate → report back → evaluate → decide the next step**. The coordinator can ask for clarification, request a review, assign follow-up work, or summarize the result—within the scope of your request. You stay in one conversation while the detailed work happens in separate worker contexts.

## At a glance

- **Keep the main conversation focused.** Workers handle implementation detail in their own contexts and return concise reports, helping the coordinator stay responsive and focused on decisions.
- **Your main session leads.** The coordinator keeps track of your request, delegates focused work, and evaluates what comes back before deciding the next step.
- **Each worker has its own context.** Implementation, investigation, and review can happen in separate Pi conversations. The coordinator supplies the brief; workers return findings rather than automatically merging their full conversation histories.
- **Delegation is a conversation.** Ask for progress, clarify a finding, or send a follow-up assignment. Configured workers can also communicate directly when useful.
- **Visible terminals.** With [Herdr](https://herdr.dev), workers open in their own tabs without taking your focus. Windows also supports separate terminal windows.
- **A status pane above your conversation.** A lightweight terminal monitor lists each worker with its connection, its activity and a one-line summary of the last message it sent or received. It is a display process, not another agent or model call.
- **Explicit control.** Intercom supplies the communication tools; Pi decides how to use them in response to your instructions. Creating a worker does not silently assign it work.

**Intercom communicates; Pi orchestrates.** It is a local coordination layer, not an autonomous scheduler or a task-completion guarantee.

> **0.4.1:** The terminal monitor replaces the browser dashboard. Public worker reports and the read-only JSON worker-status tool keep coordinator decisions separate from observed activity.
>
> **0.5.1:** manually closed workers remain registered and sort last as disconnected in the monitor. Optional JSON health checks and guarded resume preserve the distinction between connectivity and saved session identity.
>
> **0.8.0:** Config is restricted to the session working directory. No parent search or explicit-parent override; shared-config subfolder launches are refused.

> **Coordination is event-driven.** Nothing is injected into the coordinator's context on a timer. The coordinator is woken only by a worker report, a worker message, or one notice when a worker stops without reporting.

> **0.6.1:** Linux Herdr background save-handoff-and-close workflow, with saved public summaries in config and JSON details. Empty rosters no longer open a monitor; the coordinator's Pi session name is preserved.

For potential next steps, see [Improvement topics](references/roadmap.md). These are proposals for discussion, not implemented features or release commitments.

## What a session can look like

Ask your coordinator:

> Review the launcher and its tests for reliability issues. Delegate focused reviews to workers, evaluate their findings, and bring me a proposed fix plan before changing code.

The coordinator can give one worker the launcher review and another the test review. Each investigates in its own context and reports back. The coordinator then checks the findings, resolves overlaps or disagreements, and decides whether to ask for more evidence or present the plan to you. Because you asked for a plan first, it stops before making changes.

You direct the goal and boundaries—not every message between workers. Separate worker terminals remain available whenever you want to inspect their conversations.

The monitor provides a compact view alongside that workflow. Example:

```text
  Worker     Connection     Activity   Direction   Summary
  ─────────────────────────────────────────────────────────────────────────────────────
  Builder    connected      working    received    Implement shared-folder mode
  Auditor    connected      idle       sent        Ready for review: Audit clean, 368 tests pass
  Tester     disconnected   closed     sent        Turn ended without a report
```

Direction is from that worker's point of view, and Summary is the short subject its sender wrote for that message. Connection and Activity are **last observed**, not a guarantee; neither idle nor a delivered message proves an assignment is complete.

## Quick start

**Requirements:** Windows or Linux, Node 22.19+, interactive [Pi](https://github.com/earendil-works/pi), and project trust. Use Herdr for worker tabs on either platform; Linux worker launching requires it. Pi supplies the extension's host peers (`@earendil-works/pi-coding-agent`, `typebox`). The separate Node monitor uses its own pinned runtime dependency, `pi-intercom-tui` (an npm alias of `@earendil-works/pi-tui`), installed even when Pi disables peer installation. It does not depend on Pi's extension loader or a machine-specific host installation path.

### Install the published extension

```sh
pi install npm:@comput/pi-intercom
```

Open Pi inside a Herdr workspace at the project root you want to coordinate, or run `/reload` in an existing session there. Then ask it to create workers and give them a bounded task.

`pi install` uses your personal settings by default; add `-l` for project settings. Load only one copy: do not enable the npm package alongside a source checkout, or both source and built output. Use `pi list` to check your configured packages.

### Know the boundaries

- **Graceful stop remains disabled.** Pi 0.84.4's cancellation behavior leaves retry continuations alive; newer versions are not assumed safe without verification. The Linux Herdr `close_worker` in 0.6.1 has a different contract: request/save a handoff, await final settlement, then attempt an identity-checked external pane close. It does not use Pi abort/shutdown or promise all descendants terminate. Manual closure remains available. See the [cancellation blocker](references/implementation-blocker.md).
- **No silent recovery.** Intercom does not automatically retry messages, replace workers, switch launchers, commit changes, or roll them back.
- **Local, not remote.** Messaging binds to loopback. Local processes are trusted; this is not an authenticated service for untrusted clients.

For the exact steps and tool contracts, see [Explicit workflow](#explicit-workflow), [Tools and permissions](#tools-and-permissions), and [Config and wire contracts](#config-and-wire-contracts).

### Updating the loaded copy

- **npm installation:** update the installed package, not this checkout: `pi update npm:@comput/pi-intercom`. A pinned version must be explicitly changed (for example, `pi install npm:@comput/pi-intercom@0.1.2`, using the same settings scope as the original installation). `pi list` shows configured package sources; inspect that installation's `package.json` to confirm its version.
- **Source loading:** update that checkout and run `npm ci && npm run build` to rebuild the standalone monitor. This does not update a separate npm installation.
- After obtaining the intended code, start a new session or use Pi `/reload` in each affected running host. **`intercom_reload_worker` only reads shared configuration; it cannot load extension-code fixes.** Workers launched by a coordinator receive the coordinator extension's actual file path. Updating a different copy does not change that path, and existing workers do not automatically reload.

The 0.1.2 update/reload and subsequent worker creation were observed live; comprehensive reload/session-replacement lifecycle coverage remains pending.

### Daily update check

When the coordinator sends a message with `intercom_send` and the last check is more than 24 hours old, Intercom checks in the background whether a newer release exists. The send itself is never delayed, failed or changed by the check. There are no settings for this.

- **What triggers it:** only a coordinator `intercom_send`. The time of the last attempt is stored as `lastUpdateCheck` in `.pi-intercom/config.json`. It is written before the check, so an offline machine tries once a day, not on every send.
- **What it contacts:** one request to `registry.npmjs.org` for the latest published version of `@comput/pi-intercom`, at most once a day per project. A failed, slow or unusable answer ends the check silently. When there is a newer version, the install additionally uses npm's configured registry through Pi.
- **What it installs:** only a strictly newer version, and only this package. It runs the running Pi's own `pi update npm:@comput/pi-intercom` once, in the project folder, with no shell, no retry and a three-minute limit. Pi needs its npm command for that (`npm` on the PATH of the Pi process, or Pi's `npmCommand` setting). A pinned version is left as it is.
- **It never reloads.** After an install, one notice in the coordinator's Pi UI names the installed version and asks you to run Pi `/reload` in every session, coordinator and workers, and to reopen the worker overview. If the install fails, one notice names the version and the command to run yourself. Nothing is added to the model's conversation, and workers are not notified.
- **Source checkouts are skipped.** The check runs only when the extension is loaded from the folder Pi installs npm packages into (`npm/node_modules` under Pi's agent folder, or under the project's `.pi` folder). A session loaded from a local path, `-e` or a source checkout never checks, writes the timestamp or installs.
- **Unreloaded sessions keep their rules.** The packaged rules files are read once when the extension loads, so a session uses the rules of the version it is running until it is reloaded.

### Install from source

To develop or run a source checkout, build and register it:

```sh
git clone https://github.com/comput-sh/pi-intercom.git
cd pi-intercom
npm ci
npm run build
pi install /absolute/path/to/pi-intercom
```

Replace the final path with your checkout's absolute path (use a Windows path on Windows). Remove or disable a separately installed npm copy before loading source. Then open Pi in the project you want to coordinate—not necessarily the extension's checkout.

Run Pi `/reload` (or start a new interactive session) after installing or changing source; reload workers too when changing their extension code. A standalone monitor already running in its pane needs an explicit restart to load rebuilt display code. Linux supports messaging, configuration, the terminal monitor, and Herdr worker launch/resume. Launch the coordinator inside a Herdr workspace; `herdr`, `sh`, and `pi` must be on PATH in worker panes. Workers run a quoted POSIX shell command in the returned pane, with the coordinator's actual extension path. Project trust remains required.

Linux `multiplexer: none` is explicitly unsupported: no terminal guessing, headless fallback, or automatic cleanup. Graceful stop remains disabled on both platforms; external pane closure is Linux Herdr only. Automated Linux tests cover shell argument preservation and adapter/HTTP behavior. A live source-loaded Linux Herdr smoke test launched two workers: both registered, loaded their configured names/responsibilities, and acknowledged coordinator messages through Intercom. This verifies launch and round-trip messaging, not resume or cancellation.

### Startup and launchers

**Strict root isolation (0.8.0):** The session's starting working directory is its config root. An explicit flag cannot widen this boundary. Only `<root>/.pi-intercom/config.json` is considered: there is no upward search, Git-root inference, or home-directory fallback. If that exact config is absent, Intercom stays inactive: no config, listener, monitor, role assignment or prompt instructions. Ask Pi to activate Intercom; `intercom_activate` explicitly creates the config and starts this session as coordinator. Existing configs activate later sessions automatically using the saved coordinator identity. Activation never replaces an existing coordinator or launches workers. Globally installing the package does not enable every project. Untrusted or unsupported sessions remain inactive; explicit activation reports the applicable restriction. Invalid/unreadable local config is an error and is not overwritten. A session ID absent from an existing selected config, including a fork, is a worker, never a replacement coordinator.

Created/resumed workers receive `--intercom-root /absolute/session/root` explicitly as a same-directory assertion, **not permission to read a parent config**. The supplied root must canonically equal the session working directory, and its exact config must already exist. A mismatched root is rejected before reading its config or creating startup resources. No environment variable selects a parent root. Shared-roster workers must start in the coordinator's root; create/resume requests for subfolders are rejected before launch instead of silently changing the working directory. Linked metadata/config paths that escape the root and stable redirects of an already validated root are rejected. Monitor/logging readers retain stricter rules and may reject even internal links. These guards cover config access and temporary-config cleanup. They do not sandbox all filesystem I/O, pin an already-running telemetry writer after filesystem changes, or provide an atomic defense against concurrent filesystem replacement.

**Upgrade note:** Existing subfolder workers cannot rejoin a parent roster by supplying a flag. Their saved history/config entries are retained, but launching them in a subfolder with the parent's config is refused. Use workers whose configured directory is the coordinator root, and explicitly describe any subfolder work in their assignment. Independent sessions started in subfolders use only their own local config; ancestor files are left untouched.

The `herdr` launcher selects the new core when `HC_TERMINAL_ID` is present; see [new Herdr compatibility](#new-herdr-coreapp-compatibility). For the **legacy backend**, the coordinator must be inside Herdr (`HERDR_ENV=1` and workspace context), with `herdr` on PATH. Windows needs `powershell.exe` plus `pi.ps1` in the worker pane; Linux needs `sh` plus `pi`. Each worker gets **one tab, one pane, no split, no focus change**. The Windows-only `none` launcher requires `pi.cmd` and Windows PowerShell on PATH and opens a separate visible PowerShell terminal. Missing launcher is an error, not fallback. Launch acknowledgment means command submission/terminal creation, not Pi readiness. A failed launch can leave a tab or process behind; no automatic cleanup occurs. See the scoped live evidence below.

## Explicit workflow

1. Coordinator calls `intercom_create_worker({projectDirectory:"."})`. The launcher passes the same-directory root assertion; no worker identity, responsibility or callback address is passed.
2. Anonymous worker opens its own endpoint and sends its session ID, actual port and root-relative project directory to coordinator Pi. Registration starts a normal coordinator turn when idle or queues steering when busy. It creates **no config entry or hidden pending-registration map**.
3. Coordinator establishes the worker's real worktree and branch and calls `intercom_configure_worker` with **all seven explicit fields**: `sessionId`, `port`, `projectDirectory`, `name`, `description`, `worktree`, `branch`. This only writes config; Intercom does not create worktrees or branches. When the project folder is not inside a Git repository, there is nothing to establish: `worktree` and `branch` are left out (see [workspace modes](#workspace-modes)).
4. Coordinator separately calls `intercom_reload_worker({to:"Builder"})`. The idle worker validates and loads its own configuration by session ID, then synchronizes Pi/Herdr tab names. **This is not Pi `/reload`, a restart, cancellation, or work assignment.** No model turn starts.
5. Coordinator sends explicit work using `intercom_send({to:"Builder",subject:"...",message:"..."})`. Workers can communicate directly with configured peers. Findings do not authorize unrelated implementation. Progress questions ask for reporting and continuation, not cancellation.
6. Workers report as instructed and wait, without autonomous exit. Coordinator unavailability does not close the worker or cancel its assignment.

Existing workers restore responsibility by session ID, bind their saved port or, if it is already in use, an OS-selected fallback, and report their actual port. Coordinator updates existing ports as bookkeeping. Status from removed/unknown sessions notifies Pi but creates no entry. Resume uses the configured project directory and full session ID, with a saved-session lookup first; a never-used Pi session might not yet exist on disk. Failure leaves config unchanged, without fabricated history or forced model turns.

## Worker workspaces and operational rules

The packaged rules files are the single source of Intercom operating instructions: [`rules.md`](rules.md) holds the rules common to every project, and [`rules-worktrees.md`](rules-worktrees.md) or [`rules-shared-folder.md`](rules-shared-folder.md) holds the rules for the project's [workspace mode](#workspace-modes). The extension injects `rules.md` plus the one file for the project's mode through `before_agent_start`, alongside the session's identity and loaded configuration. The three files are read once when the extension loads, not from disk before each run, so a package update cannot change the rules of a session that has not reloaded. If the mode cannot be determined or a rules file could not be read, the session receives **NOT READY** instructions instead. It is supplied before each agent run, **not with each tool call or message**. An incoming steering message during an existing run does not trigger another check. Inactive projects receive no Intercom instructions.

### Workspace modes

There are two workspace modes. By default the mode is a fact about the project folder, checked again every time it matters. The one exception is that the coordinator can [turn the worktree requirement off](#turning-worktrees-off) for a project inside a Git repository.

| Mode | When | Workers |
|---|---|---|
| `worktrees` | The project folder is inside a Git repository, and worktrees are not turned off | Each worker has its own worktree and branch, validated with Git |
| `shared-folder` | The project folder is not inside a Git repository, or worktrees are turned off | Workers have no worktree or branch and all work directly in the project folder |

**How the mode is determined:** the extension walks from the real path of the project folder up to the filesystem root. At each level it looks for a `.git` entry (a directory or a file), and for a folder that is itself a Git directory: one that holds `HEAD`, `objects` and `refs`, as a bare repository with worktrees inside it does. Finding either at any level means `worktrees`; finding neither means `shared-folder`. Only the presence of those entries is checked, not their content, so a folder that merely looks like a Git directory is also `worktrees` mode and its workers are not ready until Git accepts it. The `git` program is not run for this, so a missing or broken Git installation inside a repository is never mistaken for "not a repository": the project stays in `worktrees` mode and its workers are not ready until Git works. Any filesystem error other than "does not exist" fails the operation; an uncertain answer is never treated as `shared-folder`. Inside a repository, including a bare one, shared-folder mode is used only when worktrees are turned off.

**What shared-folder mode gives up:**

- **No isolation.** Every session edits the same files. One session can overwrite another's work, including work in progress.
- **No history of work in progress.** An edit that another session overwrites before it is committed cannot be recovered, and the coordinator cannot review one worker's change as a separate diff. Outside a repository there are no commits at all.
- **The only mitigation is assignment by file.** The shared-folder rules tell the coordinator to name the files or folders each worker may change and never to give two workers overlapping files at the same time, and tell workers to change only those files and to list every file they created, changed or deleted. These are instructions to the agents. Nothing locks files or enforces an assignment.

In shared-folder mode `intercom_configure_worker` refuses a `worktree` or `branch` and stores the worker without them. Reload, resume and the per-run check run no Git commands; a worker is ready once its configuration is loaded, and its instructions give the absolute project folder and say that it is shared, and either that it is not a Git repository or that worktrees are turned off. A worker entry that still has a worktree or branch in shared-folder mode is **NOT READY** until reconfigured without them; the extension does not fall back to the project folder. Before every coordinator agent run, the extension lists such workers and tells the coordinator to reconfigure them without those fields and reload them.

The result is not cached. If the folder later becomes a repository (for example the user runs `git init`), the project is in `worktrees` mode from the next check: workers without a worktree and branch are listed to the coordinator as incomplete configuration and are not ready until each is given a real worktree and branch and reloaded, exactly as for [existing configurations](#existing-configurations). The shared-folder rules tell sessions not to turn the folder into a repository unless the user asks.

#### Turning worktrees off

`intercom_configure_workspace({ requireWorktrees: false })` turns the worktree requirement off: the project is in `shared-folder` mode even inside a Git repository, and no detection is needed for the mode. It is saved as `"requireWorktrees": false` in `.pi-intercom/config.json`. `intercom_configure_workspace({ requireWorktrees: true })` removes the setting again, so the mode is detected as before: `worktrees` inside a repository, `shared-folder` outside, where turning it on therefore changes nothing. The tool writes the setting only. Workers whose saved worktree or branch no longer matches the mode are listed to the coordinator and are not ready until reconfigured with `intercom_configure_worker` and reloaded; nothing is migrated automatically.

In a repository with worktrees turned off, every session shares one checkout and one branch. The shared-folder rules tell workers not to commit, switch branches, stash, reset or push unless their assignment says so, and tell the coordinator that it makes the commits. As everywhere in Intercom, these are instructions, not enforcement.

The rest of this section describes `worktrees` mode.

Every worker, including investigation/documentation workers, needs a nonblank `worktree` and `branch`; `none` is refused. These fields are worker-only. Worktree paths may be absolute or relative to the project root, including `../sibling-worktree`. The extension resolves them to an absolute path for worker instructions. Session startup and tool defaults remain in the project root: workers must use explicit worktree paths for file operations and project commands. Config discovery is unchanged; a worktree does not become a second Intercom config root.

On startup, configuration reload, and before each worker agent run, the extension performs read-only filesystem/Git checks: the directory exists, is a worktree root separate from the project root, belongs to the same repository, and has the configured branch checked out. Detached HEAD and the `main` branch are refused. Git must be on PATH. Checks use argument arrays without a shell, ignore inherited Git routing overrides, and have a three-second Git subprocess budget with no retry. They never create, switch, commit, merge, push, or delete anything. Successful checks are silent and do not prompt the model.

Failure clears the loaded configuration and supplies **NOT READY** instructions: report the problem, do not continue assigned work, and wait for correction and successful reload. A configured worker in this state can send a message to the coordinator or file a `blocked` report; it cannot use that exception to file a ready-for-review report or send peer messages. Failed reloads do not retain the old workspace as usable. A changed configuration requires explicit reload rather than silently adopting new values from disk or old conversation history. Incoming Intercom work requires a loaded, matching configuration.

Changing an existing complete worktree/branch configuration requires a matching live endpoint reporting idle. Busy, unreachable, and older endpoints without an idle flag are refused; a saved activity log is not idle proof. Missing legacy fields can be supplied without this reassignment check because no complete workspace has been loaded. Reload itself also requires an idle worker. These checks are snapshots, not atomic locks against independent user input or external Git/filesystem changes. **File and shell tools remain unrestricted:** instruction delivery and validation are not a sandbox or a guarantee of agent compliance.

### Existing configurations

Old entries missing either workspace field remain readable and unchanged; they do not disable the coordinator or valid workers. Before every coordinator agent run, the extension lists workers needing migration and explicitly instructs it to establish their actual worktrees/branches, call `intercom_configure_worker`, then reload them. If the values cannot be established, it must ask the user rather than invent defaults. Missing fields prevent worker configuration loading and resume. An already-running worker is instructed to report the problem and wait. Reconfigure and reload each affected worker before assigning work. All participating sessions must load the updated extension code; `intercom_reload_worker` alone cannot upgrade an old extension.

`intercom_list` and JSON worker status carry the saved worktree/branch. In shared-folder mode `intercom_list` adds a `workspace` note and each JSON worker status entry a `workspace` value saying the workspace is the shared project folder; such workers are `configured`, not `reconfiguration_required`. These saved values are not evidence that a worker has loaded them. Extension status reports include `workspaceState` (`loaded` or `not_ready`), describing the last applied/validated configuration, not continuous Git health or task completion. Resume checks the workspace before launch, and the resumed worker independently validates and loads it again.

## Tools and permissions

Every tool rereads current config and checks the live Pi session ID. Names are case-insensitive for lookup/uniqueness; display capitalization is preserved. `Coordinator` is reserved for internal configuration/routing. The coordinator's existing Pi session name is preserved; inside current Herdr its tab is named `Main`. Worker sessions and tabs are synchronized to their configured names.

| Tool | Arguments | Permission / effect |
|---|---|---|
| `intercom_create_worker` | `projectDirectory?` (default `.`) | Coordinator; launch anonymous worker at the same root only |
| `intercom_configure_worker` | `sessionId`, `port`, `projectDirectory`, `name`, `description`, `worktree`, `branch` | Coordinator; all seven fields required in `worktrees` mode, `worktree`/`branch` refused in `shared-folder` mode; keep `name` short (ideally one word); writes only; existing workspace changes require verified idle worker |
| `intercom_reload_worker` | `to` (worker name) | Coordinator; idle worker validates and loads config/name without a work turn |
| `intercom_send` | `to` (name), `subject`, `message` | Configured, responsibility-loaded sessions; asynchronous message. `subject` is one public line of at most 60 characters for the monitor; it is not delivered to the recipient |
| `intercom_list` | None | Configured coordinator/workers; saved roster, never live health |
| `intercom_worker_status` | `name?`, `offset?`, `limit?`, `probe?` | Configured sessions; local JSON by default, optional bounded endpoint checks for returned page |
| `intercom_request_status` | `to` (worker name) | Coordinator; independent extension report |
| `intercom_report_status` | None | Workers including anonymous; shared report function, never registration |
| `intercom_report_work` | `status`, `subject?`, `summary?` | Configured, responsibility-loaded workers; save a public report and notify coordinator (`clear` is silent), never approve/complete work. `subject` (one public line of at most 60 characters, for the monitor) and `summary` are required except for `clear` |
| `intercom_stop_worker` | `to` | Unsupported graceful cancellation; no side effects |
| `intercom_close_worker` | `to` | Linux Herdr coordinator; request background handoff/save/settle/pane-close job, retain registration |
| `intercom_report_handoff` | `jobId`, `summary` | Requested worker only; save concise public handoff, then finish the turn and wait |
| `intercom_resume_worker` | `to`, `confirmClosed` | Coordinator; user-confirmed old-session closure, saved session/launcher/directory, guarded launch |
| `intercom_remove_worker` | `to` (worker name) | Coordinator; config entry only, no shutdown/session deletion |
| `intercom_configure_workspace` | `requireWorktrees` (`true` or `false`) | Coordinator; `false` saves shared-folder mode even inside a Git repository, `true` removes the setting so the mode is detected; writes only, never reconfigures or reloads workers |
| `intercom_set_multiplexer` | `multiplexer`: `herdr` or `none` | Coordinator; future launches only |
| `intercom_open_monitor` | Required `placement`: `coordinator-tab` or `new-tab` | Coordinator; open/preserve the Herdr monitor; ask the user if placement is unknown, never infer it from saved settings; allows an empty roster |
| `intercom_close_monitor` | None | Coordinator; close only the verified owned monitor pane, never worker panes or a whole tab |
| `intercom_configure_monitor` | `autoOpen?`, `placement?` (at least one) | Coordinator; persist startup/reload preferences only; does not open, close or move existing panes |

**Removal precondition:** close a running worker before removing its entry. Removal forgets the registration; it is not how to park a worker for later resume. Active/uncertain close jobs fence removal and other lifecycle/work operations. Saved IDs/ports alone do not prove closure; no force-kill fallback occurs.

Anonymous `send`/`list` and all coordinator operations fail explicitly. Anonymous registration and status remain available. A dedicated repeat-registration operation and broader anonymous permissions remain **unresolved contract TODOs**, not silently added tools. If initial registration fails, the worker remains reachable and reports the error locally. Explicit user Pi `/reload` restarts this extension and repeats startup registration; status is not a substitute and there is no automatic retry.

### What reaches the coordinator's context

There is no reminder timer and no `intercom_stop_reminders` tool. Delegating work, creating workers and reading status push nothing into the coordinator's conversation. Only these events do:

| Event | Message | Size |
|---|---|---|
| Worker files `blocked`, `needs_decision` or `ready_for_review` | `status: summary` | Summary up to 2000 characters |
| Worker sends a message | The message text | Up to 48,000 characters; put long results in a file and send its path |
| Worker ends its turn after coordinator work without reporting or messaging the coordinator | One fixed line: `Turn ended without a report or message to you.` | Once per assignment |
| Worker registers, or answers `intercom_request_status` | Connection details | One short JSON line |

`clear` retires a worker's saved report without notifying the coordinator. Worker activity, saved reports and connectivity stay in local files: the monitor shows connection, activity and the last message's subject, and `intercom_worker_status` reads the details on demand. The `subject` of a message or report is recorded for the monitor only and is never added to what the recipient receives.

The idle notice is sent by the worker's extension when its Pi run settles; it uses no model call and no timer. It is sent at most once after each coordinator message, is not retried, and is skipped if the worker already reported or messaged the coordinator since that message. It reports that the turn ended, not that the work is finished. It does not detect a worker that crashed, lost its connection, or is still running; check those in the monitor or with `intercom_worker_status({ probe: true })`. Both coordinator and worker must run a version with this behavior.

## Config and wire contracts

Shared, source-controlled file: `<root>/.pi-intercom/config.json`. Do not ignore it or split IDs/ports into runtime config. Example **schema only** (not automatically installed placeholder data):

```json
{
  "version": 1,
  "multiplexer": "herdr",
  "agents": [{
    "sessionId": "actual-pi-session-id",
    "name": "Coordinator",
    "coordinator": true,
    "description": "Coordinate workers, delegate work, and manage shared configuration.",
    "port": 49152,
    "projectDirectory": "."
  }]
}
```

The optional top-level `lastUpdateCheck` is the ISO time of the last [daily update check](#daily-update-check) attempt; a config without it has never been checked.

Legacy coordinator-only `dashboardPort` values are accepted for migration, but the browser dashboard has been retired in 0.4.1. Coordinator startup removes this field through the guarded config-write path. `intercom_list` returns the saved roster without `dashboardPort` or `dashboardUrl`; it does not probe live availability. The agent messaging `port` is unchanged.

Workers have `coordinator:false`, an existing `projectDirectory`, and in `worktrees` mode `worktree` and `branch` (absent in `shared-folder` mode). The mode itself is never written to config; only the optional top-level `requireWorktrees: false` [turns worktrees off](#turning-worktrees-off). Launch/resume requires `projectDirectory` to equal the config root (`.`); legacy descendant entries remain readable but cannot launch. Writes canonicalize project directories and check real paths (including symlink escapes). Worktree paths use their own rule and may be outside the config root. Only coordinator extension operations write config; ordinary Pi file/shell tools are not restricted.

Initial creation writes/fsyncs a complete temporary file then atomically publishes via a no-replace hard link. Contenders see only complete config; exactly one wins. Unsupported hard-link filesystems fail explicitly, without unsafe fallback. Interrupted staging files can remain as ignored `.tmp` files but are never mistaken for config. Updates are serialized, join Pi's file-mutation queue, validate, fsync a temporary file and atomically rename. Duplicate activation of the same coordinator session in multiple processes and external editors racing writes remain outside V1's guarantees (session locks deferred).

HTTP binds **127.0.0.1 only**. `POST /intercom` accepts UTF-8 JSON, at most 64 KiB. Version 0.5.1 also exposes side-effect-free `GET /intercom/health`, returning protocol version, current session ID, and (on workspace-aware versions) a boolean `busy` snapshot; it does not submit messages/model turns or write config. Envelope:

```json
{"version":1,"kind":"message","from":"sender-session-id","to":"expected-recipient-session-id","payload":{"message":"explicit message"}}
```

Handoff wire kinds (0.6.1): `close_prepare`, `close_identity`, `close_request`, `handoff_report`, `close_ready`, `close_commit`. These require configured roles, matching job/runtime identity and bounded validated payloads. Pane/process identity is ephemeral protocol data, never stored in public config or summaries.

Other kinds: `message`, `report` (`status`, `summary`; configured worker → coordinator only), `registration` (`port`, `projectDirectory`), `status` (`port`, `busy`, and optional `worktree`, `branch`, `workspaceState`), `request_status`, `reload`, `stop`, `close` (empty control payload). Sender session identity is the envelope `from`; registration/status agent notifications include an explicit `sessionId` field. Agent messages require configured sender and recipient; controls require the current coordinator's sender ID and a worker recipient. Registration/unknown status are intentional exceptions to configured-sender checks, accepted only by coordinator. All receivers verify expected recipient ID, protecting against stale ports reaching another session. Local processes are trusted: this is role validation, **not authentication**. No remote networking/proxies/redirects or credentials.

`202 {"accepted":true}` means Intercom extension receipt/dispatch, **not guaranteed Pi input acceptance, queueing, or model completion**. In Pi 0.84.4, `sendUserMessage` can reject during manual compaction after Intercom has acknowledged receipt: its void extension API reports the asynchronous rejection only as a local host error. Intercom has no delivery queue or retry to repair this gap; inspect the recipient's local error and arrange an explicit resend after compaction if needed. Replacing it with `sendMessage` is not a safe workaround because that path can start a concurrent run. Invalid/unsupported requests return an error; excessive bodies return 413. Request-status sends its report separately after accepting control. Starting in 0.2.1, Intercom always supplies `deliverAs: 'steer'`: Pi starts normally when idle and steers when busy. This avoids the idle-snapshot-to-busy race that caused “Agent is already processing” errors; it does not fix manual-compaction rejection. It does not hard-interrupt an executing tool. Each send resolves the recipient again from config; 5-second receipt deadline, **no retries**. Timeout means unknown outcome, not proof of nondelivery. No durable inbox, deduplication or replay log in V1.

Version 0.2.0 telemetry adds an optional envelope `correlationId` for one transport attempt; legacy envelopes without it remain accepted. It is not agent identity, deduplication, a task ID, or a reply/completion guarantee.

Tool text output is bounded to 50 KiB/2000 lines. The full saved roster remains in the shared config file. Name sync errors are surfaced; startup retains the useful endpoint, but failed reload clears loaded readiness (the Pi name may already have changed before a Herdr tab rename fails).

## Role model defaults

Set optional model defaults directly in `.pi-intercom/config.json`:

```json
"models": {
  "coordinator": { "provider": "your-provider", "model": "your-coordinator-model" },
  "worker": { "provider": "your-provider", "model": "your-worker-model" }
}
```

The coordinator-only `intercom_configure_models` tool saves either or both fields; use `null` to remove a default. Saving does not switch running sessions. Defaults apply on startup (including anonymous workers) and idle responsibility reload. Workers use their own Pi model registry and credentials. Missing models or failed selection produce explicit errors without selecting a fallback; startup keeps Intercom messaging available. Busy responsibility reload refuses model application until idle. Unset roles retain Pi's selection, and manual model changes remain allowed until the next startup/reload. No provider credentials are stored in Intercom config.

## New Herdr core/app compatibility

Intercom detects `HC_TERMINAL_ID` and uses Herdr's negotiated core protocol and advertised API methods. It does not pin or impose a minimum Herdr product release number. Worker launch checks the methods it needs before creating a terminal. The Windows UI can be local or connected to a Linux/Windows core. Worker creation/resume, actual tab names, and monitor layout use a single verified core connection and the machine-owned `herdr-app` document. This is a source-backed adapter for the **herdr-app 0.1.13 layout format**, not a public versioned tab API. Unsupported layouts (including stacks and terminal floats) fail closed. Shared-state confirmation is not proof that a remote window rendered it.

Configured workers rename their own actual tab on startup/reload. The coordinator names its own tab **Main** on startup, Pi `/reload`, configuration reload and activation, so it is easy to find among worker tabs. It writes only when the tab has another name, never changes the Pi session name, and does nothing with the `none` multiplexer, the legacy backend or outside Herdr. If the rename fails, the coordinator shows one notice and starts normally. New workers get a dedicated tab in the coordinator's space. No provider/model override or initial task is injected. Core launches retain independent worker lifetimes; creating a terminal is not proof of Pi readiness.

Unix connects directly to the existing core socket without starting a server. `HC_SOCKET` selects an explicit endpoint; otherwise documented default paths are used only when no core config file is present. If a config file could override the socket, set `HC_SOCKET` explicitly. Windows uses the reviewed existing-core status preflight; a core disappearing between preflight and connect is not an atomic no-autostart guarantee. Legacy `HERDR_*` support remains selected only by explicit legacy context, never as fallback after an HC error.

Monitor open/close supports both core platforms. Close refuses observed live descendants, persists a pending fence, revalidates ownership, stops the owned monitor once and removes only its layout pane. A close that fails before the stop request, for example because it is refused, leaves the saved record as it was. Core termination can cascade to dependent terminals: another client concurrently attaching children is outside the non-atomic preflight guarantee. Worker handoff-close remains Linux-only, requires session-header/PID-start proof and the existing persistence/settlement/commit checks, and likewise refuses observed live descendants. Neither close promises atomic quiescence or an all-descendants guarantee. Uncertain operations are not replayed; only a layout write that the core refused with a version conflict is recomputed from a fresh read and retried, a bounded number of times.

Intercom expects Herdr and its app to be up to date and aligned. Stale monitor-state recovery is automatic: completed records from the old backend are archived after current-core checks succeed, without adopting or deleting old panes. A submitted core record is also retired when a successful complete inventory confirms its terminal is missing or finished and the layout no longer references it. Connection failures, malformed records and uncertain launch/close intents retain their fences. An open that fails before it has asked the core to create the monitor terminal leaves no record behind, and a layout change during that preparation makes it start again from a fresh read (four attempts at most). See [Herdr integration and validation](references/herdr-core.md).

## Standalone terminal status monitor

By default, when at least one worker is registered, the coordinator automatically checks for its monitor pane on startup/reload inside Herdr. If missing, it creates a small pane **above the coordinator**, preserving coordinator focus. Set `monitor.autoOpen` to false to disable automatic opening, or set `monitor.placement` to `new-tab` to use a separate tab instead. With no workers, it does not create/check the monitor. Configuring the first worker triggers the check; disconnected saved workers still count. This does not automatically close an already-existing monitor when the final worker is removed. This is a standalone Node/pi-tui program, **not another Pi instance**. The old inline widget implementation has been removed. Source installations must run `npm run build` before reloading Pi; published packages include the compiled `dist/monitor.js` entry.

### Explicit monitor controls and saved preferences

```js
intercom_configure_monitor({ autoOpen: true, placement: "new-tab" })
intercom_open_monitor({ placement: "new-tab" }) // Explicit choice required, even with no workers.
intercom_close_monitor({}) // Only the verified monitor pane.
intercom_open_monitor({ placement: "coordinator-tab" }) // One-off placement override.
```

The optional project-config section is:

```json
"monitor": {
  "autoOpen": true,
  "placement": "coordinator-tab"
}
```

Older configurations without this section retain the defaults above. Configuration updates affect future automatic opening, not an existing pane. Explicit `intercom_open_monitor` calls must always supply `placement` as a string. The tool schema intentionally has no enum; its description lists the currently supported strings (`coordinator-tab` and `new-tab`), and runtime validation rejects unsupported values. If the agent does not know the user's choice, it must ask rather than guess or use the saved preference. The explicit placement does not change the saved automatic-opening preference. If the monitor already exists in a different placement, close it first; Intercom does not relocate it or create a duplicate. A manual close invalidates earlier automatic-opening requests, but does not disable `autoOpen`: a later startup/reload can reopen it when workers are registered. To keep it closed, disable automatic opening too. Concurrent operations may report a lock or partial-operation fence instead of succeeding; they are not automatically retried. Preferences are checked at automatic admission, not an atomic cancellation of an already-submitted Herdr command.

Both placements preserve coordinator focus. New-tab placement creates a monitor pane in its own tab; close targets that recorded pane only, even if other panes were later added to the tab or the saved placement preference changed. Ownership uncertainty or partial creation/closure requires inspection, not blind retries. Legacy panes adopted from their label alone are not authorized for tool-driven closure; they require manual inspection. Close rechecks ownership before submitting one pane-close request and observes pane absence afterward; Herdr does not provide an atomic compare-and-close operation, and pane absence does not prove all child processes exited. Monitor controls do not stop workers.

The panel is a plain list with five columns:

| Column | Shows |
|---|---|
| **Worker** | Configured name |
| **Connection** | `connected`, `disconnected` or `unknown`, from read-only loopback health checks. Disconnected workers sort last |
| **Activity** | Last observed `idle`, `thinking`, `working`, `closed` or `unknown` |
| **Direction** | `sent` or `received`, from that worker's point of view, for the last message, report or idle notice delivered to or from it; `—` when there is none |
| **Summary** | The `subject` the sender gave that message, truncated to the pane. Reports are prefixed `Blocked:`, `Needs decision:` or `Ready for review:`; a turn that ended without a report shows `Turn ended without a report`; a message from a sender that supplied no subject shows `—` |

A message between two workers shows `sent` on the sender's row and `received` on the recipient's. Only delivered messages count; registration, status and other control traffic is ignored. On narrow panes Summary gives way first, then whole columns from the right; the worker name shortens before a status column is dropped. When there are more workers than rows, one `+N more` line replaces the rest; there is no scrolling.

The panel is not interactive: there is no selection, details view or key hint. **q** or **Ctrl+C** in the monitor pane quits only the display process, never agents or their panes. The Intercom version loaded by the monitor is shown in the lower-right corner; restart the monitor after updating to load new display code. Use `intercom_worker_status` for everything the panel leaves out: responsibility, worktree and branch, report summaries, observation ages, check reasons and saved handoffs.

The monitor reads the bounded config/log snapshot and performs read-only loopback health checks, then refreshes roughly three seconds after completion, without worker prompts or model calls. Checks are bounded by 750 ms per endpoint, a four-second batch budget, 16 concurrent requests and 256 workers; no overlapping batches or retries. Closing the monitor aborts checks. Only observations are shown, not inferred assignments or completion; missing evidence is `unknown`. `NO_COLOR` disables styling. Logs are read as bounded tails, so the monitor remembers the newest message it has seen for each worker while it runs; after a monitor restart, a message older than the retained log tail shows `—` until the next one.

Detailed phase reports require reloading participating Pi sessions. `thinking` is emitted only when the provider supplies thinking events; missing thinking events do not imply that no reasoning occurred. Streaming content, reasoning text, command arguments and tool outputs are never read or logged for status. Repeated streaming events are deduplicated; concurrent tools are tracked without recording their arguments. Legacy busy observations display as working without invented detail. No task completion is inferred from settlement.

The pane's display name is simply `Intercom monitor`. Ownership uses saved pane/workspace/coordinator identities in machine-local `.pi-intercom/monitor-*.json` records; the generic display name alone is never proof of ownership. Older session-bearing labels are migrated when their pane is identified. Reload reuses an existing pane without injecting commands into it; pane existence is not proof the monitor is running. If the owner closes the pane, a subsequent coordinator startup can create its replacement. If the monitor program exits but its pane remains, restart it explicitly in that shell: `node /absolute/package/path/dist/monitor.js --root /absolute/project/path`. Moved/ambiguous panes and partial launches require inspection, not blind duplicate creation. A partial launch means the core was asked to create the monitor terminal and the result is not confirmed; an open that fails before that request keeps no pending record and can simply be repeated. A crash can leave a launch lock/pending record: inspect Herdr's panes and these records before manually recovering them. No automatic pane cleanup, focus stealing, or retry after a possible creation is performed.

Outside Herdr, messaging continues without a status pane. The browser dashboard is retired; no dashboard listener or browser assets are started/shipped in 0.4.1. A monitor or legacy-metadata cleanup failure does not disable messaging. Reload an older running coordinator to close its former dashboard listener. These features replace the browser dashboard from 0.3.0.

### Keeping a worker for later

Close the worker's Pi session manually **without removing its registration**. Its name, responsibility, session ID, directory and last saved endpoint remain in config; its Pi session history remains in Pi storage. The monitor keeps its row visible and sorts disconnected workers last, preserving saved order within each group. This is a derived connection state, not a config deletion or a hidden row.

Connection is separate from historical activity and public reports. A recent matching health response means connected. Refused connections, timeouts or a mismatched session ID mean the saved worker endpoint is unreachable/unmatched—not proof the process is stopped. Old versions without health support, malformed responses, unsupported protocols and skipped checks remain unknown. Checks older than 30 seconds expire to unknown. The monitor shows only the connection state; `intercom_worker_status` with `probe: true` returns the check time and reason. Cached checks are discarded when a saved port changes or a worker is removed.

After the user confirms the previous session is closed, call `intercom_resume_worker({ to: "Builder", confirmClosed: true })`. It launches the **same saved Pi session**, restores configured identity/responsibility, and does not automatically start an old assignment. A matching connected endpoint blocks resume. Concurrent/submitted/uncertain attempts are fenced locally until a subsequent configured worker status arrives. On uncertain launch with no status, inspect the actual worker process; only after verifying closure should you reload the coordinator and consider an explicit retry. The fence is not persistent or a cross-process uniqueness guarantee. Resume failures do not remove/replace saved identity.

`intercom_remove_worker` is only for forgetting the saved registration, not parking a worker. Graceful stop remains disabled; see the background close workflow below. Reload coordinator/workers and restart the standalone monitor to use the new health protocol/UI; these additions require 0.5.1.

### Background save-and-close (0.6.1)

On supported **Linux + Herdr**, `intercom_close_worker({to:"Builder"})` returns a persisted job ID/state promptly. It does not hold the coordinator model turn open waiting for the worker. The extension performs these steps in the background:

1. Obtain and independently verify the worker's current pane, session header, terminal identity and Linux PID/start identity. Never infer ownership from a title/name alone.
2. Ask that worker to call `intercom_report_handoff({jobId,summary})` with a concise public summary (up to 4000 characters): completed work, unfinished items, blockers, validation and relevant project files. No credentials, private reasoning, raw tool output or private session paths.
3. Save `Agent.handoff` and `Agent.closeJob` atomically in config; only then acknowledge the worker's report tool. No pane closes at this step.
4. Wait for a successful matching tool result in the current branch and the worker's final `agent_settled` notification. New input/activity invalidates readiness.
5. Persist closing intent, recheck pane identity, and make a final nonce-bound worker settlement challenge immediately before issuing one exact `herdr pane close` command.
6. Observe pane absence and the original worker process's exit. Record `closed` only when both are verified; otherwise retain an explicit failure/uncertainty state. Name, responsibility, session ID and saved handoff remain registered.

The latest handoff/job are visible in `intercom_list` and bounded `intercom_worker_status` JSON—even while the worker is disconnected. A handoff is worker-authored context, not acceptance of its findings. Config may be source-controlled: keep these summaries non-secret.

Jobs have a 120-second deadline and at most 16 simultaneous coordinator jobs. Unsupported hosts, missing identity, missing summary, save failure or absent final settlement never authorize a pane close. Old workers must reload the updated extension first. Active/uncertain jobs fence new Intercom work and conflicting lifecycle/config changes. On coordinator reload, pending jobs become interrupted and closing intent becomes uncertain; no job is automatically replayed. An uncertain persisted job requires explicit operator inspection/recovery of config before a new close/resume/removal—do not erase its fence or retry blindly.

**Scope of guarantees:** this is external pane closure, not graceful Pi cancellation. Herdr's pane-ID-only API has no atomic compare-and-close operation; independent local/Telegram input or pane replacement can still race the final check. No guarantee covers escaped child processes or transcript fsync/power-loss durability. Windows/non-Herdr close is unsupported. A disposable ordinary Node process was verified to exit on pane closure in local Linux Herdr 0.9.1; that is not a full live Pi handoff/history test. On the current core, the complete workflow (request, handoff, settlement, commit, terminal stop, pane removal) was run on a disposable hc 0.1.18 core with the production close provider and stand-in Pi hosts; a live Pi worker has still not been closed this way. No existing project worker was closed during validation.

### JSON worker status for agents and chat integrations

`intercom_worker_status({})` returns a bounded JSON page of configured workers, or use `{ name: "Builder" }` for one worker. Each entry includes `observedStatus`, `lastActivity`, `observedAt`, `observationAgeSeconds`, `stale`, `evidence`, and an optional public `report` with its independent timestamp/age. Unknown ages/staleness are `null`; conflicting/future observations remain unknown, not healthy. A null report means no readable active report, not proof there are no blockers.

The tool uses the **same observation interpretation as the terminal monitor** and reads local files only by default. Set `probe: true` to check the selected page's saved worker endpoints through the read-only health endpoint. No model turn or worker message is submitted. Results contain a separate `connection` object (`state`, `reason`, `checkedAt`); without probes it is unknown/not_checked. Disconnected entries sort last within each returned page; page boundaries stay in saved roster order, not a globally connectivity-sorted roster. It has no Telegram dependency: an agent can read the JSON and use its existing chat tools to present a summary. `intercom_list` remains saved configuration; `intercom_request_status` remains an explicit asynchronous live status request.

Results include `errors`, `truncated`, `totalInSnapshot`, and `nextOffset`. Use `{ offset: nextOffset }` until it is null. Default page size is 10; `limit` accepts 1–20, with an additional byte budget to keep JSON complete. The snapshot retains at most 256 configured agents; truncation and unavailable observations are explicit. No result is proof of current liveness, coordinator approval, or task completion.

### Worker reports and decisions

A configured worker that has loaded its responsibility can call `intercom_report_work`:

```typescript
intercom_report_work({ status: "blocked", subject: "Test database unavailable", summary: "The test database is unavailable; please provide a test environment or approve using a fixture." })
intercom_report_work({ status: "needs_decision", subject: "Keep backward compatibility?", summary: "Should the endpoint keep backward compatibility or adopt the new response format?" })
intercom_report_work({ status: "ready_for_review", subject: "Parser updated, 3 edge-case tests pass", summary: "Updated the parser and added three edge-case tests; all pass. Please review before accepting the change." })
intercom_report_work({ status: "clear" })
```

There is one latest report per worker. A new report replaces it; clear saves an empty tombstone without notifying the coordinator (the monitor then shows `Report cleared`). Summaries are explicitly public, non-secret text (up to 2000 characters). They are sent to the coordinator, may enter its conversation history, and are saved in machine-local `.pi-intercom/reports/`—not in the metadata logs. The `subject` is a separate public line of at most 60 characters, written for a person glancing at the monitor; it is saved with the delivery record in the local logs and is not part of the coordinator notification, so the summary must stand on its own. Do not include private reasoning, credentials or raw tool payloads.

The coordinator validates the configured worker identity, saves the report, then submits a short `status: summary` notification through the normal message path. Receipt does not prove the coordinator evaluated it. Reports do not automatically approve changes, assign follow-up work, resume a worker, or declare a task complete. Ready for review means **the worker is asking for review**, not that validation has been independently accepted.

The monitor shows a delivered report as that worker's last message: `sent`, with the status and subject in Summary, until a newer message to or from that worker replaces it. The full summary, status and age are in `intercom_worker_status`. Reports persist until replaced/cleared and may outlive a process restart; their timestamps are separate from activity age. A missing or unreadable report is not proof there are no blockers. Removed workers' report files are not shown or automatically deleted. No automatic resend or recovery is added; if saving succeeds but notification fails, inspect the saved report before deciding whether to resend.

Reload the coordinator and participating worker Pi sessions to register the tool and new wire handler. Older versions reject the new report kind rather than silently treating it as an ordinary message.

## Local observation data

The terminal monitor reads bounded metadata logs from `.pi-intercom/logs/` and names/responsibilities from shared configuration. It does not expose a web server. Logs exclude message bodies, report summaries, reasoning text, tool payloads and raw errors. The one piece of user-written text they contain is the short public `subject` of each delivered message or report. Keep sensitive information out of subjects and responsibility text.

Observations remain best effort: an old record is not a current heartbeat, a quiet log is not task completion, and transport receipt is not proof that Pi accepted or acted on a message. See the [observability reference](references/observability.md) for privacy, retention, snapshot bounds and legacy-dashboard migration.

The browser dashboard was part of published 0.2.x/0.3.0. Historical validation notes below refer to those releases, not the current terminal-only monitor.

## Development and validation

Run these commands from a source checkout; tests and workflows are not shipped in the npm package. The [original implementation validation snapshot](https://github.com/comput-sh/pi-intercom/blob/main/references/implementation-progress.md) is historical, not the current live-test inventory.

```sh
npm ci
npm run typecheck
npm test
npm audit --audit-level=low
npm run check:package
# Optional installed-host compatibility probe (confirms the known defect):
PI_INTERCOM_PI_ROOT='C:/path/to/pi-coding-agent' npm run test:host
```

The extension source runs through Pi's TypeScript loader; `npm run build` generates `dist` for tests and the standalone terminal monitor. Build output is included in releases; the publish job builds it explicitly before publishing with scripts disabled. `npm run check:package` also installs the tarball in an isolated directory with peer installation disabled (matching Pi's managed npm installs), verifies the standalone monitor imports without host packages, and checks its non-TTY error path. This network-dependent regression runs on both CI platforms; it does not claim a live terminal/Herdr smoke test. Pi core/typebox are peer dependencies, not bundled; pinned development copies are included in the lockfile for reproducible CI without local junctions.

## Publishing

[`.github/workflows/publish.yml`](https://github.com/mbundgaard/pi-intercom/blob/main/.github/workflows/publish.yml) publishes **only on pushed version tags**. Ordinary commits, GitHub Release publication and manual dispatch do not publish. It checks out the triggering SHA, requires an annotated stable `vX.Y.Z` tag, and verifies the tag matches the package version and both lockfile version fields before installing dependencies.

Windows/Linux validation includes a clean install, typecheck, tests, full-tree security audit and package checks. The publisher packs and preserves an exact archive, publishes it with npm Trusted Publishing/OIDC and provenance (no stored npm token), then verifies the registry archive and decoded provenance linkage. Configure/check npm's trusted publisher as owner `mbundgaard`, repository `pi-intercom`, workflow `publish.yml`, no environment, with direct `npm publish` allowed.

Follow the [release procedure](references/releasing.md): review → choose an unused version/tag → update versions and changelog → validate → obtain explicit authorization → commit/push main → verify CI → create an annotated tag on that exact commit → push only that tag. Never trigger a second publisher, move tags, reuse published versions or blindly retry uncertain publication. Report success only after registry/artifact/linkage verification. Publishing does not install the extension or reload running sessions.

The tag-only workflow is a source change for future releases; historical tags retain their original workflow snapshots. Any security findings must be resolved before the audit gate can pass.

### 0.15.2 — worktrees can be turned off; coordinator and worker rules

- Worktrees can be turned off: `intercom_configure_workspace({ requireWorktrees: false })` saves `requireWorktrees: false` in the project config, and the project then runs in shared-folder mode even inside a Git repository. `true` removes the setting, so the mode is detected again. The tool only writes the setting; workers whose worktree or branch no longer matches are listed for reconfiguration. The shared-folder rules now also cover a shared Git checkout: workers do not commit, switch branches, stash, reset or push unless their assignment says so, and the coordinator makes the commits.
- `rules.md` makes the coordinator's role firmer: it exists to stay free to communicate with the user and does no long-running work itself. Work it would wait for (a deployment, a CI or publish run, an image, a long command) or iterate through (many files, fix-and-retry loops) goes to a worker. It creates the workers it needs instead of doing the work when none exists, without holding back on their number.
- `rules.md` tells workers to break a large assignment into smaller steps and send the coordinator a one- or two-line progress message with `intercom_send` after each step, then continue without waiting, so the coordinator does not go hours without hearing from them. The report when the assignment is finished or blocked is still required.
- Upgrade: after updating, run Pi `/reload` in every session, coordinator and workers.

### 0.15.1 — update check hardening

- Daily update check fixes: the five-second limit now covers the whole registry request including the answer, which is capped at 64 KiB, so a stalled or endless answer can no longer block later checks or fill memory. When an install fails but the new version is on disk anyway (two projects updated at the same moment), the normal "installed, reload" notice is shown instead of a failure. `intercom_list` no longer returns `lastUpdateCheck`; it stays in the config file. The install runs only when the running program is Pi's own command-line interface; otherwise the notice asks you to run `pi update` yourself.

### 0.15.0 — daily update check, worker close and monitor fixes

- Opening the worker overview no longer gets stuck when the Herdr layout changes at the same moment. Before creating the monitor terminal, Intercom reads the layout twice; a change in between (a worker tab renamed, the app saving its layout) used to fail the open and leave a `run_pending` record that made every later open answer "partial launch (run_pending); inspect manually". Now the open starts again from a fresh read, up to four attempts, and any failure before the terminal has been requested removes the record it saved, so the next open starts clean. Records that fence a possible creation (a lost answer to the terminal request, a failed attachment) are unchanged and still need inspection. Closing the overview follows the same rule. Before stopping the monitor terminal, Intercom reads the complete terminal inventory twice; a terminal starting or ending anywhere in the core in between used to fail the close and leave a `close_pending` record that blocked both closing and opening. Now the newer read is compared with one more, up to four times, and any failure before the stop has been requested puts the record back as it was. The refusals (a live descendant of the monitor, a changed identity, a moved pane) still refuse; they no longer leave a blocking record. A lost answer to the stop request or a failed pane removal still keeps `close_pending`. A `run_pending` or `close_pending` record left by 0.14.0 or earlier is not cleared automatically, because it cannot be told apart from a lost answer; it still needs the manual inspection described under "Standalone terminal status monitor".
- `intercom_close_worker` now completes on the current Herdr core. It was refused on every core without remote machines: the core leaves `machines` out of its terminal list when none has been added, and Intercom required an explicit empty list. When the key is absent Intercom now asks the core's own machine list and closes only if that reports none. A core with any other machine added, connected or not, is still refused, as is an inventory that left finished terminals out.
- Worker close no longer refuses because of a finished terminal whose parent has been removed from the core's history. Such a record cannot be a live descendant of the worker. A live terminal with a removed parent still refuses the close.
- Daily update check: when the coordinator sends a message and the last check is more than 24 hours old, Intercom asks `registry.npmjs.org` for the latest release and, if it is newer, installs it with Pi's own `pi update npm:@comput/pi-intercom`. It then shows one notice asking you to run Pi `/reload` in every session; it never reloads by itself and adds nothing to the conversation. Sessions loaded from a local path or source checkout are skipped. See [Daily update check](#daily-update-check).
- The packaged rules files are read once when the extension loads instead of before every run, so a session keeps the rules of the version it is running until it is reloaded.

### 0.14.0 — shared-folder mode, message subjects and a plain monitor

- Shared-folder mode: a coordinator in a folder that is not inside a Git repository can now get workers ready. Workers take no worktree or branch and all sessions work directly in the project folder, without isolation or history. The mode is detected on every check from a `.git` entry or a Git directory (a bare repository) at or above the project folder, and is never stored or chosen; projects inside a repository behave as in 0.13.0.
- `intercom_send` and `intercom_report_work` require a short public `subject` (one line, at most 60 characters; none for `clear`). It is recorded with the delivery receipt in the local logs for the monitor and is never added to what the recipient receives. Messages from older senders without a subject are still accepted.
- The monitor is a plain list: **Worker | Connection | Activity | Direction | Summary**. Direction (`sent`/`received`, from the worker's point of view) and Summary show the last message, report or idle notice delivered to or from each worker. The Report, Seen and Last activity columns, worker selection, the details view and all key hints are removed; `q` and Ctrl+C still quit. `intercom_worker_status` is unchanged and remains the way to get details.
- The coordinator's Herdr tab is now always named `Main`. This reverses the earlier decision to leave the coordinator's tab title alone; its Pi session name is still never changed. Worker tabs are unchanged.
- Herdr layout changes made at the same moment no longer fail as "outcome uncertain". When the core refuses a layout write because another writer was first (a version conflict, which proves nothing was written), Intercom re-reads the layout, recomputes its change and tries again, up to four attempts. This covers tab renaming, worker tab attachment, monitor open/close and worker pane removal. Timeouts, dropped connections and every other rejection are still never replayed.
- The packaged rules are split into `rules.md` (common), `rules-worktrees.md` and `rules-shared-folder.md`; each session receives the common rules plus the file for the detected mode.
- New guidance in `rules.md`: the coordinator's objective is to keep its own conversation small by delegating detailed work and asking for focused reports, and worker names should be short, ideally one word that says what the worker does, because the name is shown in tabs and in the worker overview. The `intercom_configure_worker` description asks for short names too. This is guidance only; nothing validates it.
- Development only: the Pi SDK used for typechecking and tests moved to 1.8.0 to clear audit advisories. The runtime dependency is unchanged, and this does not upgrade users' installed Pi.
- Upgrade: after updating, run Pi `/reload` in every session, coordinator and workers, before assigning work, and restart the monitor to load the new display. `intercom_reload_worker` does not do this. Until a session is reloaded it still runs 0.13.0 code: it receives only the common rules (the Git rules about committing, pushing and `main` are missing), and its tools lack the new `subject` and the shared-folder behaviour. A worker that answers "requires worktree and branch" in a folder that is not a repository is in that state; reload it with Pi `/reload`.

### 0.13.0 — worker worktrees and operational rules

- Require explicit worker worktree/branch configuration, with automatic packaged operating instructions.
- Validate the worker's actual Git workspace on startup, reload and before each agent run; never change Git state or tool working directories.
- Keep legacy configs readable and tell the coordinator which workers require explicit migration; no defaults or automatic repairs.
- Refuse busy/unknown existing-workspace reassignment and expose workspace fields in roster, status and monitor details.

### 0.12.0 — event-driven coordination

- Remove the five-minute coordinator reminder and `intercom_stop_reminders`; nothing is injected into context on a timer.
- Add one idle notice when a worker's turn ends after coordinator work without a report or message to the coordinator.
- Store `clear` reports without notifying the coordinator, and shorten report notifications to `status: summary`.
- Prefer the calling terminal's `HC_TERMINAL_SOCKET` when selecting the Herdr core, and name a stopped core registry writer in the launch error.

### 0.11.1 — Herdr compatibility without release pins

- Remove exact and minimum Herdr product-version restrictions from transport, monitor opening/closure and worker closure; compatible newer releases are accepted.
- Treat permanent core IDs as opaque identities, not one UUID spelling.
- Check required launch APIs before spawning; retain protocol, ownership and concurrent-document protections.
- Identify rejected API methods and numeric error codes without leaking server payloads.

### 0.11.0 — explicit project activation

- Stay inactive on startup when the exact project config is absent.
- Add `intercom_activate` to create the project config and start its coordinator explicitly.
- Automatically connect later sessions when the config exists, without replacing the saved coordinator.
- Preserve malformed configs and reject conflicting or concurrent activation rather than silently recreating them.

### 0.10.0 — role model defaults

- Add optional coordinator and worker provider/model defaults in project config.
- Add `intercom_configure_models` to save or clear defaults without switching active sessions.
- Apply defaults through Pi's model API on startup and idle responsibility reload, with explicit selection errors and no fallback or model locking.

### 0.9.4 — stale monitor-state recovery

The v0.9.1, v0.9.2 and v0.9.3 tags are preserved: their publications failed during provenance creation with external transparency-log HTTP 500 errors. This release supersedes those unpublished attempts.

- Automatically retire completed obsolete monitor records instead of repeating the same startup warning.
- Recreate a missing or finished monitor when the core confirms absence and no layout reference remains.
- Preserve safety fences for failed queries, incomplete inventories and uncertain operations.
- Remove duplicate error prefixes and avoid suggesting a terminal was created when creation was never attempted.

### 0.9.0 — new Herdr core/app integration

- Add explicit string-placement monitor tools and saved automatic-opening preferences.
- Add core-backed worker launch/resume, actual remote tab naming and monitor layout, preserving coordinator names and focus state.
- Add guarded monitor closure and Linux worker handoff-close for the new core, with identity checks, descendant refusal, CAS and uncertainty fences.
- Isolate adapter tests from inherited live `HC_*`/`HERDR_*` identities; a fixture must never rename a real tab.
- Update the development SDK's scoped `minimatch` override to 11.0.1 to address the new audit advisory; installed dependency and compatibility tests are checked separately.
- Native Windows execution and remote-window rendering remain acceptance checks, not claims established by mocked tests.

### 0.8.1 Tag-only releases and dependency security updates

- Publish only from pushed, annotated stable version tags, with exact-commit and package/lockfile version checks. GitHub Release and manual-dispatch publication triggers are removed.
- Add full-tree security audit gates to main/PR CI and release validation.
- Upgrade the development SDK to Pi 1.4.0 with a scoped `undici` 8.12.2 override and patched `brace-expansion` 5.0.12. Verify actual installed dependency versions as well as a clean audit; Pi 0.84.4's shrinkwrap prevented effective overrides. The runtime TUI alias stays at 0.84.4 and the Node minimum remains 22.19.0. This does not upgrade users' installed Pi.
- Keep handoff reporting model-only on newer SDKs: nested calls lack the transcript tool-result evidence required for closure. Existing final-settlement and persistence checks remain unchanged.
- Preserve and publish one archive using npm Trusted Publishing/OIDC, then compare the registry download and decoded provenance linkage against the release build.
- Document explicit release authorization, immutable tags, uncertain-publication handling, and installation/reload separation in [the release procedure](references/releasing.md).
- Includes the coordinator reminders and strict session-root isolation from the preserved, unpublished 0.7.0/0.8.0 tags. Shared-roster subfolder worker launches are refused rather than redirected to parent configuration.

### 0.8.0 Strict session-root isolation

- Never search parent folders for config, even when a local config is missing or malformed. An explicit root must canonically equal the session working directory; it cannot permit a parent config.
- Validate before startup resources, reject escaping/dangling config links and stable root redirects, and guard temporary-config cleanup. These are config protections, not a filesystem sandbox or atomic TOCTOU guarantee.
- Created/resumed workers receive an explicit same-directory root assertion. Shared-config subfolder launches are now rejected, not silently relocated. Existing registrations/history remain intact.
- Includes the coordinator reminders from the preserved 0.7.0 GitHub release, whose npm publication was blocked by authorization after the repository transfer.
- Local validation: 205 tests, typecheck and isolated package-install checks passed. Native Windows/Linux CI gates publication.

### 0.7.0 Coordinator reminders

- Valid coordinator worker calls arm/reset a five-minute reminder using fixed public text. Failed attempted operations can still need follow-up; incoming reports and read-only status queries do not reset the timer.
- New coordinator-only `intercom_stop_reminders` disables reminders until the next qualifying worker call. No automatic reminder-count cutoff, worker retry, closure or publication is authorized.
- Busy ticks are skipped without a backlog; stale callbacks and older in-flight calls are fenced. Shutdown/reload/session replacement clears ephemeral timer state.
- Owning-run AbortSignal cancellation is supported where available, but is not universal detection of later Escape/Stop during separate retry/compaction runs.
- Local validation: 183 tests, typecheck and isolated package-install checks. Update and reload the coordinator to activate the new tool; startup itself does not arm reminders.

### 0.6.1 Background handoff-and-close and quiet startup

- First npm release of these features: the preserved 0.6.0 GitHub tag failed Windows validation and was not published to npm.
- Windows config publication handles transient `EPERM` replacement failures with bounded filesystem-only attempts and lifecycle/deadline checks before each attempt. Worker close commands, messages and jobs are never retried by this safeguard. Persistent contention can still prevent publication; an unpersisted terminal close outcome retains the existing intent/fence for operator inspection and reload recovery.

- Explicit Linux Herdr close jobs request and save a public worker handoff, await final settlement, then attempt one identity-checked pane close in the background. Worker registration, responsibility and session ID remain saved.
- Persist latest handoff and close-job status in config; show them in monitor details and JSON worker status. Correlation, deadlines, lifecycle guards and uncertainty fences prevent automatic replay.
- Empty rosters do not open/check the monitor; configuring the first worker triggers setup. Disconnected saved workers still count.
- Preserve the coordinator's existing Pi session name and Herdr tab title; worker naming remains synchronized.
- Validation includes typecheck, workflow/platform regression tests and isolated package installation. An isolated ordinary-process pane-close check passed on Linux Herdr 0.9.1; full live Pi handoff/history and Windows pane termination are not claimed.
- Upgrade coordinator/workers and restart the monitor. Close is Linux Herdr only, not graceful Pi abort or an all-descendants termination guarantee. Config-root discovery and connectivity polling architecture are unchanged.

### 0.5.2 Monitor version footer

- Display the monitor's loaded Intercom package version at the bottom-right, with a compact label on narrow panes and preserved quit hints.
- Read validated version metadata from the monitor's own package once at startup, not from the working directory. Restart the monitor after updating to load the new version.
- Add footer geometry, metadata validation and installed-package version checks. Local typecheck, 135 tests and isolated package-install validation passed.

### 0.5.1 Retained disconnected workers

The 0.5.0 release did not publish to npm because an occupied-port fallback exposed duplicate listener counting in test instrumentation. 0.5.1 fixes the test hook and forces that fallback deterministically, without changing production listener behavior. The 0.5.0 tag is unchanged.

- Manually closed workers remain in config and the monitor, preserving name, responsibility, session ID and directory. Disconnected rows sort last; selection follows identity.
- Read-only, bounded loopback identity checks distinguish connection state from observed activity and public reports. Old/unsupported endpoints remain unknown; endpoint failure is not proof of process termination.
- `intercom_worker_status` remains local-only by default; `probe:true` adds connection checks for the selected page.
- **Resume API change:** `intercom_resume_worker` requires `confirmClosed:true` after explicit user confirmation that the previous session was closed. Matching connected endpoints block resume; concurrent/uncertain attempts are fenced locally. No automatic shutdown, removal, restart or assignment.
- Reload coordinator/workers and restart the monitor after upgrading. Config-root discovery is unchanged.
- Local validation: typecheck, 132 tests and isolated package-install check passed; independent source review found no remaining critical blocker in reviewed paths. Native Windows/Linux CI gates publication.

### 0.4.2 Standalone monitor dependency fix

- Install a pinned TUI runtime dependency for the standalone monitor, independent of Pi's host-provided extension peers. Fixes `ERR_MODULE_NOT_FOUND` after managed Pi installs that disable peer installation.
- Add isolated tarball-install validation with peers disabled, module-import checks and the non-TTY CLI check to Windows/Linux package CI.
- Require Node 22.19+ to match the monitor dependency. Config-root discovery is unchanged by this patch.
- Upgrade the npm package, reload Pi sessions, and restart an existing monitor process to load the fix.

### 0.4.1 Coordinator workspace

The 0.4.0 GitHub release did not reach npm because a Windows-specific test expectation failed. 0.4.1 corrects that assertion without changing parser behavior; the 0.4.0 tag remains unchanged.

- Standalone Herdr terminal monitor replaces the browser dashboard; automatic pane ownership/reuse, keyboard selection and worker details.
- Explicit public worker reports: blocked, needs decision, ready for review and clear; no automatic approvals or assignments.
- Read-only, paginated `intercom_worker_status` JSON shares observation interpretation with the monitor. No chat integration dependency.
- Detailed public activity phases, bounded local snapshots and report storage, packaged monitor build output.
- Typecheck and 112 tests passed locally. Stop/close remain disabled; no new cancellation guarantee.
- Upgrade: update the package and reload coordinator/workers. Restart an existing standalone monitor to load new display code. Legacy dashboard metadata is migrated on coordinator startup.

### 0.3.0 Linux support

- Interactive startup, messaging and dashboard support on Linux.
- Herdr worker launch/resume command generation uses quoted POSIX shell arguments; Windows behavior is retained. Linux `none` fails explicitly without fallback.
- Linux validation: typecheck and 67/67 tests passed, with no skips. Live source-loaded Herdr launch, registration, configure/reload and round-trip messaging passed with two workers.
- CI and release validation now run on Windows and Linux. Stop/close remain disabled; live Linux resume is not yet verified.

### Release evidence

- [v0.1.1](https://github.com/comput-sh/pi-intercom/releases/tag/v0.1.1): successful npm OIDC [run 35466923379](https://github.com/comput-sh/pi-intercom/actions/runs/35466923379).
- [v0.1.2](https://github.com/comput-sh/pi-intercom/releases/tag/v0.1.2): successful npm OIDC [run 35467586052](https://github.com/comput-sh/pi-intercom/actions/runs/35467586052). Fixes Windows Herdr launching by using `herdr pane run` on the returned pane ID with encoded PowerShell invoking `pi.ps1`, instead of the failing `Start-Process pi` wrapper. No Herdr agent alias is needed.

- [v0.1.3](https://github.com/comput-sh/pi-intercom/releases/tag/v0.1.3): successful npm OIDC [run 35474304380](https://github.com/comput-sh/pi-intercom/actions/runs/35474304380). Contains the fixes below, not the observability feature added in 0.2.0.

### 0.1.3 changes and verification

Version 0.1.3 includes these fixes (not present in 0.1.2):

- Lifecycle generation/session checks reject stale queued or in-flight operations before submitting new launches, sends, deliveries or config publication. This includes delayed listener startup, anonymous registration and deferred status reporting. An OS link/rename or external action already submitted before invalidation is **not cancelled or rolled back**; there is no guarantee that in-flight external actions are drained.
- Failed temporary-file write, sync or close attempts best-effort close/unlink cleanup while preserving the primary error. Filesystem cleanup failures can still leave temporary files.
- Resume preflight now follows the child session-storage context: `PI_CODING_AGENT_SESSION_DIR`, then target-project/global `sessionDir` settings, then Pi's default. Relative storage paths resolve against the target working directory. Launchers do not propagate the coordinator's CLI `--session-dir`; no machine-specific session path is stored in shared config. A static persisted-session fixture and mocked launcher validate lookup, not live resumed-worker startup.

Pre-observability fix milestone: coordinator validation recorded `npm run typecheck` PASS; `npm test` **36/36**, no failures; `npm run check:package` PASS; `git diff --check` PASS (line-ending warnings only). Quality independently confirmed typecheck and all 36 tests, with no remaining actionable regression identified in those fixes. This count predates the logging/dashboard changes; it is not their aggregate validation. Tests include actual extension-adapter event handling against a mocked Pi API/context and runtime-to-runtime loopback HTTP; they do not establish real Pi queue or compaction behavior.

### 0.2.1 delivery regression validation

Always specifying steering fixes the missing-streaming-mode race without adding retries or an Intercom queue. Coordinator and Quality independently passed typecheck and all **64 tests**, including a source-backed Pi 0.84.4 regression. Test fixtures now isolate discovery from real ancestor configurations; production discovery boundaries are unchanged and remain a separate design issue.

### 0.2.0 observability validation

Coordinator and Quality independently ran `npm run typecheck && npm test`: **63/63 tests passed, zero skips**. Coordinator also confirmed the 15-file package dry-run (dashboard assets and observability reference included; runtime logs excluded) and a clean `git diff --check`.

Coverage includes bounded metadata logging, transport/runtime instrumentation, read-only dashboard HTTP/security, actual UI code against hostile-text DOM fixtures, actual bound-port persistence before readiness, passive saved-URL discovery, bind/persistence failures and shutdown races. These use mocked Pi hosts and test-only loopback services; no live Pi dashboard startup or URL-liveness guarantee is claimed.

A separate synthetic-browser smoke check verified desktop rendering, literal hostile labels, unknown/stale evidence, error filtering and expandable metadata. Browser native-click automation timed out; programmatic DOM clicks verified the interactions instead, so this is not a full keyboard/mouse accessibility or live Pi end-to-end test.

Tests use temporary directories, local test-only HTTP servers, static session fixtures and mocked Pi hosts/launch executors. They never start agents, tabs, terminals, contact models, services or bridges, or access credentials.

### Observed live behavior

The release/session evidence reported during the 0.1.2 validation establishes these specific observations, not blanket lifecycle compliance:

- Encoded PowerShell invoking `pi.ps1` recovered an existing failed Herdr tab; Pi started and the worker registered.
- After package update and Pi reload, coordinator `intercom_create_worker` launched three workers; each registered, then was explicitly configured and separately reloaded. Integration's configured name was applied through configure/reload.
- An asynchronous Core → Coordinator message was relayed with `telegram_send` and receipt was confirmed by the owner. Telegram is a separate integration, not an Intercom transport or automatic forwarding feature.

### Remaining limitations / not comprehensively live-tested

- Idle/steering queue edge cases, busy snapshots, session-name persistence across restarts, trust UI and session replacement/reload lifecycle. The specific manual-compaction rejection gap described above remains unresolved; successful ordinary messaging does not verify that case.
- The observations above do not establish all Herdr failure paths, tab-association edge cases or readiness guarantees.
- Windows visible terminal/Pi process startup. Success only proves terminal creation, **not Pi readiness**; startup failures remain visible in that terminal. No live readiness handshake was added.
- Actual persisted-session lookup and resumed worker startup; never-used session failure.
- Cross-process/network-drive atomicity and Windows ACL/sharing failures (same-process temp-filesystem races are tested).
- Graceful stop remains disabled until a verified cancellation API covers retries, compaction continuations and queues. The Linux Herdr pane-close workflow is a separately authorized best-effort contract, not a claim that graceful cancellation was fixed.
- Explicit repeat-registration tool and broad anonymous permissions require a contract decision. Duplicate-session locks, takeover, durable logging, non-Herdr Linux launchers and macOS support are deferred.
