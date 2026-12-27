# cli-delegate

[![linux.do](https://shorturl.at/ggSqS)](https://linux.do)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

跨 harness 的 Agent Skill：在 **Claude Code / Codex / Grok / Cursor** 里，把另外一家的 CLI 拉起来当子进程，并且 **还能 resume 同一条会话**。

它要替代的是「同一家账单上的 subagent」。Claude 的子代理烧的是 Claude 额度；这里 Claude 只当调度，活派给 Grok 或 Cursor，花的是**另一份订阅**。

English: [README.md](./README.md)

## 它解决什么

官方桥（Grok 的 Claude 插件、Cursor-in-Claude 插件）只在 Claude Code 里好用，而且一家对一家。各家 CLI 自己早就有 resume（`grok -r`、`claude -r`、`cursor-agent --resume`、`codex exec resume`），缺的是一层**宿主无关**的封装。

`cli-delegate` 就是那一层：一个脚本 + `SKILL.md`。不做任务板和依赖图（Orca、Herdr 已经做那种事）。

- 任意宿主同一套 `run` / `resume`
- 有名字的助手：`run --name <名字> --detach` 不随宿主退出，干活途中会汇报，能插话（`send`），做完了还能接着聊；`watch`、`wait`、`status`、`stop` 都认名字
- 一次性的长任务：把 `run` 丢进宿主自己的 background shell；停就停那条 shell
- `--worktree-name`：同一仓库的并行工作目录，给要续跑的活
- 统一 `--effort`，按各家的档位映射

## 要求

- Node.js >= 18.18
- PATH 上至少有一个：`grok`、`cursor-agent`、`claude`、`codex`、`agy`（Antigravity，也认 `%LOCALAPPDATA%gyingy.exe`）

Windows 上 Cursor 一般是 `%LOCALAPPDATA%\cursor-agent\agent.cmd`。用 `cursor-agent`，不要用 `agent`（和 Grok 的 `agent.exe` 撞名）。

不发布 npm。宿主认的是 **skill 目录**，`npx` 不会把它装进 `~/.claude/skills`。

## 安装

装完必须**新开**一轮宿主会话，旧会话可能还拿着旧脚本路径。

### 1. skillshare（推荐）

```bash
skillshare install isCopyman/cli-delegate -s cli-delegate
skillshare sync
```

会拷到 Claude / Codex / Grok / Cursor / `~/.agents`（按你的 skillshare 目标配置）。

以后更新：

```bash
git -C <clone> pull
pwsh -File .\sync-skill.ps1   # 仓库里的脚本，避免 PowerShell 套出 scripts/scripts
skillshare sync -g --force
```

不要对已存在的 `dest\scripts` 再 `Copy-Item -Recurse scripts dest\scripts`，会套娃，Skill 仍调用旧的 `scripts/cli-delegate.mjs`。

### 2. git clone + 联接 / 拷贝

```powershell
git clone https://github.com/isCopyman/cli-delegate.git
cd cli-delegate
pwsh -File .\install.ps1
```

`install.ps1` 需要 PowerShell 7，把 `skills/cli-delegate` **junction** 到已经存在的：

- `~/.claude/skills/cli-delegate`
- `~/.codex/skills/cli-delegate`
- `~/.grok/skills/cli-delegate`
- `~/.agents/skills/cli-delegate`

macOS / Linux 没有 junction 时自己拷或做符号链接：

```bash
git clone https://github.com/isCopyman/cli-delegate.git
SRC="$PWD/cli-delegate/skills/cli-delegate"
for h in "$HOME/.claude/skills" "$HOME/.codex/skills" "$HOME/.grok/skills" "$HOME/.agents/skills"; do
  [ -d "$(dirname "$h")" ] || continue
  mkdir -p "$h"
  rm -rf "$h/cli-delegate"
  ln -s "$SRC" "$h/cli-delegate"
done
```

入口永远是 Skill 旁边的 `scripts/cli-delegate.mjs`，不是 `scripts/scripts/`。

### 3. 验收

在仓库里（或 skill 目录里）跑：

```powershell
node .\skills\cli-delegate\scripts\cli-delegate.mjs which --cli grok
node .\skills\cli-delegate\scripts\cli-delegate.mjs which --cli claude
```

`ready: true` 表示对应 CLI 在 PATH 上。然后新开 Claude / Codex / Grok 会话，直接说「用 cli-delegate 把这活派给 grok」。宿主应去读 `SKILL.md` 并用**绝对路径**调用那个 `cli-delegate.mjs`。

## 使用

给宿主 agent 用。按 `SKILL.md` 调。标准输出是 JSON。

把仓库路径或 skill 路径换成你机器上的绝对路径。Windows Git Bash 用正斜杠：`C:/Users/.../cli-delegate.mjs`。

### 探测

```powershell
node .\skills\cli-delegate\scripts\cli-delegate.mjs which --cli grok
node .\skills\cli-delegate\scripts\cli-delegate.mjs models --cli grok
```

默认不要传 `--model`，跟子 CLI 自己的默认走（agy 例外：不给时用 `gemini-4-neon-high`，因为它没有固定默认）。`models --cli` 只转发厂商已有的列表命令（`grok models`、`cursor-agent models`、`codex debug models` 抽 slug）。Claude 没有列表命令，不要编一份目录。用户要指定模型时自己传 `--model` 或 `--` 后面的厂商参数。

### 新开一条（用完可停）

任务书放文件，不要 `$(cat …)`：

```powershell
node .\skills\cli-delegate\scripts\cli-delegate.mjs run --cli grok --cwd $PWD --read-only --prompt-file .\brief.md
```

返回里记下 `sessionId`、`jobId`。同一 `--cwd` 上开过多个 grok 时，下次必须 `--resume <sessionId>`，不要让它猜。

### 后台长任务

把 `run` 丢进宿主的 background shell（Grok / Claude 能 park 被跟踪的任务）。Codex 当宿主时后台结束往往不会叫醒下一轮——前台长 `exec` 即可。醒不醒都无所谓：结果在 stdout JSON 和 `status` / `show` 里，不会丢。runner 结束时 stdout 仍只打一份 JSON。Claude、Codex、Grok、agy 会把常驻 stdio 会话留到任务空闲；Cursor 和 `--schema` 仍是一次性（一份终态 JSON，或 Codex jsonl，退出后再抽 `thread_id` 和最后一句 `agent_message`）。宿主 shell 看不到子进程那条流。要看工具/思考：`sessions --cli` 再 Read/Grep jsonl 切片，或 `extract`。

两层超时（此 timeout 非彼 timeout）：**runner** `--timeout`（默认 50 分钟，可用 `extend --id <jobId>` 续）vs **宿主 shell**（一次设到顶，一般不能续）。Grok：省略或 `timeout: 0`；必须填数字就 10 小时（`36000000`），不要 2 小时。宿主先死，`extend` 救不了。进行中的 `jobId` 看 `status`（`running`）；`run` 的 JSON 要等子进程结束才有。

Claude、Codex、Grok、agy 走常驻协议（Claude 和 agy 是 stream-json，Codex 是 `app-server`，Grok 是 ACP `stdio`），一个子进程里可以多轮。Cursor 和任何带 `--schema` 的运行仍是一次性：每轮子进程退出后再续。

```powershell
node .\skills\cli-delegate\scripts\cli-delegate.mjs send --id <jobId> --mode now --prompt-file .\more.md
node .\skills\cli-delegate\scripts\cli-delegate.mjs send --id <jobId> --mode next --prompt "follow up"
node .\skills\cli-delegate\scripts\cli-delegate.mjs send --id <jobId> --mode interrupt --prompt "stop and do this instead"
```

`now` 插进当前回合。`next` 等这一轮结束再开一轮。`interrupt` 打断当前回合，并用这条消息开新一轮。Cursor 和 `--schema` 没有插话：`now` 会当成 `next` 排队，回执里的 `delivery` 是 `fallback-next`。agy 也不能中途插入：`now` 同样是 `fallback-next`，和 `next` 一样把一行 user 写进还开着的 stdin，由 agy 自己排队、在同一进程里跑下一轮。agy 的 `interrupt` 会杀掉进程，再用 init 事件里的会话 ID 走 `--conversation` 续上并发送这条消息，对话还在。`send` 立刻返回 `{status:"accepted", messageId}`，不等投递。没起名字的任务已经结束则返回 `job_finished`，用 `resume`；有名字的直接在原会话里接着跑。`status` 会带 `inboxPending` 和最近的 `deliveries`。最终 JSON 在原字段外增加 `turns` 和 `messages`；`result` 仍是最后一轮的回复。`--timeout` / `extend` 覆盖整次任务的所有回合。

`--worktree-name ui` 是持久并行环境（同一仓库另一份文件）。还要续跑就不要删这个目录。干净且没有独有 commit 时，新的 `run` 会快进对齐当前 checkout；`resume` 不会快进。

一次性隔离、不打算 resume：用 `--worktree`（每次新文件夹）。只读看当前树：`--read-only`，不要 `--worktree`。

### 有名字的助手

```powershell
$D = ".\skills\cli-delegate\scripts\cli-delegate.mjs"
node $D run --cli codex --name app-login --detach --cwd <工作目录> --prompt-file <任务书.md>
node $D watch --once 'app-*'   # 有汇报或结果就打印并退出
node $D send --id app-login --mode now --prompt "旧的那一列要留着"
node $D stop app-login
```

[带一队助手](./skills/cli-delegate/references/team.md)时，重复传 `--prompt-file` 拼接公共背景和个人任务，`send` 重复传 `--id` 群发。
用 `watch --once 'app-*' --min-ms 540000 --events report,question,error,lost --max-chars 1700` 攒一批消息，问题、失败和失联会提前唤醒。
用 `watch app-login --until '封口'` 等新汇报，`reports 'app-*' --since 2026-01-01T09:00:00Z` 查汇报，`status --running` 只看正在干活的助手。
Codex 可用 `config set codex.fast true` 和 `config set codex.effort high` 设默认档，`quota` 离线查额度。

怎么写任务书、思考强度怎么选、换账号：[references/workers.md](./skills/cli-delegate/references/workers.md)。

### 查看最近会话与续跑

```powershell
node .\skills\cli-delegate\scripts\cli-delegate.mjs list --cwd $PWD --limit 10
node .\skills\cli-delegate\scripts\cli-delegate.mjs list --cli grok --cwd $PWD --limit 5
node .\skills\cli-delegate\scripts\cli-delegate.mjs resume --cli grok --cwd $PWD --last --prompt-file .\followup.md
```

`list`（别名 `sessions`）合并当前目录的原生会话和委派记录，去重后按最近活动时间排序。省略 `--cli` 可查看四家 CLI；结果包含 CLI、会话 ID、时间、可用的标题、记录路径及来源。已记录的工作树会话也会列出，续跑会自动复用对应工作目录。查看列表不会启动子进程。

可以直接对宿主说「用 cli-delegate 列出这个项目最近的会话」「继续最近的 Grok 会话」或「继续列表中这个 ID 的会话」。指定会话的命令：

```powershell
node .\skills\cli-delegate\scripts\cli-delegate.mjs resume --cli grok --cwd $PWD --resume <sessionId> --worktree-name ui --prompt-file .\followup.md
```

只发现一条会话时，裸 `resume` 会用那条；没有会话则报错；两条及以上会报错并列出 `candidates`。明确要最近一条时使用 `--last`（兼容 `--resume-last`），与 `list` 使用同一候选集和排序。指定 ID、最近一条和 `--fresh` 不能混用。

### 结构化返回（可选）

`--schema schema.json`：Grok/Claude 走 `--json-schema`，Codex 走 `--output-schema`。Cursor 没有，把形状写进任务书。

### 常用 flag

| Flag | 含义 |
|---|---|
| `--prompt-file` | 任务书文件。`--file` 只给 `extract` |
| `--schema` | JSON Schema 文件 |
| `--worktree` | 一次性额外 checkout |
| `--worktree-name` | 具名车道（隐含 `--worktree`） |
| `--read-only` | 只读 |
| `--resume <id>` | 续指定会话 |
| `--last` / `--resume-last` | 续最近更新的一条 |
| `--limit <N>` | `list` / `sessions` 最多返回多少条，默认 20 |
| `--effort` | `low\|medium\|high\|xhigh\|max`，按 CLI 映射 |
| `--settings` | Claude overlay：config 里的**名字**或 JSON 路径。省略则跟 Claude 自己的默认层 |
| `-- …` | 后面整段转给子 CLI |

状态目录：Windows `%LOCALAPPDATA%\cli-delegate`，其它 `~/.local/share/cli-delegate`（`CLI_DELEGATE_HOME` 可改）。用户配置是同一目录下的 `config.json`。模板：`skills/cli-delegate/config.example.json`。

```powershell
node .\skills\cli-delegate\scripts\cli-delegate.mjs config
node .\skills\cli-delegate\scripts\cli-delegate.mjs config set claude.settings.cpa $env:USERPROFILE\.claude\settings_CPA.json
node .\skills\cli-delegate\scripts\cli-delegate.mjs config set claude.settings.official $env:USERPROFILE\.claude\settings.json
node .\skills\cli-delegate\scripts\cli-delegate.mjs run --cli claude --settings cpa --prompt-file .\brief.md
```

`config.json` 存的是 Claude `--settings` 文件的**命名链接**，下次在这里查路径，不必再翻 `~/.claude`。`run --settings cpa` 用那条链接。不传 `--settings`，Claude 仍走它自己的默认层。`config` 会报告每个文件是否还在；路径不存在也可以先记着，但 `run --settings` 会拒绝。

合并且确定这条 session 不再 resume 之后，主 agent 用 git 收 worktree：`git worktree remove <worktreePath>`，再 `git worktree prune`。不要在还要续跑时删目录。

## 测试

```powershell
npm test
```

无运行时依赖，不打真模型。

## 许可

MIT，见 [LICENSE](./LICENSE)。

## 致谢

感谢 [LINUX DO](https://linux.do) 社区。
