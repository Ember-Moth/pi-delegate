---

description: Put a team of pi agents on a goal and coordinate it
argument-hint: "<goal>"
allowed-tools: mcp__plugin_pi-delegate_pi__pi_team_create, mcp__plugin_pi-delegate_pi__pi_team_status, mcp__plugin_pi-delegate_pi__pi_team_tasks, mcp__plugin_pi-delegate_pi__pi_team_message, mcp__plugin_pi-delegate_pi__pi_profiles, Read, Grep, Glob, Bash(git status:_), Bash(git diff:_), Bash(git log:*)
---

Run a team of pi agents on this goal: $ARGUMENTS

1. Understand the goal and the code involved well enough to split it (read what you need). If the work is really sequential, say so and suggest a single autopilot job instead.
2. Propose the team to me before starting: members (name, profile, model), and tasks with `depends_on` and `assignee`, each self-contained with a clear done condition. Prefer tasks that touch different files. Include a review task at the end. Mention a time and cost budget.
3. After I agree, start it with `pi_team_create`.
4. Follow it with `pi_team_status` (`wait_s`). Answer questions with `pi_respond` (tell me first when a member wants to run something risky), reply to messages, and fix stalls with `pi_team_tasks`.
5. When the team completes, summarize what each task produced, review the team branch diff, and ask me whether to apply, keep, or discard it. Do not merge without my go-ahead.
