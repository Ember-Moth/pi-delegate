---

description: Get an independent review of the current changes from a pi reviewer
argument-hint: "[model] [scope, e.g. staged | main...HEAD | path]"
allowed-tools: mcp__plugin_pi-delegate_pi__pi_run, mcp__plugin_pi-delegate_pi__pi_wait, mcp__plugin_pi-delegate_pi__pi_result, Bash(git status:_), Bash(git diff:_), Bash(git log:*), Read, Grep, Glob
---

Get an independent code review of the current changes from pi. Arguments: $ARGUMENTS

1. Work out the scope. If the arguments name one (staged, a range such as `main...HEAD`, or paths), use it. Otherwise use `git status` and `git diff --stat` to choose: uncommitted changes if there are any, else the current branch against its base.
2. If the arguments include a model pattern (for example `openai/gpt-5.4:high`), pass it as `model`. Otherwise prefer a model from a different family than yours when one is available.
3. Start `pi_run` with profile `reviewer`. In the task, state what the change is supposed to do (from this conversation and the commit messages), the exact git command that shows the diff, and any areas you are unsure about. Ask for severity-ranked findings with `path:line`.
4. `pi_wait` for the result.
5. Verify every critical and high finding (and a sample of the rest) by reading the code. Present a short table: finding, severity, verdict (confirmed / false positive / unsure), and a one-line reason.
6. Propose fixes for the confirmed findings, but do not change code until I agree.
