---

description: Review a pi worktree job's changes and merge them on approval
argument-hint: "<job id> [apply | keep_branch | discard]"
allowed-tools: mcp__plugin_pi-delegate_pi__pi_result, mcp__plugin_pi-delegate_pi__pi_merge, Bash(git diff:_), Bash(git log:_), Bash(git status:*), Read
---

Review and merge the worktree changes of pi job: $ARGUMENTS

1. Call `pi_result` for the job. Stop and explain if it did not run in a worktree or its worktree is no longer active.
2. Run the `git diff <base> <branch>` command shown in the result (start with `--stat`) and read the diff. Check that it matches the task and the report, contains no unrelated changes, and touches nothing sensitive.
3. Summarize the change and any concerns. If the arguments already name an action, confirm it with me before acting unless it is `discard`.
4. Call `pi_merge` with the agreed action. After `apply`, show `git status`, resolve conflicts if there are any, and run the relevant tests.
