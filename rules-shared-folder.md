## Shared-folder mode

The project folder is not inside a Git repository. Workers have no worktree or branch.

### Every session

- All sessions edit the same folder. Nothing isolates sessions from each other and there is no history: an overwritten edit cannot be recovered or reviewed through commits.
- Do not run `git init` or otherwise turn the folder into a repository unless the user asks.

### Workers

- Change only the files your assignment names. If you need another file, ask the coordinator first and wait for the answer.
- List every file you created, changed or deleted in your report.

### Coordinator

- Give each worker an assignment that names the files or folders it may change.
- Never give two workers overlapping files or folders at the same time.
