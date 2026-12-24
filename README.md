# pi-delegate

English | [中文](README.zh-CN.md)

A Claude Code plugin that lets Claude delegate work to [pi](https://pi.dev) sub-agents: single jobs, long-running autopilot chains, and teams of agents on a shared task board. Each pi job runs as a separate process with its own context window and model, and ends with a structured report: status, summary, findings with `file:line`, changed files, commands run, test results, open questions, and next steps.

Use it for codebase investigations that would flood Claude's context, independent reviews by a different model, implementation work in an isolated git worktree, tasks that take hours, and work that splits into parallel parts.

```
Claude Code ──MCP──> pi-bridge ──socket──> pi-delegate daemon ──JSONL RPC──> pi --mode rpc   (one per job)
   │                                         │                                └─ claude-bridge.ts: report_result,
   ├─ skill, slash commands                  ├─ jobs, autopilot chains, teams      policy, bash sandbox, team tools
   └─ hooks (permissions, stop reminder)     └─ git worktrees, records (~/.pi-delegate)
```

## Requirements

- macOS or Linux. Windows is not supported.
- [pi](https://pi.dev) 1.8 or later, installed and logged in to at least one provider (`pi` then `/login`). The bridge looks for `~/.pi/agent/bin/pi`, then `pi` on `PATH`, and checks the version on startup.
- Node.js 22.19 or later (pi needs it; the bridge itself runs on Node.js 20+).
- git, for worktree isolation and teams.
- Claude Code with plugin support.

## Install

The repository is its own plugin marketplace. Add it and install the plugin:

```sh
claude plugin marketplace add Ember-Moth/pi-delegate
claude plugin install pi-delegate@pi-delegate
```

Restart Claude Code. To update later:

```sh
claude plugin marketplace update pi-delegate
claude plugin update pi-delegate@pi-delegate
```

To work on the plugin, clone it and use the clone instead: `claude plugin marketplace add ./pi-delegate` installs from the local directory (changes apply after a restart), and `claude --plugin-dir ./pi-delegate` loads it for one session without installing.

## Quick start

Ask Claude in plain language ("have pi review my changes with gpt-5.4", "let pi migrate the tests to vitest in autopilot", "put a team on the API refactor"), or use the slash commands:

| Command                                  | What it does                                                                              |
| ---------------------------------------- | ----------------------------------------------------------------------------------------- |
| `/pi-delegate:delegate [profile] <task>` | Brief pi, wait for the report, verify key claims, and ask before merging worktree changes |
| `/pi-delegate:review [model] [scope]`    | Independent review of the current changes; Claude verifies each serious finding           |
| `/pi-delegate:team <goal>`               | Propose a team and tasks, run it after your approval, and coordinate it to the end        |
| `/pi-delegate:jobs [job id]`             | Job overview, or the full result of one job                                               |
| `/pi-delegate:merge <job id> [action]`   | Review a worktree job's diff and apply, keep, or discard it on approval                   |

The bundled `pi-delegation` skill teaches Claude when delegation pays off, how to write a self-contained brief, when to use autopilot or a team, and how to check and merge results.

## Tools

| Tool                              | Purpose                                                                                                                                         |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `pi_run`                          | Start a job (or an autopilot chain with `max_rounds`). Returns a job id at once, or the result within `wait_s`.                                 |
| `pi_wait`                         | Block until a job (or chain) finishes, pi asks a question, or `timeout_s` passes (default 120 s, maximum 1800 s).                               |
| `pi_result`                       | Return a job's result without waiting. `detail: "full"` adds untruncated details, pi's last message, the activity log, stderr, and token usage. |
| `pi_respond`                      | Answer a pending question from pi (`confirmed`, `value`, or `cancel`), also from team members.                                                  |
| `pi_steer`                        | Send a correction to a running job: after its current turn, or at once with `interrupt: true`.                                                  |
| `pi_follow_up`                    | Continue a finished or interrupted job's session with a new instruction; `max_rounds` continues in autopilot.                                   |
| `pi_merge`                        | Apply, keep as a branch, or discard the worktree changes of an isolated job.                                                                    |
| `pi_abort`                        | Stop a queued or running job (an autopilot chain ends). Whatever pi produced so far is kept.                                                    |
| `pi_jobs`                         | List jobs, newest first, including earlier sessions.                                                                                            |
| `pi_profiles`                     | List available profiles.                                                                                                                        |
| `pi_cleanup`                      | Delete old job records, sessions, progress logs, and finished worktree records (dry run by default).                                            |
| `pi_team_create`                  | Start a team: members with profiles and models, a goal, and tasks (or `plan: true`).                                                            |
| `pi_team_status`                  | Members, task board, messages for you, pending questions, team branch; `wait_s` waits for the next change. Without `team_id`, lists teams.      |
| `pi_team_tasks`                   | Add tasks, or reassign, reopen, cancel, complete, edit, or annotate them.                                                                       |
| `pi_team_message`                 | Message a member or `all`; `wake: true` starts a round for idle members, `interrupt: true` interrupts working ones.                             |
| `pi_team_stop` / `pi_team_resume` | Stop assigning tasks (`now: true` also aborts running work, at once or in a second call); resume later.                                         |
| `pi_team_merge`                   | Apply, keep, or discard the team branch and remove the team's worktrees.                                                                        |

`pi_run` parameters:

| Parameter                   | Default                                                       | Meaning                                                                                                                                                                                                   |
| --------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `task`                      | required                                                      | Complete, self-contained task. pi cannot ask open questions while it works.                                                                                                                               |
| `profile`                   | none                                                          | `scout`, `reviewer`, `planner`, `worker`, or a user profile. Other arguments override it.                                                                                                                 |
| `cwd`                       | project root                                                  | Working directory for pi.                                                                                                                                                                                 |
| `model`                     | profile, else pi's default                                    | pi model pattern, such as `sonnet`, `anthropic/claude-haiku-4-5`, or `openai/gpt-5.4:high`.                                                                                                               |
| `thinking`                  | profile, else model default                                   | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`.                                                                                                                                             |
| `tools`                     | profile, else `read, grep, find, ls`                          | pi tool allowlist.                                                                                                                                                                                        |
| `isolation`                 | profile, else `worktree` for write-capable jobs in a git repo | `worktree` or `none`.                                                                                                                                                                                     |
| `include_uncommitted`       | `true`                                                        | Copy your uncommitted and untracked changes into a new worktree.                                                                                                                                          |
| `system_prompt`             | none                                                          | Extra instructions, appended after the profile's role.                                                                                                                                                    |
| `fork_session`              | none                                                          | Start from a copy of an existing pi session file.                                                                                                                                                         |
| `name`                      | none                                                          | Short label for job lists.                                                                                                                                                                                |
| `timeout_s`                 | profile, else 1800                                            | Hard limit (per round with autopilot; up to 24 h). The job ends as `timed_out`.                                                                                                                           |
| `max_turns`, `max_cost_usd` | profile, else none                                            | Budget (for the whole chain with autopilot). pi is told to wrap up and report, and aborted 3 turns later. Models that report no cost (subscriptions, OAuth) cannot enforce `max_cost_usd`; the job warns. |
| `max_rounds`                | none                                                          | Autopilot: keep starting rounds while pi reports `partial`, up to this many.                                                                                                                              |
| `fresh_context`             | `false`                                                       | Autopilot: every round starts a fresh pi session that reads the progress log.                                                                                                                             |
| `total_timeout_s`           | `timeout_s × max_rounds`                                      | Autopilot: limit for the whole chain (up to 7 days).                                                                                                                                                      |
| `wait_s`                    | 0                                                             | Wait this long for the result before returning.                                                                                                                                                           |

Long waits send MCP progress notifications with the current activity, for example `pi-ab12cd [worker] · running · 1m10s · 6 turns · bash: npm test`.

## Background daemon

Jobs and teams run in a background daemon, not inside Claude Code: closing Claude Code, restarting its MCP servers, or opening several sessions does not stop them. Every session's bridge connects to the same daemon over a unix socket, so any session can check, steer, answer, or merge any job.

- The first tool call starts the daemon. It exits after 15 minutes without jobs, active teams, or connected sessions (`PI_DELEGATE_DAEMON_IDLE_S`).
- When the plugin is updated or `PI_DELEGATE_*` settings change, an idle daemon is replaced automatically; a busy one keeps serving (results carry a note) until its work is done.
- When work finishes or needs Claude, Claude is woken automatically (see [Claude Code hooks](#claude-code-hooks)).
- Running worktree jobs are committed every 10 minutes (`PI_DELEGATE_CHECKPOINT_MIN`), and every autopilot round ends with a commit.
- After a crash or reboot, jobs that were running are marked `interrupted` and their worktree work is committed; continue them with `pi_follow_up`. Teams that were working are paused, and stopped ones stay stopped; continue with `pi_team_resume`.
- While work runs, macOS is kept from idle sleep (`caffeinate -i`; closing the lid still sleeps). Long jobs, chains, and teams send desktop notifications when they finish or need you.
- The socket and its client token (`~/.pi-delegate/daemon.token`) are readable only by you, and pi's sandbox cannot read the token.
- `PI_DELEGATE_DAEMON=0` runs jobs inside the bridge instead; they then stop with the Claude Code session.

## Long tasks: autopilot

With `max_rounds`, a job becomes a chain of rounds. Whenever pi reports `partial`, the next round starts in the same worktree, with pi's `next_steps` and the conversation's progress log (written by the bridge from every report, outside the repository). The chain ends when pi reports `done` or `blocked`, after two rounds without progress (no new commits, no change in `next_steps`), at `max_rounds`, or at a budget (`total_timeout_s`, `max_cost_usd`, `max_turns` count for the whole chain).

By default, rounds continue pi's session (pi compacts its context when it fills up). `fresh_context: true` starts every round in a new session that reads the progress log, which drifts less over very long runs. `pi_wait` and `pi_result` on any round follow the chain to its latest round and list all rounds.

## Teams

`pi_team_create` starts members, each with a profile, model, and its own worktree on branch `pi-team/<id>/<member>`, working toward one goal on a shared task board:

- **Scheduling.** Idle members take the next task whose dependencies are done: tasks assigned to them, then to their profile, then (write-capable members only) unassigned ones. Each task runs as a job that continues the member's own pi session.
- **Integration.** Before each task, the member's branch is brought up to date with the team branch `pi-team/<id>/integration`; after it, the member's work is committed and merged into the team branch, so later tasks build on earlier ones. When the merge conflicts, the task goes back to the member, who resolves the conflict on the next attempt. Work with unresolved conflicts is never merged: the task goes back with the files listed, and that counts as an attempt. After `max_attempts` (default 3) a task is blocked; if a conflict of it is still open when the member moves on to another task, its changes are set aside as for a cancelled task.
- **Cancelling.** Cancelling a task with `pi_team_tasks` stops the member working on it. Its unfinished changes do not reach the team branch: before the member's next round they are set aside as a commit, named in the task's notes, which git keeps until it prunes unreachable commits (two weeks by default). The same happens when you give the task to another member. Reopen it for the same member before that round, and the member continues where it was.
- **Members' tools.** `team_board` (goal, members, tasks, messages), `team_add_task` (work they discover), `team_note` (information on a task), and `team_send` (message the lead, a member, or all). They call the daemon over its socket with a per-member token.
- **The lead's tools.** `pi_team_status` (with `wait_s`) returns when a task finishes, a member messages you or asks a question, or the team completes or stalls. `pi_team_tasks` and `pi_team_message` steer the team, `pi_team_stop` and `pi_team_resume` pause it, and `pi_team_merge` applies, keeps, or discards the team branch and removes the worktrees.
- **Planning.** `plan: true` gives one member (`planner`, default the first) a task to break the goal into tasks.
- **Limits.** `task_timeout_s` (default 1 h), `total_timeout_s` (default 8 h), `max_cost_usd`, and at most 200 tasks per team.

## Profiles

| Profile    | Use for                                      | Tools                                   | Isolation | Limits            |
| ---------- | -------------------------------------------- | --------------------------------------- | --------- | ----------------- |
| `scout`    | fast recon, compressed context               | read, grep, find, ls, read-only bash    | none      | 15 min, 40 turns  |
| `reviewer` | independent review, severity-ranked findings | read, grep, find, ls, read-only bash    | none      | 25 min, 80 turns  |
| `planner`  | implementation plan grounded in the code     | read, grep, find, ls, read-only bash    | none      | 25 min, 60 turns  |
| `worker`   | implement changes and run the checks         | read, bash, edit, write, grep, find, ls | worktree  | 60 min, 150 turns |

Built-in profiles do not pin a model, so they use pi's default. Override them, or add your own, in `~/.pi-delegate/profiles/<name>.md`; a user profile with a built-in name replaces it:

```markdown
---

description: Review with a strong model from another vendor
model: openai/gpt-5.4
thinking: high
tools: [read, grep, find, ls, bash]
timeout_s: 1500
max_cost_usd: 2
---

You are a senior reviewer focused on concurrency and error handling. ...
```

Fields: `name` (defaults to the file name), `description`, `extends` (build on another profile; the body is appended to its prompt), `model` (one model or a list of fallbacks), `thinking`, `tools`, `extensions` (pi extensions the profile needs, see [Your pi extensions](#your-pi-extensions)), `isolation`, `timeout_s`, `max_turns`, `max_cost_usd`. The body is the role prompt. Project profiles in `<repo>/.pi-delegate/profiles/` load only with `PI_DELEGATE_PROJECT_PROFILES=1`, because they would let repository content choose tools and prompts.

## Choosing models

pi-delegate does not choose models itself; profiles do. A user profile can change a built-in profile's model in three lines with `extends`, and `model` can be a list: the first is preferred, the rest are fallbacks.

```markdown
---

extends: worker
model: [openai-codex/gpt-6.1-terra, openai/gpt-6.1-terra, anthropic/claude-haiku-5-5]
---
```

- **Fallback.** When a job fails because its model is unavailable before it did any work (an expired sign-in, a subscription usage limit, a rate limit, an authentication error, an unknown model), it is retried on the next model of the list automatically. The retry shows `retry of pi-… with <model>: <model> was unavailable (…)`, and waiting on the first job follows it. A model that failed this way is skipped for 30 minutes. Team members move down their list the same way, without spending an attempt on the task.
- **The `default` profile** (in `~/.pi-delegate/profiles/default.md`) sets the models for jobs that name no profile, and for team members without a profile. Without it, such jobs use pi's own default model (`defaultModel` in `~/.pi/agent/settings.json`), which may be expensive.
- **A typical setup** keeps the lead (Claude) for judgment and puts the volume on cheaper models: `scout` on the smallest model, `worker` on a mid-tier model, `worker-hard`, `reviewer`, and `planner` on strong models from another family, with subscription models (ChatGPT, Kimi, GLM, Qwen plans) first and a pay-per-use model last. `pi_profiles` shows each profile's model list.
- Models come from pi: sign in or add keys with `pi auth login <provider>` (see pi's `docs/providers.md` and `docs/subscriptions.md`), or add OpenAI-, Anthropic-, or Google-compatible endpoints in `~/.pi/agent/models.json`.

## Worktree isolation and merging

A job that can edit files (`edit` or `write` in its tools) runs in a git worktree by default:

1. The bridge creates branch `pi-delegate/<job id>` in `~/.pi-delegate/worktrees/`, from HEAD plus a snapshot commit of your uncommitted and untracked changes (unless `include_uncommitted: false`), and checks out submodules.
2. Ignored dependency directories such as `node_modules` and `.venv` are provided as copy-on-write clones (APFS clonefile on macOS, reflinks on Linux): tests can run, and installs in the worktree never touch your copy. Where the file system cannot clone, they are left out and pi has to install them. `PI_DELEGATE_WORKTREE_DEPS=link` symlinks them instead, which is fast but shares them with your repository.
3. pi works there; your working tree is untouched. When the job ends, its changes are committed on the branch, and the result lists the changed files and the `git diff` command to review them.
4. `pi_follow_up` and autopilot rounds continue in the same worktree.
5. `pi_merge` finishes the conversation:
   - `apply` patches the changes into your working tree, unstaged, and removes the worktree and branch. When a clean patch is not possible it falls back to a 3-way merge; on conflicts the branch is kept and the files get conflict markers.
   - `keep_branch` removes the worktree directory and keeps the branch for a manual merge.
   - `discard` deletes both.

   Edits and commits you made in the worktree after the job ended are committed and included in `apply` and `keep_branch`. The same goes for the integration worktree of a team and `pi_team_merge`.

Your own uncommitted changes are part of the snapshot, not of the diff, so applying the result never duplicates them. Outside a git repository, write-capable jobs change files in place (the result says so); set `PI_DELEGATE_WRITE_ISOLATION=require` to refuse those instead. Git LFS files are checked out when `git-lfs` is installed. Worktree creation and merges are serialized per repository.

## Talking to a running job

- **Questions from pi.** When pi's policy needs approval (see below) or a pi extension opens a dialog, the job shows `⏸ needs your answer` and `pi_wait` returns right away. Claude answers with `pi_respond`. Unanswered questions are cancelled after 10 minutes (`PI_DELEGATE_UI_TIMEOUT_S`); `PI_DELEGATE_UI_MODE=cancel` cancels them immediately.
- **Steering.** `pi_steer` queues a message that pi reads after its current turn. With `interrupt: true`, pi's current step (including a long-running command) is aborted and pi continues with the message right away; the job keeps running.
- **Follow-ups.** `pi_follow_up` resumes a finished or interrupted job's pi session (`pi --session <file>`) with a new instruction, as a new job id in the same conversation.

## Tool policy and sandbox

Two layers protect your machine from a delegated job's mistakes:

- **OS sandbox for bash** (macOS Seatbelt, Linux bubblewrap), enforced by the kernel whatever a command looks like. Commands can write only in the job's directory (the worktree, or cwd for write jobs in place; nothing in the project for read-only jobs), its git directories, the temp directory, and package-manager caches. They cannot read `~/.ssh`, `~/.aws`, `.env` files, similar secrets, or the daemon's token. The network stays open. The sandbox is probed at startup; when it cannot be used (for example bubblewrap is missing), the job notes it and only the filter below applies. `PI_DELEGATE_SANDBOX=off` disables it.
- **Command and path filter**, which checks every tool call before it runs and explains refusals to pi so it can adapt:

| Situation                              | Rule                                                                                                                                                                                                     |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Any job                                | `sudo`, `git push`, publishing packages, deleting `/` or home, `curl … \| sh`, and writing to disk devices are blocked.                                                                                  |
| Any job                                | Reading or writing `.env` files, private keys, and credential files is blocked, including through bash. Template files such as `.env.example` are allowed. Disable with `PI_DELEGATE_PROTECT_SECRETS=0`. |
| Any job                                | `write` and `edit` are limited to the job's directory and the temp directory; `.git` internals are off limits. Symlinks cannot be used to escape.                                                        |
| Read-only jobs (no `edit`/`write`)     | bash may only run commands that do not change files: no redirects into files, `rm`, `mv`, `sed -i`, mutating git commands, or dependency installs.                                                       |
| Write jobs without a worktree          | Commands that change git state (`reset`, `checkout`, `stash`, `commit`, ...) and recursive deletes ask the lead first, through `pi_respond`.                                                             |
| Write jobs in a worktree, team members | Everything else is allowed.                                                                                                                                                                              |

The rule for secrets also covers pi's `grep`, which runs outside the sandbox: searching such a file by path or glob is blocked, and a search over a directory works but leaves out lines from such files and says so. `find` and `ls` may still show their names.

Blocked calls appear as warnings in the result, and pi is told not to work around them. The filter alone is a guardrail, not a boundary (commands can be obfuscated); the sandbox is what enforces writes. For fully untrusted work, run pi in a container (see pi's `docs/containerization.md`).

## Your pi extensions

Delegated pi starts with `--no-extensions`: your global pi extensions do not load, so their hooks cannot change a job behind the policy's back, and every job runs in the same predictable environment. Only pi-delegate's own extension loads. To use some of yours, list them in `PI_DELEGATE_PI_EXTENSIONS` (comma-separated paths or `builtin:<name>`, or `all`), or in a profile's `extensions` field. Their tools are still available only when named in `tools`.

## Claude Code hooks

- **Wake-up (PostToolUse, `asyncRewake`)**: after Claude starts, waits on, answers, or steers a job, or creates or checks a team, a background hook keeps watching it and wakes Claude when there is news Claude has not seen: the job or autopilot chain finished, pi asks a question, or the team completed, stalled, blocked a task, or messaged the lead. Claude gets the result as an automatic notification and handles it, so it does not have to poll; you see a one-line notice in the terminal. If Claude already received the news through a tool result (for example a `pi_wait` that was running), it is not woken. Each session has one watcher per job or team. Watchers need the daemon, stop after 24 hours (`PI_DELEGATE_REWAKE_TIMEOUT_S`), and stay off in unattended runs (`claude -p`); `PI_DELEGATE_REWAKE=0` disables them.
- **PreToolUse**: allows the read-only status tools (`pi_wait`, `pi_result`, `pi_jobs`, `pi_profiles`, `pi_team_status`) without a permission prompt. It asks you before a job may edit files without worktree isolation, and before Claude approves a request from pi (`pi_respond` with `confirmed: true`). Set `PI_DELEGATE_AUTO_ALLOW=safe` to also allow read-only and isolated jobs, steering, aborts, and team coordination, or `off` to allow nothing automatically. Everything else goes through Claude Code's normal permission rules.
- **Stop**: when Claude ends its turn while jobs or teams it started in this session are still running, waiting for an answer, completed with unmerged work, or carrying new messages for it, Claude is reminded once per job (or team) and situation.

## How a job runs

1. The daemon prepares the worktree (if isolated) and starts `pi --mode rpc --no-extensions` with pi-delegate's extension, the tool allowlist, the policy, and a system-prompt addendum. The addendum tells pi that it reports to another agent, how its environment is restricted, and that it must finish by calling `report_result`, followed by the profile's role and your instructions.
2. It sends the task and follows pi's event stream to track turns, tool calls, cost, the current activity, and questions.
3. If pi tries to finish without calling `report_result`, the extension reminds it, at most twice per run. If pi still does not report, the result falls back to its last message and carries a warning.
4. When pi settles, the daemon collects session statistics, shuts pi down, commits worktree changes, appends to the progress log, and starts the next autopilot round or updates the team.

A job ends in one of these states: `succeeded`, `failed` (provider error, crash, or startup failure, with the error and stderr), `aborted`, or `timed_out`. For jobs without a worktree, the result also lists the files pi wrote or edited, as observed from its tool calls, and flags any that are missing from its report.

## Cleanup

Job records, pi sessions, progress logs, and worktree records accumulate in `~/.pi-delegate`. `pi_cleanup` deletes those of jobs that finished more than `older_than_days` (default 14) ago. It is a dry run unless you pass `dry_run: false`. It never touches running jobs, active worktrees, or jobs whose worktree is still active, and it deletes branches kept with `keep_branch` only with `delete_kept_branches: true`.

## Credentials

Claude Code passes its environment to MCP servers, including variables such as `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`. pi-delegate removes `ANTHROPIC_*`, `CLAUDECODE`, `CLAUDE_CODE_*`, and `CLAUDE_PLUGIN_*` before starting pi, so pi uses the credentials in `~/.pi/agent/auth.json`. Change the list with `PI_DELEGATE_SCRUB_ENV`.

pi runs in RPC mode, where it cannot ask about project trust. Project-local `.pi` resources load only if you trusted the project before (`/trust` in pi) or set `defaultProjectTrust` to `"always"`. `AGENTS.md` and `CLAUDE.md` files always load.

## Configuration

Set these environment variables where Claude Code starts, or in the `env` block of `~/.claude/settings.json`. The daemon takes them from the session that starts it; changed settings take effect when it next restarts (automatically once it is idle).

| Variable                         | Default                                                | Meaning                                                                                                              |
| -------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `PI_DELEGATE_PI_BIN`             | `~/.pi/agent/bin/pi`, then `pi`                        | pi executable                                                                                                        |
| `PI_DELEGATE_HOME`               | `~/.pi-delegate`                                       | Job records, sessions, worktrees, teams, profiles, logs, daemon socket                                               |
| `PI_DELEGATE_DAEMON`             | `1`                                                    | Run jobs in the shared background daemon; `0` runs them inside the bridge                                            |
| `PI_DELEGATE_DAEMON_IDLE_S`      | `900`                                                  | The daemon exits after this long without work or sessions                                                            |
| `PI_DELEGATE_MAX_JOBS`           | `4`                                                    | Jobs running at once (team members included); more wait in a queue                                                   |
| `PI_DELEGATE_DEFAULT_MODEL`      | pi's default                                           | Model for jobs without `model` or a profile model                                                                    |
| `PI_DELEGATE_DEFAULT_TOOLS`      | `read,grep,find,ls`                                    | Tools for jobs without `tools` or a profile                                                                          |
| `PI_DELEGATE_TIMEOUT_S`          | `1800`                                                 | Default `timeout_s`                                                                                                  |
| `PI_DELEGATE_CHECKPOINT_MIN`     | `10`                                                   | Commit running worktree jobs this often; `0` disables                                                                |
| `PI_DELEGATE_NOTIFY`             | `1`                                                    | Desktop notifications for finished long jobs, chains, and team events                                                |
| `PI_DELEGATE_NOTIFY_AFTER_S`     | `120`                                                  | Notify only about single jobs that ran at least this long                                                            |
| `PI_DELEGATE_KEEP_AWAKE`         | `1`                                                    | Prevent idle sleep on macOS while jobs run                                                                           |
| `PI_DELEGATE_WRITE_ISOLATION`    | `prefer`                                               | `prefer`: worktree for write jobs in a repo; `require`: refuse unisolated write jobs; `off`: isolate only when asked |
| `PI_DELEGATE_WORKTREE_DEPS`      | `clone`                                                | How dependency directories reach worktrees: `clone` (copy-on-write), `link` (shared symlink), `none`                 |
| `PI_DELEGATE_WORKTREE_DEP_DIRS`  | `node_modules,.venv,venv`                              | Ignored directories provided to new worktrees                                                                        |
| `PI_DELEGATE_SANDBOX`            | `auto`                                                 | Run pi's bash in an OS sandbox when available; `off` disables it                                                     |
| `PI_DELEGATE_PI_EXTENSIONS`      | `none`                                                 | Your pi extensions to load: `none`, `all`, or a comma-separated list                                                 |
| `PI_DELEGATE_UI_MODE`            | `lead`                                                 | `lead`: pi's questions wait for `pi_respond`; `cancel`: cancel them at once                                          |
| `PI_DELEGATE_UI_TIMEOUT_S`       | `600`                                                  | Unanswered questions are cancelled after this long                                                                   |
| `PI_DELEGATE_PROTECT_SECRETS`    | `1`                                                    | Block access to `.env` files, keys, and credential files                                                             |
| `PI_DELEGATE_PROJECT_PROFILES`   | `0`                                                    | Load profiles from `<repo>/.pi-delegate/profiles`                                                                    |
| `PI_DELEGATE_AUTO_ALLOW`         | `status`                                               | Hook auto-allow level: `off`, `status`, or `safe`                                                                    |
| `PI_DELEGATE_SCRUB_ENV`          | `ANTHROPIC_*,CLAUDECODE,CLAUDE_CODE_*,CLAUDE_PLUGIN_*` | Variables removed before starting pi; empty keeps everything                                                         |
| `PI_DELEGATE_NODE`               | auto-detected                                          | Node.js binary for the bridge and hooks                                                                              |
| `PI_DELEGATE_STARTUP_TIMEOUT_MS` | `90000`                                                | Time pi may take to start                                                                                            |
| `PI_DELEGATE_STOP_GRACE_MS`      | `5000`                                                 | Time pi gets for an orderly shutdown                                                                                 |

## Files

```
~/.pi-delegate/
├── daemon.sock, daemon.token  daemon socket and its client token (yours only)
├── daemon.log, bridge.log     daemon and bridge logs
├── profiles/                  your profiles (override built-ins)
├── sessions/                  pi session files (resume with pi_follow_up)
├── threads/<id>/progress.md   progress log of a conversation (autopilot memory)
├── teams/<id>/team.json       team: members, tasks, messages, events
├── worktrees/
│   ├── <repo>-<id>/           worktree of a job conversation or team member
│   ├── <id>.json              its record: branch, base, status, changes
│   └── .locks/                per-repository locks
├── hook-state/                which reminders the Stop hook already gave
└── jobs/<id>/
    ├── job.json               spec, state, report, usage, activity, pending questions
    ├── events.jsonl           pi's event stream, without streaming deltas
    ├── stderr.log             pi's stderr
    └── system.md              the system-prompt addendum pi received
```

Delegated sessions are kept in their own directory, so they do not appear in pi's `/resume` list.

## Development

Uses [pnpm](https://pnpm.io) and [Biome](https://biomejs.dev).

```sh
pnpm install
pnpm typecheck        # TypeScript, including the pi extension and hooks
pnpm lint             # Biome: lint, formatting, import order
pnpm format           # apply Biome fixes
pnpm test             # build, then integration tests (fake pi, real git, real daemon and sandbox) and unit tests
pnpm check            # typecheck + lint + test
pnpm test:e2e         # real pi and a real model (costs money); PI_DELEGATE_E2E_MODEL picks the model
```

`pnpm build` bundles the bridge (which is also the daemon, with `--daemon`) and the hooks into `dist/` as single files with no runtime dependencies. `dist/` is committed so the plugin works without an install step.

| Path                             | Contents                                                                                                                                    |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/bridge/`                    | MCP bridge, daemon and its client, service (all tools), jobs, autopilot, teams, pi RPC client, profiles, git worktrees, cleanup, formatting |
| `src/hooks/`                     | PreToolUse and Stop hooks                                                                                                                   |
| `pi/extensions/`                 | pi extension: `report_result`, the reminder, the tool policy, the bash sandbox, and team tools                                              |
| `profiles/`                      | built-in profiles                                                                                                                           |
| `skills/`, `commands/`, `hooks/` | Claude Code skill, slash commands, and hook configuration                                                                                   |
| `mcp/node.sh`                    | Launcher that finds a usable Node.js                                                                                                        |
| `test/fixtures/fake-pi.mjs`      | Scripted stand-in for `pi --mode rpc`, including a fake team member                                                                         |

The Linux sandbox (bubblewrap) is implemented but has only been tested on macOS so far; it is probed before use and falls back to the filter when it does not work.

## License

[MIT](LICENSE)
