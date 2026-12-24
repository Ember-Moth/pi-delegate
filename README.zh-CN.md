# pi-delegate

[English](README.md) | 中文

一个 Claude Code 插件，让 Claude 把工作交给 [pi](https://pi.dev) 子 agent：单个任务、长时间运行的自动续跑链，以及在共享任务板上协作的 agent 团队。每个 pi 任务是一个独立进程，有自己的上下文窗口和模型，结束时交回一份结构化报告：状态、摘要、带 `file:line` 的发现、改动的文件、执行过的命令、测试结果、待确认问题和后续步骤。

适合的场景：会撑爆 Claude 上下文的代码库调研、用另一个模型做独立审查、在隔离的 git worktree 里实现改动、要跑几个小时的任务、能拆成并行部分的工作。

```
Claude Code ──MCP──> pi-bridge ──socket──> pi-delegate 守护进程 ──JSONL RPC──> pi --mode rpc   （每个任务一个）
   │                                         │                                  └─ claude-bridge.ts：report_result、
   ├─ skill、斜杠命令                         ├─ 任务、自动续跑链、团队                  策略、bash 沙箱、团队工具
   └─ hooks（权限、结束提醒）                  └─ git worktree、记录（~/.pi-delegate）
```

## 环境要求

- macOS 或 Linux，不支持 Windows。
- [pi](https://pi.dev) 1.8 或更新版本，已安装并登录至少一个模型服务商（运行 `pi` 后执行 `/login`）。bridge 依次查找 `~/.pi/agent/bin/pi` 和 `PATH` 里的 `pi`，并在启动时检查版本。
- Node.js 22.19 或更新版本（pi 需要；bridge 本身 Node.js 20 以上即可）。
- git，用于 worktree 隔离和团队模式。
- 支持插件的 Claude Code。

## 安装

这个仓库本身就是一个插件 marketplace。添加它，然后安装插件：

```sh
claude plugin marketplace add Ember-Moth/pi-delegate
claude plugin install pi-delegate@pi-delegate
```

重启 Claude Code。之后更新：

```sh
claude plugin marketplace update pi-delegate
claude plugin update pi-delegate@pi-delegate
```

要修改插件，就克隆下来用本地副本：`claude plugin marketplace add ./pi-delegate` 从本地目录安装（改动在重启后生效），`claude --plugin-dir ./pi-delegate` 则不安装、只在一个会话里加载。

## 快速上手

直接用自然语言告诉 Claude（"让 pi 用 gpt-5.4 审查我的改动"、"让 pi 用自动续跑把测试迁移到 vitest"、"派一个团队做 API 重构"），或者用斜杠命令：

| 命令                                     | 作用                                                               |
| ---------------------------------------- | ------------------------------------------------------------------ |
| `/pi-delegate:delegate [profile] <task>` | 给 pi 写任务说明、等报告、核实关键结论，合并 worktree 改动前先问你 |
| `/pi-delegate:review [model] [scope]`    | 对当前改动做独立审查，Claude 逐条核实严重问题                      |
| `/pi-delegate:team <goal>`               | 提出团队和任务方案，经你同意后启动，并协调到结束                   |
| `/pi-delegate:jobs [job id]`             | 任务总览，或某个任务的完整结果                                     |
| `/pi-delegate:merge <job id> [action]`   | 审阅 worktree 任务的 diff，经你同意后应用、保留或丢弃              |

插件自带的 `pi-delegation` skill 教 Claude 什么时候值得委派、怎么写自成一体的任务说明、什么时候用自动续跑或团队、怎么核对和合并结果。

## 工具

| 工具                              | 用途                                                                                                       |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `pi_run`                          | 启动任务（设置 `max_rounds` 则是自动续跑链）。立刻返回任务 ID，或在 `wait_s` 内返回结果。                  |
| `pi_wait`                         | 阻塞到任务（或续跑链）完成、pi 提问或 `timeout_s` 到期（默认 120 秒，最长 1800 秒）。                      |
| `pi_result`                       | 不等待，直接返回结果。`detail: "full"` 会附上完整详情、pi 的最后一条消息、活动记录、stderr 和 token 用量。 |
| `pi_respond`                      | 回答 pi 的待处理问题（`confirmed`、`value` 或 `cancel`），团队成员的问题也一样。                           |
| `pi_steer`                        | 给运行中的任务发纠正：默认在当前这一轮结束后送达，`interrupt: true` 则立即送达。                           |
| `pi_follow_up`                    | 在已完成或被中断任务的会话上继续下达新指令；带上 `max_rounds` 就以自动续跑继续。                           |
| `pi_merge`                        | 对隔离任务的 worktree 改动执行应用、保留为分支或丢弃。                                                     |
| `pi_abort`                        | 停止排队中或运行中的任务（续跑链随之结束），已产出的内容保留。                                             |
| `pi_jobs`                         | 列出任务（最新的在前），包括之前会话的任务。                                                               |
| `pi_profiles`                     | 列出可用的角色模板。                                                                                       |
| `pi_cleanup`                      | 删除旧的任务记录、会话、进度日志和已结束的 worktree 记录（默认只预演）。                                   |
| `pi_team_create`                  | 启动团队：成员（各自的模板和模型）、目标，以及任务（或 `plan: true`）。                                    |
| `pi_team_status`                  | 成员、任务板、给你的消息、待回答问题、团队分支；`wait_s` 会等到下一次变化。不传 `team_id` 时列出所有团队。 |
| `pi_team_tasks`                   | 添加任务，或重新分配、重新打开、取消、标记完成、修改、加备注。                                             |
| `pi_team_message`                 | 给某个成员或 `all` 发消息；`wake: true` 让空闲成员立刻开一轮来处理，`interrupt: true` 打断正在工作的成员。 |
| `pi_team_stop` / `pi_team_resume` | 停止分配任务（`now: true` 同时中止正在进行的工作）；之后可恢复。                                           |
| `pi_team_merge`                   | 对团队分支执行应用、保留或丢弃，并删除团队的 worktree。                                                    |

`pi_run` 参数：

| 参数                        | 默认值                                        | 含义                                                                                                                                                 |
| --------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `task`                      | 必填                                          | 完整、自成一体的任务。pi 工作时无法提开放性问题。                                                                                                    |
| `profile`                   | 无                                            | `scout`、`reviewer`、`planner`、`worker` 或自定义模板。其他参数会覆盖模板。                                                                          |
| `cwd`                       | 项目根目录                                    | pi 的工作目录。                                                                                                                                      |
| `model`                     | 模板，否则 pi 的默认模型                      | pi 模型匹配串，比如 `sonnet`、`anthropic/claude-haiku-4-5`、`openai/gpt-5.4:high`。                                                                  |
| `thinking`                  | 模板，否则模型默认                            | `off`、`minimal`、`low`、`medium`、`high`、`xhigh` 或 `max`。                                                                                        |
| `tools`                     | 模板，否则 `read, grep, find, ls`             | pi 的工具白名单。                                                                                                                                    |
| `isolation`                 | 模板，否则：git 仓库里的可写任务用 `worktree` | `worktree` 或 `none`。                                                                                                                               |
| `include_uncommitted`       | `true`                                        | 把你未提交和未跟踪的改动带进新 worktree。                                                                                                            |
| `system_prompt`             | 无                                            | 追加的指令，放在模板角色提示之后。                                                                                                                   |
| `fork_session`              | 无                                            | 从一个已有 pi 会话文件的副本开始。                                                                                                                   |
| `name`                      | 无                                            | 任务列表里显示的短名称。                                                                                                                             |
| `timeout_s`                 | 模板，否则 1800                               | 硬性时限（自动续跑时是每轮的时限，最长 24 小时），到期后任务状态为 `timed_out`。                                                                     |
| `max_turns`、`max_cost_usd` | 模板，否则无                                  | 预算（自动续跑时按整条链计算）。到达后要求 pi 收尾并汇报，3 轮内不收尾则中止。不报费用的模型（订阅、OAuth）无法执行 `max_cost_usd`，任务会给出警告。 |
| `max_rounds`                | 无                                            | 自动续跑：pi 报告 `partial` 时自动开下一轮，最多这么多轮。                                                                                           |
| `fresh_context`             | `false`                                       | 自动续跑：每一轮都开一个新的 pi 会话，靠进度日志延续。                                                                                               |
| `total_timeout_s`           | `timeout_s × max_rounds`                      | 自动续跑：整条链的时限（最长 7 天）。                                                                                                                |
| `wait_s`                    | 0                                             | 返回前最多等待结果的秒数。                                                                                                                           |

长时间等待时会发送 MCP 进度通知，内容是当前动作，例如 `pi-ab12cd [worker] · running · 1m10s · 6 turns · bash: npm test`。

## 后台守护进程

任务和团队在后台守护进程里运行，不在 Claude Code 里面：关掉 Claude Code、重启它的 MCP 服务器、同时开多个会话，都不会让任务停下。每个会话的 bridge 都通过 unix socket 连到同一个守护进程，所以任何一个会话都能查看、纠偏、回答或合并任何任务。

- 第一次调用工具时启动守护进程。连续 15 分钟没有任务、没有活跃团队、没有会话连接时自动退出（`PI_DELEGATE_DAEMON_IDLE_S`）。
- 插件更新或 `PI_DELEGATE_*` 设置变化时，空闲的守护进程会自动替换；忙碌的会继续服务（结果里会附一条说明），等手头的工作做完再换。
- 工作完成或需要 Claude 处理时，会自动唤醒 Claude（见 [Claude Code hooks](#claude-code-hooks)）。
- 正在运行的 worktree 任务每 10 分钟自动提交一次存档（`PI_DELEGATE_CHECKPOINT_MIN`），每一轮自动续跑结束时也会提交。
- 崩溃或重启之后，原本在运行的任务会标记为 `interrupted`，它们 worktree 里的工作会被提交，用 `pi_follow_up` 接着做；原本在工作的团队会暂停，用 `pi_team_resume` 继续。
- 有任务在跑时，macOS 不会进入闲置睡眠（`caffeinate -i`；合盖仍会睡眠）。长任务、续跑链和团队在完成或需要你处理时会发桌面通知。
- socket 和它的客户端令牌（`~/.pi-delegate/daemon.token`）只有你能读，pi 的沙箱读不到这个令牌。
- `PI_DELEGATE_DAEMON=0` 改为在 bridge 进程内运行任务，此时任务会随 Claude Code 会话结束而停止。

## 长任务：自动续跑

设置 `max_rounds` 后，一个任务变成一条由多轮组成的链。每当 pi 报告 `partial`，下一轮就在同一个 worktree 里自动开始，并带上 pi 给出的 `next_steps` 和这段对话的进度日志（bridge 根据每份报告写入，放在仓库之外）。以下情况链会结束：pi 报告 `done` 或 `blocked`；连续两轮没有进展（没有新提交，`next_steps` 也没变）；达到 `max_rounds`；触及预算（`total_timeout_s`、`max_cost_usd`、`max_turns` 都按整条链计算）。

默认情况下，各轮延续 pi 的同一个会话（上下文满了 pi 会自动压缩）。`fresh_context: true` 让每一轮都开新会话并读取进度日志，超长任务下偏移更少。对链中任意一轮调用 `pi_wait` 和 `pi_result`，都会跟到最新一轮并列出所有轮次。

## 团队

`pi_team_create` 启动一组成员，每个成员有自己的模板、模型和 worktree（分支 `pi-team/<id>/<member>`），在共享任务板上朝同一个目标工作：

- **调度**：空闲成员领取下一个依赖已完成的任务，优先顺序是：指派给自己的、指派给自己模板的，然后（仅限可写成员）未指派的。每个任务作为一个任务运行，延续该成员自己的 pi 会话。
- **整合**：每个任务开始前，成员的分支先同步团队分支 `pi-team/<id>/integration`；任务结束后，成员的工作被提交并合并进团队分支，后面的任务就能基于前面的成果。合并冲突时任务退回给该成员，由它在下次尝试时解决冲突。没解决完冲突的工作不会被合并：任务会附上文件清单退回，并计为一次尝试。超过 `max_attempts`（默认 3）次后任务标记为 blocked；如果成员转去做别的任务时它的冲突仍未解决，它的改动会像取消的任务那样另存为提交。
- **取消**：用 `pi_team_tasks` 取消任务会停下正在做它的成员。没做完的改动不会进入团队分支：在该成员下一轮开始前，它们被另存为一个提交，提交号写在任务备注里，git 清理不可达提交（默认两周）之前都能找回。把任务改派给别的成员时也一样。如果在那一轮之前为同一成员重新打开任务，它会接着原来的进度做。
- **成员的工具**：`team_board`（目标、成员、任务、消息）、`team_add_task`（补充发现的工作）、`team_note`（在任务上留信息）、`team_send`（给负责人、某个成员或所有人发消息）。它们通过 socket 调用守护进程，每个成员有独立令牌。
- **负责人的工具**：`pi_team_status`（配合 `wait_s`）会在任务完成、成员发消息或提问、团队完成或卡住时返回。`pi_team_tasks` 和 `pi_team_message` 用来调度团队，`pi_team_stop` 和 `pi_team_resume` 用来暂停和恢复，`pi_team_merge` 对团队分支执行应用、保留或丢弃，并删除 worktree。
- **规划**：`plan: true` 会给一名成员（`planner`，默认第一个）一个任务，让它把目标拆成任务。
- **限制**：`task_timeout_s`（默认 1 小时）、`total_timeout_s`（默认 8 小时）、`max_cost_usd`，每个团队最多 200 个任务。

## 角色模板

| 模板       | 用途                         | 工具                                    | 隔离     | 限制            |
| ---------- | ---------------------------- | --------------------------------------- | -------- | --------------- |
| `scout`    | 快速侦察，返回压缩后的上下文 | read、grep、find、ls、只读 bash         | 无       | 15 分钟、40 轮  |
| `reviewer` | 独立审查，按严重程度排序     | read、grep、find、ls、只读 bash         | 无       | 25 分钟、80 轮  |
| `planner`  | 基于代码的实现方案           | read、grep、find、ls、只读 bash         | 无       | 25 分钟、60 轮  |
| `worker`   | 实现改动并跑检查             | read、bash、edit、write、grep、find、ls | worktree | 60 分钟、150 轮 |

内置模板不指定模型，使用 pi 的默认模型。你可以在 `~/.pi-delegate/profiles/<name>.md` 里覆盖内置模板或新增模板；和内置模板同名的会替换它：

```markdown
---

description: 用另一家厂商的强模型做审查
model: openai/gpt-5.4
thinking: high
tools: [read, grep, find, ls, bash]
timeout_s: 1500
max_cost_usd: 2
---

你是一名专注并发和错误处理的资深审查者。……
```

字段：`name`（默认取文件名）、`description`、`extends`（基于另一个模板，正文追加到它的提示之后）、`model`（一个模型或一组备选模型）、`thinking`、`tools`、`extensions`（模板需要的 pi 扩展，见[你的 pi 扩展](#你的-pi-扩展)）、`isolation`、`timeout_s`、`max_turns`、`max_cost_usd`。正文是角色提示。项目里 `<repo>/.pi-delegate/profiles/` 下的模板只有在设置 `PI_DELEGATE_PROJECT_PROFILES=1` 时才加载，因为它会让仓库内容决定工具和提示词。

## 选择模型

pi-delegate 自己不挑模型，由模板决定。自定义模板用 `extends` 三行就能改掉内置模板的模型，`model` 可以写成列表：第一个优先，其余是备选。

```markdown
---

extends: worker
model: [openai-codex/gpt-6.1-terra, openai/gpt-6.1-terra, anthropic/claude-haiku-5-5]
---
```

- **自动换模型**：任务如果在开始干活之前就因为模型不可用而失败（登录过期、订阅用量上限、限流、认证错误、模型不存在），会自动换列表里的下一个模型重试。重试任务会显示 `retry of pi-… with <model>: <model> was unavailable (…)`，等待第一个任务时会自动跟到重试的任务上。这样失败过的模型 30 分钟内会被跳过。团队成员也按同样的方式沿列表换模型，而且不算作任务的一次失败尝试。
- **`default` 模板**（`~/.pi-delegate/profiles/default.md`）决定没指定模板的任务、以及没指定模板的团队成员用什么模型。没有它时，这些任务会用 pi 自己的默认模型（`~/.pi/agent/settings.json` 里的 `defaultModel`），可能很贵。
- **典型配置**：负责人（Claude）只做判断，大量工作交给更便宜的模型：`scout` 用最小的模型，`worker` 用中档模型，`worker-hard`、`reviewer`、`planner` 用另一家的强模型；订阅制模型（ChatGPT、Kimi、GLM、Qwen 等套餐）排在前面，按量付费的模型放最后。`pi_profiles` 会列出每个模板的模型列表。
- 模型来自 pi：用 `pi auth login <provider>` 登录或添加 key（见 pi 的 `docs/providers.md` 和 `docs/subscriptions.md`），或者在 `~/.pi/agent/models.json` 里添加 OpenAI、Anthropic、Google 兼容的接口。

## worktree 隔离与合并

能改文件的任务（工具里有 `edit` 或 `write`）默认在 git worktree 里运行：

1. 在 `~/.pi-delegate/worktrees/` 下创建分支 `pi-delegate/<job id>`，起点是 HEAD 加上你未提交和未跟踪改动的快照提交（除非 `include_uncommitted: false`），并检出 submodule。
2. `node_modules`、`.venv` 这类被忽略的依赖目录以写时复制的克隆提供（macOS 用 APFS clonefile，Linux 用 reflink）：测试能直接跑，在 worktree 里安装依赖也不会动到你的那份。文件系统不支持克隆时就不提供，由 pi 自己安装。`PI_DELEGATE_WORKTREE_DEPS=link` 改为软链，速度快，但和你的仓库共享。
3. pi 在 worktree 里工作，你的工作区不受影响。任务结束时改动会提交到该分支，结果里列出改动的文件和用来审阅的 `git diff` 命令。
4. `pi_follow_up` 和自动续跑的各轮都在同一个 worktree 里继续。
5. 用 `pi_merge` 收尾：
   - `apply`：把改动以补丁形式应用到你的工作区（不暂存），并删除 worktree 和分支。干净打不上补丁时改用 3-way 合并；有冲突时保留分支，冲突文件里留下冲突标记。
   - `keep_branch`：删除 worktree 目录，保留分支供手动合并。
   - `discard`：两者都删除。

   任务结束后你在 worktree 里做的修改和提交，会一并提交并包含在 `apply` 和 `keep_branch` 的结果里。团队的集成 worktree 和 `pi_team_merge` 也是如此。

你自己的未提交改动属于快照而不属于 diff，所以应用结果时不会重复。不在 git 仓库里时，可写任务直接改原文件（结果中会注明）；设置 `PI_DELEGATE_WRITE_ISOLATION=require` 则拒绝这类任务。装了 `git-lfs` 时会检出 LFS 文件。worktree 的创建和合并按仓库串行执行。

## 和运行中的任务交互

- **pi 的提问**：当 pi 的策略需要批准（见下文），或某个 pi 扩展弹出对话框时，任务显示 `⏸ needs your answer`，`pi_wait` 会立刻返回，由 Claude 用 `pi_respond` 回答。10 分钟无人回答会自动取消（`PI_DELEGATE_UI_TIMEOUT_S`）；`PI_DELEGATE_UI_MODE=cancel` 则立即取消。
- **纠偏**：`pi_steer` 发出的消息在 pi 当前这一轮结束后送达。加上 `interrupt: true` 会中止 pi 当前的步骤（包括长时间运行的命令），pi 立即带着这条消息继续，任务不会结束。
- **追加指令**：`pi_follow_up` 用新指令恢复已完成或被中断任务的 pi 会话（`pi --session <file>`），作为同一对话里的新任务 ID。

## 工具策略与沙箱

两层防护，防止被委派任务的失误伤到你的机器：

- **bash 的系统沙箱**（macOS 用 Seatbelt，Linux 用 bubblewrap），由内核强制执行，与命令写法无关。命令只能写入任务目录（worktree；不隔离的写任务是 cwd；只读任务在项目里一处都不能写）、它的 git 目录、临时目录和包管理器缓存，且读不到 `~/.ssh`、`~/.aws`、`.env` 等敏感文件，也读不到守护进程的令牌。网络保持开放。沙箱在启动时先试运行一次；无法使用时（比如没装 bubblewrap），任务会注明，只剩下面的过滤规则生效。`PI_DELEGATE_SANDBOX=off` 可关闭沙箱。
- **命令与路径过滤**：在每次工具调用执行前检查，并向 pi 解释拒绝原因，让它换个做法：

| 情况                          | 规则                                                                                                                           |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 所有任务                      | 禁止 `sudo`、`git push`、发布包、删除 `/` 或家目录、`curl … \| sh`、写磁盘设备。                                               |
| 所有任务                      | 禁止读写 `.env`、私钥和凭证文件（包括通过 bash）。`.env.example` 这类模板文件允许。可用 `PI_DELEGATE_PROTECT_SECRETS=0` 关闭。 |
| 所有任务                      | `write` 和 `edit` 只能写任务目录和临时目录，不能碰 `.git` 内部，也不能借软链逃出。                                             |
| 只读任务（无 `edit`/`write`） | bash 只能运行不改文件的命令：不能重定向写文件，不能用 `rm`、`mv`、`sed -i`、会改仓库的 git 命令或安装依赖。                    |
| 不隔离的写任务                | 改变 git 状态的命令（`reset`、`checkout`、`stash`、`commit` 等）和递归删除，要先通过 `pi_respond` 问 Claude。                  |
| worktree 里的写任务、团队成员 | 其余操作都允许。                                                                                                               |

密钥规则同样覆盖 pi 的 `grep`（它不在沙箱里运行）：用路径或 glob 指定这类文件会被拦截；对目录搜索可以用，但结果会去掉来自这些文件的行并注明。`find` 和 `ls` 仍可能列出它们的文件名。

被拦截的调用会作为警告出现在结果里，pi 也被告知不要绕过。单靠过滤只是护栏，不是安全边界（命令可以变着法写）；真正限制写入的是沙箱。完全不可信的任务请在容器里运行 pi（见 pi 的 `docs/containerization.md`）。

## 你的 pi 扩展

被委派的 pi 以 `--no-extensions` 启动：你的全局 pi 扩展不会加载，它们的 hook 就无法绕过策略改变任务行为，每个任务也都在同样可预期的环境里运行。只有 pi-delegate 自己的扩展会加载。要用你的某些扩展，把它们列在 `PI_DELEGATE_PI_EXTENSIONS` 里（逗号分隔的路径或 `builtin:<name>`，或者 `all`），或写进模板的 `extensions` 字段。它们的工具仍然只有在 `tools` 里列出时才可用。

## Claude Code hooks

- **唤醒（PostToolUse，`asyncRewake`）**：Claude 启动、等待、回答或纠偏一个任务，或者创建、查看一个团队之后，后台 hook 会继续盯着它，一旦有 Claude 还没看到的新情况就唤醒 Claude：任务或自动续跑链完成了、pi 提出问题，或团队完成、卡住、有任务 blocked、给负责人发了消息。Claude 会收到一条自动通知并处理结果，不需要轮询；你会在终端里看到一行提示。如果 Claude 已经通过工具结果拿到了这个消息（比如正在运行的 `pi_wait`），就不会再唤醒。每个会话对每个任务或团队只保留一个监视者。监视需要守护进程，24 小时后自动停止（`PI_DELEGATE_REWAKE_TIMEOUT_S`），在无人值守的运行（`claude -p`）里不启用；`PI_DELEGATE_REWAKE=0` 可关闭。
- **PreToolUse**：查看状态的只读工具（`pi_wait`、`pi_result`、`pi_jobs`、`pi_profiles`、`pi_team_status`）免确认放行。任务要在没有 worktree 隔离的情况下改文件时、以及 Claude 要批准 pi 的请求（`pi_respond` 且 `confirmed: true`）时，会先问你。`PI_DELEGATE_AUTO_ALLOW=safe` 还会放行只读和隔离任务、纠偏、中止和团队协调；`off` 则什么都不自动放行。其余情况走 Claude Code 正常的权限规则。
- **Stop**：Claude 结束这一轮时，如果它在本会话里启动的任务或团队还在运行、在等回答、已完成但工作没合并，或有给它的新消息，会提醒 Claude。每个任务（或团队）的每种情况只提醒一次。

## 任务执行过程

1. 守护进程准备好 worktree（如需隔离），用 pi-delegate 的扩展、工具白名单、策略和一段追加的系统提示启动 `pi --mode rpc --no-extensions`。这段提示告诉 pi：它在向另一个 agent 汇报、它的环境有哪些限制、最后必须调用 `report_result`，后面接着模板的角色提示和你的指令。
2. 发送任务，并跟踪 pi 的事件流：轮数、工具调用、费用、当前动作和提问。
3. pi 想不调用 `report_result` 就结束时，扩展会提醒它，每轮最多两次。仍然不交的话，结果退回到它的最后一条消息并附警告。
4. pi 结束后，守护进程收集会话统计、关闭 pi、提交 worktree 改动、写入进度日志，然后启动下一轮自动续跑或更新团队状态。

任务的最终状态有：`succeeded`、`failed`（模型报错、崩溃或启动失败，附错误信息和 stderr）、`aborted`、`timed_out`。对于没有 worktree 的任务，结果还会根据工具调用列出 pi 写过或编辑过的文件，并标出报告里漏报的。

## 清理

任务记录、pi 会话、进度日志和 worktree 记录会在 `~/.pi-delegate` 里累积。`pi_cleanup` 删除结束超过 `older_than_days`（默认 14）天的任务相关数据。不传 `dry_run: false` 时只预演。它不会动运行中的任务、活跃的 worktree，以及 worktree 仍然活跃的任务；用 `keep_branch` 保留的分支只有在 `delete_kept_branches: true` 时才删除。

## 凭证

Claude Code 会把自己的环境变量传给 MCP 服务器，其中包括 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN` 这类变量。pi-delegate 启动 pi 前会移除 `ANTHROPIC_*`、`CLAUDECODE`、`CLAUDE_CODE_*` 和 `CLAUDE_PLUGIN_*`，让 pi 使用 `~/.pi/agent/auth.json` 里的凭证。可用 `PI_DELEGATE_SCRUB_ENV` 修改这个列表。

pi 以 RPC 模式运行，无法询问项目信任。项目本地的 `.pi` 资源只有在你之前信任过该项目（在 pi 里执行 `/trust`）或把 `defaultProjectTrust` 设为 `"always"` 时才会加载。`AGENTS.md` 和 `CLAUDE.md` 总是会加载。

## 配置

在启动 Claude Code 的环境里，或在 `~/.claude/settings.json` 的 `env` 字段里设置这些变量。守护进程使用启动它的那个会话的设置；改动在它下次重启时生效（空闲后会自动重启）。

| 变量                             | 默认值                                                 | 含义                                                                                          |
| -------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `PI_DELEGATE_PI_BIN`             | `~/.pi/agent/bin/pi`，其次 `pi`                        | pi 可执行文件                                                                                 |
| `PI_DELEGATE_HOME`               | `~/.pi-delegate`                                       | 任务记录、会话、worktree、团队、模板、日志、守护进程 socket                                   |
| `PI_DELEGATE_DAEMON`             | `1`                                                    | 在共享的后台守护进程里运行任务；`0` 改为在 bridge 内运行                                      |
| `PI_DELEGATE_DAEMON_IDLE_S`      | `900`                                                  | 没有工作也没有会话连接这么久之后，守护进程退出                                                |
| `PI_DELEGATE_MAX_JOBS`           | `4`                                                    | 同时运行的任务数（含团队成员），超出的排队                                                    |
| `PI_DELEGATE_DEFAULT_MODEL`      | pi 的默认模型                                          | 未指定 `model` 且模板也没指定时使用的模型                                                     |
| `PI_DELEGATE_DEFAULT_TOOLS`      | `read,grep,find,ls`                                    | 未指定 `tools` 且没有模板时的工具                                                             |
| `PI_DELEGATE_TIMEOUT_S`          | `1800`                                                 | 默认 `timeout_s`                                                                              |
| `PI_DELEGATE_CHECKPOINT_MIN`     | `10`                                                   | 运行中的 worktree 任务每隔这么久提交一次存档；`0` 关闭                                        |
| `PI_DELEGATE_NOTIFY`             | `1`                                                    | 长任务、续跑链结束和团队事件的桌面通知                                                        |
| `PI_DELEGATE_NOTIFY_AFTER_S`     | `120`                                                  | 单个任务至少运行这么久才通知                                                                  |
| `PI_DELEGATE_KEEP_AWAKE`         | `1`                                                    | 有任务在跑时阻止 macOS 闲置睡眠                                                               |
| `PI_DELEGATE_WRITE_ISOLATION`    | `prefer`                                               | `prefer`：仓库里的写任务用 worktree；`require`：拒绝不隔离的写任务；`off`：只在明确要求时隔离 |
| `PI_DELEGATE_WORKTREE_DEPS`      | `clone`                                                | 依赖目录如何进入 worktree：`clone`（写时复制）、`link`（共享软链）、`none`                    |
| `PI_DELEGATE_WORKTREE_DEP_DIRS`  | `node_modules,.venv,venv`                              | 提供给新 worktree 的被忽略目录                                                                |
| `PI_DELEGATE_SANDBOX`            | `auto`                                                 | 可用时让 pi 的 bash 在系统沙箱里运行；`off` 关闭                                              |
| `PI_DELEGATE_PI_EXTENSIONS`      | `none`                                                 | 要加载的你自己的 pi 扩展：`none`、`all` 或逗号分隔的列表                                      |
| `PI_DELEGATE_UI_MODE`            | `lead`                                                 | `lead`：pi 的提问等待 `pi_respond`；`cancel`：立即取消                                        |
| `PI_DELEGATE_UI_TIMEOUT_S`       | `600`                                                  | 无人回答的提问在这么久之后取消                                                                |
| `PI_DELEGATE_PROTECT_SECRETS`    | `1`                                                    | 禁止访问 `.env`、密钥和凭证文件                                                               |
| `PI_DELEGATE_PROJECT_PROFILES`   | `0`                                                    | 加载 `<repo>/.pi-delegate/profiles` 里的模板                                                  |
| `PI_DELEGATE_AUTO_ALLOW`         | `status`                                               | hook 自动放行级别：`off`、`status` 或 `safe`                                                  |
| `PI_DELEGATE_SCRUB_ENV`          | `ANTHROPIC_*,CLAUDECODE,CLAUDE_CODE_*,CLAUDE_PLUGIN_*` | 启动 pi 前移除的变量；留空则全部保留                                                          |
| `PI_DELEGATE_NODE`               | 自动检测                                               | bridge 和 hook 使用的 Node.js                                                                 |
| `PI_DELEGATE_STARTUP_TIMEOUT_MS` | `90000`                                                | pi 启动允许的时长                                                                             |
| `PI_DELEGATE_STOP_GRACE_MS`      | `5000`                                                 | pi 正常退出的宽限时间                                                                         |

## 文件

```
~/.pi-delegate/
├── daemon.sock, daemon.token  守护进程 socket 和客户端令牌（仅你可读）
├── daemon.log, bridge.log     守护进程和 bridge 的日志
├── profiles/                  你的模板（覆盖内置模板）
├── sessions/                  pi 会话文件（用 pi_follow_up 继续）
├── threads/<id>/progress.md   一段对话的进度日志（自动续跑的记忆）
├── teams/<id>/team.json       团队：成员、任务、消息、事件
├── worktrees/
│   ├── <repo>-<id>/           任务对话或团队成员的 worktree
│   ├── <id>.json              它的记录：分支、基线、状态、改动
│   └── .locks/                按仓库的锁
├── hook-state/                Stop hook 已经给过哪些提醒
└── jobs/<id>/
    ├── job.json               参数、状态、报告、用量、活动、待回答问题
    ├── events.jsonl           pi 的事件流（不含流式增量）
    ├── stderr.log             pi 的 stderr
    └── system.md              pi 收到的追加系统提示
```

被委派的会话放在单独的目录里，不会出现在 pi 的 `/resume` 列表中。

## 开发

使用 [pnpm](https://pnpm.io) 和 [Biome](https://biomejs.dev)。

```sh
pnpm install
pnpm typecheck        # TypeScript，包括 pi 扩展和 hook
pnpm lint             # Biome：lint、格式、import 顺序
pnpm format           # 应用 Biome 修复
pnpm test             # 构建，然后运行集成测试（假 pi、真实 git、真实守护进程和沙箱）和单元测试
pnpm check            # typecheck + lint + test
pnpm test:e2e         # 真实 pi 和真实模型（会产生费用）；用 PI_DELEGATE_E2E_MODEL 选模型
```

`pnpm build` 把 bridge（加 `--daemon` 参数就是守护进程）和 hook 打包成 `dist/` 下没有运行时依赖的单文件。`dist/` 会提交进仓库，插件无需安装步骤即可使用。

| 路径                             | 内容                                                                                                                       |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `src/bridge/`                    | MCP bridge、守护进程及其客户端、service（所有工具）、任务、自动续跑、团队、pi RPC 客户端、模板、git worktree、清理、格式化 |
| `src/hooks/`                     | PreToolUse 和 Stop hook                                                                                                    |
| `pi/extensions/`                 | pi 扩展：`report_result`、提醒、工具策略、bash 沙箱和团队工具                                                              |
| `profiles/`                      | 内置模板                                                                                                                   |
| `skills/`、`commands/`、`hooks/` | Claude Code 的 skill、斜杠命令和 hook 配置                                                                                 |
| `mcp/node.sh`                    | 查找可用 Node.js 的启动脚本                                                                                                |
| `test/fixtures/fake-pi.mjs`      | 模拟 `pi --mode rpc` 的脚本，也能扮演团队成员                                                                              |

Linux 沙箱（bubblewrap）已经实现，但目前只在 macOS 上测试过；使用前会先试运行，不可用时退回到过滤规则。

## 许可证

[MIT](LICENSE)
