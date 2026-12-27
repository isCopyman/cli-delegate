# cli-delegate

[![linux.do](https://shorturl.at/ggSqS)](https://linux.do)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

Host-neutral Agent Skill: from **Claude Code**, **Codex**, **Grok Build**, or **Cursor**, spawn any of the other three as a child CLI, then **resume the same child session**.

This is the cheap substitute for a same-vendor subagent. Claude Code subagents burn the Claude bill; here you keep Claude as the orchestrator and send the work to Grok or Cursor on **their** subscription.

中文说明：[README.zh-CN.md](./README.zh-CN.md)

## Why

Coding CLIs already know how to continue a thread (`grok -r`, `claude -r`, `cursor-agent --resume`, `codex exec resume`). Official bridges (Grok’s Claude plugin, Cursor-in-Claude plugins) only work **inside Claude Code**, one child at a time.

`cli-delegate` is one script + `SKILL.md`. No task board or dependency graph (use Orca / Herdr for that).

- Same `run` / `resume` from any host
- Named workers: `run --name <worker> --detach` survives the host, reports while it works, takes messages mid-turn (`send`), and continues its session after it finished. `watch`, `wait`, `status`, `stop` take the name
- Long one-off jobs: host background shell. Cancel by stopping that shell.
- `--worktree-name`: a parallel checkout of the same repo for work you will resume
- Unified `--effort` mapped per CLI

## Requirements

- Node.js >= 18.18
- At least one backend on `PATH`: `grok`, `cursor-agent`, `claude`, `codex`

Windows: Cursor is usually `%LOCALAPPDATA%\cursor-agent\agent.cmd`. Use `cursor-agent`, never bare `agent` (Grok ships `agent.exe` too).

Not published to npm. Hosts load a **skill folder**; `npx` will not install it into `~/.claude/skills`.

## Install

Start a **new** host session after install. Old sessions may keep a stale script path.

### 1. skillshare (recommended)

```bash
skillshare install isCopyman/cli-delegate -s cli-delegate
skillshare sync
```

Copies into Claude / Codex / Grok / Cursor / `~/.agents` according to your skillshare targets.

Later updates from a clone:

```bash
git pull
pwsh -File .\sync-skill.ps1
skillshare sync -g --force
```

Do **not** `Copy-Item -Recurse scripts dest\scripts` while `dest\scripts` already exists — PowerShell nests `scripts\scripts` and the documented entry stays on the old file.

### 2. git clone + junction / symlink

```powershell
git clone https://github.com/isCopyman/cli-delegate.git
cd cli-delegate
pwsh -File .\install.ps1
```

PowerShell 7. Junctions `skills/cli-delegate` into whichever of these already exist: `~/.claude/skills`, `~/.codex/skills`, `~/.grok/skills`, `~/.agents/skills`.

macOS / Linux:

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

The entry is always `scripts/cli-delegate.mjs` next to `SKILL.md`, never `scripts/scripts/`.

### 3. Check it

```powershell
node .\skills\cli-delegate\scripts\cli-delegate.mjs which --cli grok
```

`ready: true` means that CLI is on PATH. Open a **new** Claude / Codex / Grok session and ask it to delegate with cli-delegate. It should call that script with an **absolute path**.

## Usage

For host agents. Follow `SKILL.md`. Stdout is JSON.

Use absolute paths. Git Bash: forward slashes (`C:/Users/.../cli-delegate.mjs`).

### Probe

```powershell
node .\skills\cli-delegate\scripts\cli-delegate.mjs which --cli grok
node .\skills\cli-delegate\scripts\cli-delegate.mjs models --cli grok
```

Omit `--model` unless you already have an id. `models --cli` only wraps a vendor list command (`grok models`, `cursor-agent models`, `codex debug models` slugs). Claude has none — the child uses its own default.

### New thread

Put the brief in a file (no `$(cat …)`):

```powershell
node .\skills\cli-delegate\scripts\cli-delegate.mjs run --cli grok --cwd $PWD --read-only --prompt-file .\brief.md
```

Save `sessionId` and `jobId`. If this cwd already has more than one grok session, the next continue **must** pass `--resume <sessionId>`.

### Background

Put `run` in the host's background shell when that host can park a tracked task. Codex as host often cannot wake on shell exit — a long foreground exec is fine. The result is not lost either way: stdout JSON plus `status` / `show`. The host still gets one JSON when the runner exits. Claude, Codex, Grok, and agy keep a live stdio session until the job is idle; Cursor and `--schema` stay one-shot (one JSON object, or Codex jsonl parsed after exit). The host never sees the child's stream. For tools/thoughts, `sessions --cli` then Read/Grep slices of the jsonl `path`, or `extract`.

Two timeouts: **runner** `--timeout` (default 50 min, `extend --id <jobId>` can add more) vs **host shell** (set once to the ceiling; usually cannot extend). Grok: omit / `timeout: 0`; if a number is required, 10 h (`36000000`). Not 2 h. `extend` cannot save a killed host shell. In-flight `jobId` is on `status` (`running`); the `run` JSON only arrives at exit.

Claude, Codex, Grok, and agy stay on one live process (Claude and agy stream-json, Codex `app-server`, Grok ACP `stdio`) so you can `send` more text before the job goes idle. Cursor and any `--schema` run stay one-shot.

```powershell
node .\skills\cli-delegate\scripts\cli-delegate.mjs send --id <jobId> --mode now --prompt-file .\more.md
node .\skills\cli-delegate\scripts\cli-delegate.mjs send --id <jobId> --mode next --prompt "follow up"
node .\skills\cli-delegate\scripts\cli-delegate.mjs send --id <jobId> --mode interrupt --prompt "stop and do this instead"
```

`now` injects into the running turn. `next` waits and starts another turn. `interrupt` stops the turn, then starts one with this text. For Cursor and `--schema`, `now` is queued as `next` and the receipt says `fallback-next`. agy cannot inject either: `now` is `fallback-next`, and that line is written to the open stdin for agy to run as the next turn. agy `interrupt` kills the process and continues with `--conversation` and the id from the `init` event. `send` returns `{status:"accepted", messageId}` immediately. A finished job returns `job_finished`; `resume` it. `status` shows `inboxPending` and recent `deliveries`. The final JSON adds `turns` and `messages`. `result` is still the last reply. `--timeout` / `extend` cover every turn.

`--worktree-name ui` is a persistent parallel checkout. Do not delete it if you will `resume`. A new `run` (not `resume`) fast-forwards a **clean** lane with no unique commits. `resume` never fast-forwards.

One-shot isolation: `--worktree`. Review of the current tree: `--read-only`, no `--worktree`.

### Named workers

```bash
D=skills/cli-delegate/scripts/cli-delegate.mjs
node "$D" run --cli codex --name app-login --detach --cwd <worktree> --prompt-file <brief.md>
node "$D" watch --once 'app-*'   # ends with the first report or result
node "$D" send --id app-login --mode now --prompt "Keep the old column."
node "$D" stop app-login
```

For a [team](./skills/cli-delegate/references/team.md), repeat `--prompt-file` for shared context and an assignment, or repeat `--id` on `send` for a broadcast.
Use `watch --once 'app-*' --min-ms 540000 --events report,question,error,lost --max-chars 1700`, `watch app-login --until 'ready'`, `reports 'app-*' --since 2026-01-01T09:00:00Z` or `status --running`.
Codex supports `config set codex.fast true`, `config set codex.effort high` and an offline `quota` snapshot.

Details, effort levels and accounts: [references/workers.md](./skills/cli-delegate/references/workers.md).

### List recent sessions and resume

```powershell
node .\skills\cli-delegate\scripts\cli-delegate.mjs list --cwd $PWD --limit 10
node .\skills\cli-delegate\scripts\cli-delegate.mjs list --cli grok --cwd $PWD --limit 5
node .\skills\cli-delegate\scripts\cli-delegate.mjs resume --cli grok --cwd $PWD --last --prompt-file .\followup.md
```

`list` (`sessions` alias) merges native sessions and delegate records for this workspace, deduplicates them, and sorts by last activity. Omit `--cli` to see all five backends (agy lists only sessions it started itself plus ones with a `.meta`). Rows include backend, session ID, time, title when available, transcript path and source. Recorded worktree sessions are included; resuming one automatically reuses its checkout. Listing alone does not run a child.

To select a particular session:

```powershell
node .\skills\cli-delegate\scripts\cli-delegate.mjs resume --cli grok --cwd $PWD --resume <sessionId> --worktree-name ui --prompt-file .\followup.md
```

Bare `resume`: one discovered session → that id; none → error; two or more → error with `candidates`. `--last` (also `--resume-last`) selects the most recently updated session from the same list. Explicit ID, latest and `--fresh` are mutually exclusive.

### Optional schema

`--schema schema.json` → Grok/Claude `--json-schema`, Codex `--output-schema`. Cursor has none — put the shape in the brief.

### Flags

| Flag | Meaning |
|---|---|
| `--prompt-file` | Task brief from a file. `--file` is extract-only. |
| `--schema` | JSON Schema file |
| `--worktree` | New extra checkout |
| `--worktree-name` | Named lane (implies `--worktree`) |
| `--read-only` | Plan/review, no edits |
| `--resume <id>` | Continue that session |
| `--last` / `--resume-last` | Most recently updated session even if several exist |
| `--limit <N>` | Maximum rows for `list` / `sessions` (default 20) |
| `--effort` | `low\|medium\|high\|xhigh\|max` mapped per CLI |
| `--settings` | Claude overlay: a stored **name** or a JSON path. Omit for Claude's own default |
| `-- …` | Extra argv forwarded to the child |

State: `%LOCALAPPDATA%\cli-delegate` on Windows, `~/.local/share/cli-delegate` elsewhere (`CLI_DELEGATE_HOME`). User config is `config.json` in that folder. Template: `skills/cli-delegate/config.example.json`.

```powershell
node .\skills\cli-delegate\scripts\cli-delegate.mjs config
node .\skills\cli-delegate\scripts\cli-delegate.mjs config set claude.settings.cpa $env:USERPROFILE\.claude\settings_CPA.json
node .\skills\cli-delegate\scripts\cli-delegate.mjs config set claude.settings.official $env:USERPROFILE\.claude\settings.json
node .\skills\cli-delegate\scripts\cli-delegate.mjs run --cli claude --settings cpa --prompt-file .\brief.md
```

`config.json` stores **named links** to Claude `--settings` files so you look them up here instead of under `~/.claude`. `run --settings cpa` uses that link. Omit `--settings` and Claude keeps its own default layers. `config` reports whether each stored file still exists; a missing path is still rememberable, but `run --settings` will refuse it.

When the lane is merged and you will not resume that `sessionId`, the host runs `git worktree remove` on `worktreePath`, then `git worktree prune`.

## Tests

```powershell
npm test
```

Zero runtime dependencies. Tests do not call live models.

## vs official plugins

| | cli-delegate | Official Grok CC plugin | Cursor-in-Claude plugins |
|---|---|---|---|
| Hosts | Claude / Codex / Grok / Cursor | Claude Code only | Claude Code only |
| Child | grok, cursor-agent, claude, codex, agy | grok only | cursor-agent only |
| Resume | per cwd+cli | `grok -r` + jobs | `cursor-agent --resume` |
| Background | host background shell; stop that shell | `/grok-build:stop` | `/cursor:cancel` |

## License

MIT. See [LICENSE](./LICENSE).

## Acknowledgements

Thanks to the [LINUX DO](https://linux.do) community.
