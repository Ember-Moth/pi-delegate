---

description: Delegate a task to a pi sub-agent and report back
argument-hint: "[profile] <task>"
allowed-tools: mcp__plugin_pi-delegate_pi__pi_run, mcp__plugin_pi-delegate_pi__pi_wait, mcp__plugin_pi-delegate_pi__pi_result, mcp__plugin_pi-delegate_pi__pi_profiles, mcp__plugin_pi-delegate_pi__pi_steer
---

Delegate this task to a pi sub-agent: $ARGUMENTS

1. If the first word is a profile name (scout, reviewer, planner, worker, or one listed by `pi_profiles`), use that profile and treat the rest as the task. Otherwise pick the profile that fits best.
2. Turn the request into a self-contained brief (goal, context, scope, done when, report), following the pi-delegation skill. Add what you already know from this conversation; pi has none of it.
3. Start the job with `pi_run`, then `pi_wait` until it finishes. If pi asks for approval, tell me what it wants to do and why before you answer with `pi_respond`.
4. Report back: the outcome, the key findings with `path:line`, and anything partial or open. Spot-check the most important claims first and say which ones you verified.
5. For a worktree job, show the changed files and ask me whether to apply, keep the branch, or discard it. Do not merge without my go-ahead.
