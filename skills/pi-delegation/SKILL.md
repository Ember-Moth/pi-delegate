---

name: pi-delegation
description: How and when to delegate work to pi sub-agents and pi teams with the pi-delegate tools (pi_run, pi_wait, pi_respond, pi_steer, pi_follow_up, pi_merge, pi_team_*). Use when a task would flood your context (broad codebase investigation), benefits from an independent second opinion or a different model (code review), can run in parallel with your own work, is a self-contained implementation for an isolated git worktree, takes hours (autopilot), or splits into parallel parts for a team.
---

# Delegating to pi sub-agents

pi is a separate coding agent. Each job runs in its own process with its own context window and model and ends with a structured report. You stay the lead: you decide what to delegate, check what comes back, and own the result.

## When to delegate

Delegate when the work is self-contained and one of these holds:

- **It would flood your context**: "find every place that handles X", tracing a call path through many files, reading a large module to answer one question. Use `scout`.
- **A second opinion helps**: review your own changes before you call them done. Use `reviewer`, ideally with a different model than yours (for example `openai/gpt-5.4:high`).
- **It can run in parallel**: start several jobs, keep working, collect results later.
- **It is a well-specified implementation** you would otherwise do step by step: a mechanical refactor, a test suite for an existing module, a fix with a clear reproduction. Use `worker`; it runs in an isolated git worktree.

Do it yourself when the task is small (a few minutes of your own work), needs the user's live input, depends on context you cannot write down, or when you would have to re-read everything pi read to trust the answer.

## Large, long-running projects: stay a lean lead

You are the most capable model here, and also the most expensive, the slowest, and the one whose context is scarce. In a large project, your context filling up and getting compacted is how decisions get lost and the project drifts. Spend your context on judgment, not on bulk:

- **You do:** understand the goal, decide architecture and interfaces, split the work, write briefs, read compressed reports, spot-check claims, decide what to merge.
- **pi does:** reading large parts of the code (`scout`), implementing (`worker`, `worker-hard`, teams), running long test and fix loops, plans (`planner`), reviews (`reviewer`). Their profiles run on cheaper, faster models; never pass a Claude Opus model to pi.
- **Keep the project's state outside your context.** Maintain a short plan and a decision log in the repository (for example `docs/plan.md` and `docs/decisions.md`) and update them at milestones. The team board, autopilot progress logs, and job reports are external memory too. After a compaction or in a new session, re-read those instead of trusting what you remember.
- **Keep what comes back small.** Ask pi for summaries with `path:line`, not file dumps. Use `pi_result` with `detail: "full"` only when you need it.
- **Delegate whole pieces.** One well-briefed job or team task that implements a module is cheaper than many small instructions you supervise turn by turn.

## Profiles

Call `pi_profiles` to see what is available. Built-in profiles:

| Profile    | Use for                                          | Tools                     | Isolation    |
| ---------- | ------------------------------------------------ | ------------------------- | ------------ |
| `scout`    | fast recon, compressed context                   | read-only, bash read-only | none         |
| `reviewer` | independent review with severity-ranked findings | read-only, bash read-only | none         |
| `planner`  | implementation plan grounded in the code         | read-only, bash read-only | none         |
| `worker`   | implementing changes, running checks             | read, bash, edit, write   | git worktree |

Arguments you pass to `pi_run` (model, thinking, tools, isolation, budgets) override the profile. Users can add their own profiles in `~/.pi-delegate/profiles/*.md`; there may also be a `worker-hard` (strong model for difficult changes). Prefer profiles over passing `model`: profiles carry a list of fallback models, so a job still runs when a subscription is out of quota. Use `worker-hard` only for genuinely hard work; `worker` handles the bulk.

## Write a self-contained brief

pi cannot ask open questions while it works, and it has none of your conversation. Write the task the way you would brief a capable contractor who has never seen the project:

```
Goal: <one sentence: what outcome you need>
Context: <relevant paths, symbols, what you already know or ruled out, constraints>
Scope: <what to touch and what not to touch>
Done when: <observable criteria: tests pass, question answered, file:line list produced>
Report: <what you need back: e.g. "each call site with path:line and whether it handles null">
```

Include facts pi would otherwise rediscover (the failing command and its output, the design decision you made). Name the checks to run. For reviews, say what the change is supposed to do and how to see it (for example `git diff main...HEAD`).

## Run, wait, and answer

1. `pi_run` returns a job id at once (or the result, with `wait_s`). Start several jobs before waiting when they are independent.
2. `pi_wait` blocks until the job finishes or pi needs an answer. If it returns "still running", call it again or do other work meanwhile.
3. If pi asks something (`⏸ needs your answer`), answer with `pi_respond`. These questions are usually requests to run a risky command in the user's working copy. Approve only what the task needs; when unsure, ask the user first.
4. Use `pi_steer` to correct a running job ("ignore the legacy/ directory", "the bug is in the parser, not the lexer"). It arrives after pi's current turn; add `interrupt: true` when pi is stuck in a long command or heading the wrong way and must change course now. Use `pi_abort` for jobs that went wrong or are no longer needed.
5. You do not have to poll: when a job or team you started has news (finished, a question, a team completed or stalled, a message for you), you are woken automatically with an "pi-delegate: background work you delegated has news" notification. Handle it as the lead, then return to what the user wants. So after starting long work, tell the user it runs in the background and end your turn instead of waiting.
6. Before you end your turn, abort jobs you no longer need and tell the user which ones keep running.

## Check the result

A report is a claim, not a fact:

- Spot-check findings: open the cited `path:line` and confirm the problem exists before you act on it or repeat it to the user.
- For implementation jobs, look at the diff and run the tests yourself. The result lists the files pi changed as observed from its tool calls; compare them with the report.
- If the report status is `partial` or `blocked`, read `next_steps` and `open_questions`, then decide: answer and `pi_follow_up`, finish the work yourself, or stop.
- `pi_result` with `detail: "full"` shows pi's last message, the activity log, and stderr when something is unclear.

## Worktree jobs and merging

Write-capable jobs (with `edit` or `write`) run in a git worktree on branch `pi-delegate/<job id>` by default, starting from HEAD plus your uncommitted changes. Your working tree is untouched until you merge:

1. Review: the result shows the changed files and a `git diff <base> <branch>` command.
2. Iterate if needed: `pi_follow_up` continues the same pi session in the same worktree ("the test for empty input fails; fix it"). Small fixes you make yourself in the worktree are merged too; you need not commit them.
3. Decide with `pi_merge`:
   - `apply`: patch the changes into the working tree (unstaged) and remove the worktree. On conflicts, resolve the markers in the listed files.
   - `keep_branch`: keep the branch for a manual merge.
   - `discard`: throw the work away.
4. After applying, run the tests in the real working tree.

Use `isolation: "none"` only when the user wants pi to edit the working copy directly; the hook asks the user to confirm.

## Long tasks: autopilot

For work that takes many steps or hours, set `max_rounds` on `pi_run` (and usually `total_timeout_s`, `max_cost_usd`). Whenever pi reports `partial`, the next round starts automatically in the same worktree, with pi's `next_steps` and a progress log the bridge keeps from every report. The chain stops on `done`, `blocked`, two rounds without progress, or a budget. `fresh_context: true` gives every round a clean context that reads the progress log, which holds up better over very long runs.

- Brief it like any job, plus how to split the work into rounds ("one module per round") and what done means overall.
- `pi_wait` on the first job id follows the chain; the result lists every round.
- Jobs run in a background daemon: they keep going when Claude Code closes, and running worktree jobs are committed every 10 minutes. After a crash or reboot, interrupted jobs show `stopped: interrupted`; continue them with `pi_follow_up` (add `max_rounds` to continue in autopilot).
- The user gets a desktop notification when a chain ends.

## Teams

When a goal splits into parallel parts, start a team with `pi_team_create`: members (each a profile and model) take tasks from a shared board, each in its own worktree; finished tasks are merged into the team branch `pi-team/<id>/integration`.

- Design the team like a lead would: 2–4 members with distinct roles (for example two `worker`s and a `reviewer`), tasks that touch different files where possible, `depends_on` for order, `assignee` (member or profile) when a task needs a role. Unassigned tasks go to write-capable members.
- Or pass `plan: true` and let a planner member fill the board.
- Follow with `pi_team_status` and `wait_s`: it returns when tasks finish, members message you, ask questions (answer with `pi_respond`), or the team completes or stalls.
- Steer with `pi_team_tasks` (add, reassign, reopen, cancel, note; a cancelled task's unfinished changes stay out of the team branch) and `pi_team_message` (`wake: true` for idle members).
- Members talk to you and each other with `team_send`, add tasks they discover, and get merge conflicts back to resolve.
- When the team completes, review `git diff <base> pi-team/<id>/integration`, then `pi_team_merge` with `apply`, `keep_branch`, or `discard`.
- Teams are worth it for genuinely parallel work. For a sequential task, one job with autopilot is simpler and cheaper.

## Follow-ups

`pi_follow_up` sends a new instruction to a finished job's session. pi keeps its full context, so a follow-up is cheaper and better than a fresh job for "now also handle X" or "address these review findings". Each follow-up gets a new job id in the same conversation.

## Cost and limits

- Pick the cheapest model that can do the job: fast models for scouting, strong models for reviews and tricky implementations.
- Set `max_turns` or `max_cost_usd` for open-ended tasks; at the budget pi is told to wrap up and report.
- `timeout_s` is a hard stop (default 30 minutes).
- pi's bash runs in an OS sandbox where available: it can write only in the job's directory (nothing in the project for read-only jobs), temp, and package caches, and cannot read secrets such as `.env` files or `~/.ssh`. Some commands (`git push`, `sudo`, publishing) are never allowed. If a job reports "Operation not permitted", that is the sandbox; do not ask pi to work around it.
- Old job records pile up; `pi_cleanup` removes them (dry run first).
