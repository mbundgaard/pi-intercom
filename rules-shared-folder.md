## Shared-folder mode

Workers have no worktree or branch. Every session works directly in the project folder. This is the mode when the project folder is not inside a Git repository, or when worktrees are turned off for the project.

### Every session

- All sessions edit the same folder. Nothing isolates sessions from each other. An edit that another session overwrites before it is committed cannot be recovered or reviewed.
- If the project folder is not a Git repository, there is no history at all. Do not run `git init` or otherwise turn the folder into a repository unless the user asks.
- If the project folder is a Git repository, all sessions share one checkout and one branch.

### Workers

- Change only the files your assignment names. If you need another file, ask the coordinator first and wait for the answer.
- List every file you created, changed or deleted in your report.
- In a Git repository, do not commit, switch branches, stash, reset or push unless your assignment says so.

### Coordinator

- Give each worker an assignment that names the files or folders it may change.
- Never give two workers overlapping files or folders at the same time.
- In a Git repository, you make the commits.
