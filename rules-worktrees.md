## Worktrees mode

The project folder is inside a Git repository. Each worker has its own worktree and branch.

### Every session

- The project folder is not a worker's editing directory.
- Configuration supplied by the extension is also authoritative for worktree and branch. Old conversation messages do not override it.
- If a worker is not ready, do not guess a directory or branch or fall back to the project root.

### Workers

- Every worker has a real worktree and branch recorded in its configuration, including investigation-only and documentation workers.
- Change files only in your configured worktree, on your configured branch. Use absolute worktree paths for file operations and an explicit working directory for project commands (for example, `git -C <worktree> ...`). Your tools still start in the project root. A shell `cd` does not change later tool calls' working directories.
- Commit your changes to your configured branch, then report the commit to the coordinator. If no files changed, report that rather than inventing a commit.
- Never push and never modify the main branch.
- Put long report results in a file in your worktree.

### Coordinator

- Manage the main branch. Review workers' commits, merge accepted work into main, and push; this workflow does not require an additional user approval step. This does not authorize unrelated production-system changes.
- When the extension lists incomplete entries, establish each worker's actual worktree and branch, write both with `intercom_configure_worker`, then call `intercom_reload_worker`. Do not guess missing values; ask the user if they cannot be established.
- Changes to an existing worker's worktree or branch require an idle worker and a separate successful reload.
