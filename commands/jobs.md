---

description: Show pi jobs and their status
argument-hint: "[job id]"
allowed-tools: mcp__plugin_pi-delegate_pi__pi_jobs, mcp__plugin_pi-delegate_pi__pi_result
---

Show the status of pi jobs. Arguments: $ARGUMENTS

- With a job id, call `pi_result` for it with `detail: "full"` and summarize: state, outcome, report, cost, worktree changes, and anything that needs my attention.
- Without arguments, call `pi_jobs` and present a compact table: id, profile, state, age, cost, outcome. Point out jobs that are waiting for an answer, still running, or finished with unmerged worktree changes, and suggest the next step for each.
