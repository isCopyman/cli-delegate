---
name: cli-delegate
description: Spawn grok, cursor-agent, claude, codex, or agy (Antigravity) as a child CLI; list recent sessions and resume the latest or a selected session. Use when the user wants to delegate to another coding CLI, see recent CLI conversations, continue previous work, or run a second opinion without opening a fresh chat.
---

# CLI Delegate

Delegation is two modes. Same script, same JSON stdout. Pick the mode; do not invent a third.

| Mode | Command | When |
|---|---|---|
| Fire-and-forget | `run` | New child thread. One prompt, take `result`, stop. |
| Continue | `resume` | Same cwd+cli thread. Follow-ups, multi-turn, "keep going". |

`run` still records the session. Later `resume` can pick it up. That does not make `run` a continuing turn — only `resume` (or `run --resume` / `--resume-last`) continues.

Unrelated new work: `run --fresh`, never `resume` onto the last thread.

Do **not** spawn the same CLI as this host unless the user passed Claude `--settings` (a stored name or a file) or `--allow-nested`. agy has no host marker to detect, so nothing blocks `--cli agy` from an agy host — do not do it on purpose.

Claude, Codex, Grok, and agy `run` / `resume` keep one child process open and can take more turns until the job is idle. Cursor, and any run with `--schema`, stay one-shot: the child exits after each turn.

### Send into a running job

`send` returns when the message is queued. It does not wait for the child.

```bash
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" send --id "<JOB_ID>" --mode now|next|interrupt --prompt-file "<ABS_TEXT>"
```

| `--mode` | When a turn is running | When nothing is running |
|---|---|---|
| `now` | Inject at the next tool boundary. The same turn's reply includes this text. | Same as `next`. |
| `next` | New turn after the current one, same session. | Start that turn now. |
| `interrupt` | Stop the current turn, then start a new turn with this text. | Same as `next`. |

Cursor and `--schema` cannot inject. `now` is accepted and run as `next`; the receipt and `messages[].delivery` say `fallback-next`. `next` waits for the child to exit, then resumes. `interrupt` kills the child, then resumes.

agy cannot inject mid-turn. `now` is accepted as the next turn; the receipt says `fallback-next`. `next` (and that fallback) writes a user line to the open stdin. agy queues those lines and runs them in order on the same process. `interrupt` kills the process and starts another with `--conversation` and the id from the startup `init` event, then sends this text. The conversation is kept.

`messages[].delivery` is `steered`, `queued`, `interrupted`, `fallback-next`, or `failed`. `status` adds `inboxPending` and `deliveries` (last 10). A finished job returns `error: "job_finished"` — use `resume`. The runner exits once, when no turn is running and the inbox is empty. `--timeout` and `extend` cover the whole job. On timeout the current turn stops, later messages stay queued, and `status` is `partial`.

The final JSON keeps the old fields. `result` is the last turn's reply. Also: `turns` (`index`, `trigger` of `initial` or a message id, `status`, `result`) and `messages` (`messageId`, `mode`, `delivery`, `at`).

This skill is for **host agents** (Claude Code, Codex, Grok, Cursor), not a human CLI.

The runner is `scripts/cli-delegate.mjs` in the same folder as this `SKILL.md`. Call it with `node` and an **absolute path**. Parse JSON on stdout. No interactive TUI.

## How to call it

### Find and resume recent sessions

When the user asks what recent sessions exist, use `list` (`sessions` is an alias). It is read-only and does not start a child. Default scope is the current working directory; pass `--cwd` for another project. Omit `--cli` to list all five backends, or supply it to filter. `--limit` defaults to 20.

```bash
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" list --cwd "<ABS_CWD>" --limit 10
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" list --cli grok --cwd "<ABS_CWD>" --limit 5
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" resume --cli grok --cwd "<ABS_CWD>" --last --prompt-file "<ABS_FOLLOWUP>"
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" resume --cli grok --cwd "<ABS_CWD>" --resume "<SESSION_ID>" --prompt-file "<ABS_FOLLOWUP>"
```

The list merges native transcripts and cli-delegate records, deduplicates by backend/session ID, and sorts by last update (not creation date). Rows include `cli`, `sessionId` (also `id`), `updatedAt`, `title` when available, `cwd`, `path`, and `source`. Recorded worktree sessions are included and resume reuses their checkout. A native transcript may live outside the delegate job history; `source: native` identifies it. Discovery does not guarantee the vendor still accepts every stored ID.

agy is the thin case. A delegated agy session is listed from this skill's own records (`source: delegate`). The native scan reads `~/.gemini/antigravity-cli/conversations/<id>.meta`, which the agy TUI writes with the conversation's cwd — **print mode writes no `.meta`**, so an agy conversation this skill did not start (or that another tool started non-interactively) will not show up. Do not go hunting in the `.db` files for it; ask the user for the id.

Show a compact list with backend, time, title/preview and ID. “Continue the latest Grok session” maps to `resume --cli grok --last`; `--resume-last` remains an alias. If the user selects a listed row, pass its exact `sessionId` and backend. If no backend is specified, inspect `list` first and use the selected row's backend. Multiple candidates without a selection or an explicit request for the latest require clarification. No sessions means report that result; do not silently create a new chat or continue one from another directory. A listing request alone does not authorize sending a follow-up. Same-host nesting still requires `--allow-nested` (or a Claude settings overlay).

### Start a child

Short quoted prompts are fine; a real task brief goes in `--prompt-file`. Write jobs that must not touch the host tree: `--worktree`. Structured answers: `--schema`.

```bash
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" which --cli grok
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" run --cli grok --cwd "<ABS_CWD>" --read-only --prompt-file "<ABS_BRIEF>"
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" run --cli grok --cwd "<ABS_CWD>" --worktree-name ui --prompt-file "<ABS_BRIEF>"
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" run --cli grok --cwd "<ABS_CWD>" --schema "<ABS_SCHEMA_JSON>" --prompt-file "<ABS_BRIEF>"
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" resume --cli grok --cwd "<ABS_CWD>" --resume "<SESSION_ID>" --worktree-name ui --prompt-file "<ABS_FOLLOWUP>"
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" status --cli grok --cwd "<ABS_CWD>"
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" extend --id "<JOB_ID>"
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" extend --id "<JOB_ID>" --timeout 600000
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" sessions --cli grok --cwd "<ABS_CWD>"
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" extract --file "<jsonl>" --max-chars 8000
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" config
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" config get claude.settings
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" config set claude.settings.cpa "<ABS_SETTINGS_JSON>"
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" config set claude.settings.official "<ABS_SETTINGS_JSON>"
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" run --cli claude --cwd "<ABS_CWD>" --settings cpa --prompt-file "<ABS_BRIEF>"
```

Default: omit `--model` and `--effort`. The child CLI uses its own default. Do not invent an id and do not keep a roster in this skill. If the user named a model, pass `--model <id>` (and `--effort` if they named that too), or put vendor flags after `--`.

**agy is the one exception**: print mode has no default model of its own, so omitting `--model` sends `gemini-4-neon-high` (Neon). Pass `--model` for any other id from `models --cli agy`.

Optional probe only: `models --cli grok|cursor|codex|agy` wraps that vendor's list command (`grok models`, `cursor-agent models`, `codex debug models` slugs, `agy models`). Claude has no list command — `models --cli claude` returns `unsupported`.

### Background and stop

Put long `run`/`resume` in the **host's background shell** when that host can park a tracked task (Grok `background: true`, Claude bash bg). **Codex as host** often cannot wake a new turn when a background shell exits — one long foreground `exec` is fine, and then this host cannot `extend` (another session can). Either way: **do not poll**. The result is not lost.

**Two different timeouts (此 timeout 非彼 timeout).** Confusing them is how a still-working child gets killed and the run is wasted.

| Layer | What | Default | Can `extend`? |
|---|---|---|---|
| **Runner** | `--timeout` on this script. Kills the child CLI when the inner deadline hits (`partial`). | 3000000 ms (50 min) | **Yes.** `extend --id <jobId> [--timeout <ms>]` adds that many ms from now (omit `--timeout` → another 50 min). |
| **Host shell** | The coding agent's shell tool (`timeout` / `timeout_ms` / `yield_time_ms` / …). Wraps `node` → child. | Host-specific | **No.** Set this **longer than you will ever need**, once, before `run`. |

Host shell is the hard cap. `extend` cannot move it. If the shell dies, the whole tree dies, inner deadline does not matter. **Set the host to the ceiling, not to 50 min.** 2 h is too short once you `extend` even once. Prefer unbounded; if the tool requires a number, **10 h (36000000 ms)**.

If you see the child still working (`status` shows `running`, or the user says so) and the **runner** deadline is close: `extend --id <jobId>` (another 50 min). If you can see the finish (last test file, linking), `--timeout 600000` (10 min) is enough — do not add hours. Do not loop-extend on a timer. In-flight `jobId` is on `status` (`status: "running"`) — the `run` JSON only arrives when the child exits.

**Per harness (host shell):**

- **Grok** (`run_terminal_command`): `background: true` + **omit / `timeout: 0`** → unbounded (best). Positive `timeout` is a kill-backstop (Job Object). If you must pass a number, `36000000` (10 h, tool max). Never 50 min / 2 h "to match" the runner.
- **Claude Code** (`Bash` + `run_in_background`): background usually until the process exits; FG budget may auto-background instead of kill. Still do not rely on a short FG cap.
- **Codex** (`functions.exec`): one long foreground call. `yield_time_ms` yields without killing; `timeout_ms` on `shell_command` **does** kill. If you set `timeout_ms`, use 10 h, not 50 min. Same-turn Codex cannot `extend`; another session can.

When the script exits, stdout is **one JSON object**. `status` / `show` / the job record also keep `result`. A host that wakes will see that JSON; a host that does not can `status` / `show` later. Same payload.

Same wrap for every child: let the process finish, parse its machine output in this runner, print **one** JSON to the host. Never forward the child's stream into the host shell.

| Child | What we wait on | `sessionId` | `result` |
|---|---|---|---|
| Grok | live ACP (`agent stdio`) until the job is idle. `--schema` stays one JSON object | `session/new` id (one-shot also pre-assigns `--session-id`) | last turn's text |
| Claude | live stream-json until the job is idle. `--schema` stays one JSON object | pre-assigned `--session-id` | last turn's `.result` |
| Cursor | one JSON object per turn. `send` resumes | `chat_id` / `session_id` | last turn's `.result` |
| Codex | live `app-server` until the job is idle. `--schema` stays `exec --json` | thread id | last turn's `agent_message` |
| agy | live stream-json until the job is idle (`-p=` plus stdin user events). `--schema` stays one JSON object | `conversation_id` on the startup `init` event | last turn's `result.response` |

Do **not** peek mid-run for NDJSON; there is none in the host shell. Want tools, thoughts, or command dumps? `list --cli <name> --cwd "<ABS_CWD>"` then Read/Grep **slices** of a non-null `path` (Grok `updates.jsonl`, Claude project jsonl, Cursor `agent-transcripts`, Codex `rollout-*.jsonl`). Never slurp. `extract --file` if you only want spoken turns. Claude/Cursor/Grok store transcripts in a folder named after that cwd. Codex does not — rollouts live under `~/.codex/sessions/YYYY/MM/DD/`; discovery checks file activity and filters transcript cwd. agy is **not text**: each conversation is a SQLite db at `~/.gemini/antigravity-cli/conversations/<id>.db` (`GEMINI_HOME` names that `.gemini` folder itself). Do not Read/Grep or `extract` that `path`; ask the child to summarize instead.

To cancel: **stop that host background shell** (or the foreground exec). The child CLI is in the same process tree (`pwsh`/`bash` → `node` → grok/claude/cursor) and dies with it. Do not add a second stop/log layer in this script.

Need prior chat as context: put the **jsonl/transcript path** in the child prompt (or `sessions --cli` to find it). The child should Read/Grep **slices**, never slurp the whole file, never treat it as its own `--resume`. Do not convert Claude jsonl into a Grok/Codex native session. Searching “did we already fix this” is `deja`. `extract` is optional only when the raw file is unreadable event soup — write a small text file the child can Read; do not paste it into the `run` prompt.

## Flags

| Flag | Meaning |
|---|---|
| `--prompt-file <path>` | Task brief from a file. Prefer this over `$(cat …)` / a huge quoted prompt. `--file` is **extract only**. |
| `--schema <file>` | JSON Schema object. Grok/Claude/agy `--json-schema` (inline JSON). Codex `--output-schema` (file). Cursor: not supported — put the shape in the brief. |
| `--worktree` | New extra checkout from **this HEAD**, under `<repo>/.cli-delegate/worktrees/`. Same git objects, separate files. Does not copy uncommitted files. |
| `--worktree-name <slug>` | Named lane (implies `--worktree`). A **persistent parallel environment** you `resume` into. Two names = two lanes. |
| `--allow-stale` | Hide the “this lane is behind source HEAD” warning. |
| `--last` / `--resume-last` | Most recently updated native or recorded session for this cwd+cli |
| `--resume <id>` | Continue that session; use an ID from `list` or a previous result |
| `--limit <N>` | Maximum rows for `list` / `sessions`; positive integer, default 20 |
| `--fresh` | Force a new session |
| `--read-only` | Review/plan, no edits |
| `--settings <name\|file>` | Claude `--settings` overlay. A **name** from `config.json`, or a JSON path. **Omit** to leave Claude on its own default layers. |
| `--model` / `--effort` | Optional. Omit unless the user named them. agy: omitting `--model` sends `gemini-4-neon-high`. |
| `--allow-nested` | Override same-host refusal |
| `--timeout <ms>` | `run`: first slice, default 50 min. `extend`: extra ms from now, default 50 min. Prefer 10 min (`600000`) when the child is clearly finishing. |
| `-- …` | Extra argv forwarded to the child CLI (after the prompt) |

`resume` with no id: one discovered session for this cwd+cli → that id; none → error; **two or more → error with `candidates`**. Pass `--resume <sessionId>` or, when the user wants the latest, `--last`. Selection uses the same candidates as `list`. `--fresh`, explicit ID and `--last` are mutually exclusive. A recorded worktree is automatically reused when its session is resumed.

### Worktrees are parallel environments

A worktree is a second working copy of the same repo (same objects, different folder + usually `cli-delegate-<slug>`). The child CLI's `--cwd` is that folder. Vendor transcripts (Claude `projects/<encoded-cwd>`, Grok session groups, Cursor `projects/…`) are keyed by **that** path. Delete the folder and you can still have the jsonl, but `resume` has nowhere to land until you reattach.

`--worktree-name ui` is a **continuous lane**, not a temp sandbox: keep using it across `run`/`resume` like a feature branch next to main. A new `run` (not `resume`) on a **clean** lane with no unique commits fast-forwards to source HEAD (sync with the checkout you passed). Unique commits stay; JSON `warnings` say the lane diverged. `resume` never fast-forwards — that would move the branch under a live session.

Do **not** try to keep the child's session under the host cwd and only mention a worktree in the prompt. Isolation is `--cwd` on the child. Prompt-only “please use a worktree” still writes the host tree.

| Situation | Flag |
|---|---|
| Read-only review of the current tree | `--read-only`, no `--worktree` |
| Host is already in a git worktree you made | `--cwd` that tree, no `--worktree` |
| One-shot write, then merge and forget | `--worktree` |
| Ongoing parallel branch you will resume | `--worktree-name feature-x` |
| Two parallel environments at once | two names, e.g. `ui` and `api` |

If the named **directory** is gone but branch `cli-delegate-<slug>` remains, the next `--worktree-name` **reattaches** it. It does not `git worktree add -B`.

### Worktree cleanup (host git, rare)

Default: **do not delete**. Removing the checkout breaks further `resume` into that session until you reattach the branch.

Only remove a path after **all** of: the work is merged or you are discarding it; you will not `--resume` that `sessionId`; for a named lane, you are done with that environment.

```bash
git worktree list
git worktree remove "<worktreePath>"   # from the job JSON
git worktree prune
```

Keep `cli-delegate-<slug>` if you might reattach. After the branch is fully merged and the session is retired: `git branch -d cli-delegate-<slug>`. Do not `git worktree add -B`.

## User config

Jobs live under `%LOCALAPPDATA%/cli-delegate` or `~/.local/share/cli-delegate` (`CLI_DELEGATE_HOME` overrides). **User config** is `config.json` in that same folder. Hand-copy `config.example.json` from this skill if you are creating it by hand. Inspect with `config`; change with `config get` / `config set`.

This file is a **named directory of Claude `--settings` JSON files**. Look up the link here. Do not hunt under `~/.claude` for a path the user already named.

| Key | Meaning |
|---|---|
| `claude.settings` | Map of name → absolute path (`config get claude.settings`) |
| `claude.settings.<name>` | One file. Names are yours (`cpa`, `official`, …). |

When the user points at a settings file, store it once: `config set claude.settings.<name> "<ABS>"`. Next time they say that name, `config get` then `run --cli claude --settings <name>`. `--settings` with a raw path still works.

**Omit `--settings`** unless the user asked for a specific overlay. No flag means Claude's own default layers (whatever `claude` would load without `--settings`). Do not auto-apply a stored file.

`config` / `config get` report `exists` for each stored path (missing is OK to remember). `run --cli claude --settings …` fails if that file is gone. Nested Claude is allowed only when this run actually passes `--settings`.

## Not a team runtime

Do not turn this into Teams / mailbox / wait / fan-in. Tools like Orca and Herdr already do persistent multi-agent collaboration. This skill is **one child CLI, run or resume, then stop**. Complementary to host subagents, not a replacement for a team bus.

## Response

```json
{
  "status": "success",
  "cli": "grok",
  "sessionId": "...",
  "jobId": "run-...",
  "continued": false,
  "result": "...",
  "warnings": [],
  "worktreePath": null,
  "turns": [{ "index": 0, "trigger": "initial", "status": "completed", "result": "..." }],
  "messages": []
}
```

`status`: `success` | `partial` (timeout) | `error`. Use `result` — extracted per child CLI, last spoken message only. Wire events stay in the vendor jsonl. Keep `sessionId` from `run` and pass `--resume <sessionId>` on the next turn whenever this cwd+cli might have more than one child. Bare `resume` only auto-picks if exactly one session is discovered. `continued` is true on resume.

`--schema` constrains the **child CLI** (Grok/Claude tool or Codex `text.format`). It is not a retry loop inside this runner. Treat `result` as a claim; re-run tests in the host tree yourself.

## Host notes

- Two timeouts: runner `--timeout` (50 min, `extend` can add more) vs host shell (set once to the ceiling: Grok omit/`timeout: 0`, else 10 h). Cancel by stopping the host shell.
- Do not assume every host will ping you when the child exits. Grok and Claude usually will; Codex often will not. Read stdout JSON if you were waiting; otherwise `status` / `show`.
- The host does not drive a permission TUI. Write mode auto-approves; `--read-only` refuses writes. Codex write is full access (`danger-full-access` / `--dangerously-bypass-approvals-and-sandbox`; its workspace-write sandbox blocks `.git`). Claude write on the live path is `--permission-mode bypassPermissions`. Grok write passes `--always-approve`. agy write passes `--dangerously-skip-permissions` (`--mode accept-edits` would still stop on non-edit tools); `--read-only` is `--mode plan`.
- agy has no `--cwd` flag: `--cwd` / `--worktree` land as the child's spawn directory. A live run sends the prompt on stdin (`-p=` so `-p` does not swallow the next flag). `--schema` still passes the prompt with `-p` on argv.
- Windows: `cursor-agent`, never bare `agent` (collides with Grok).
- Windows Git Bash: the `node` path must use forward slashes (`C:/Users/...`), not backslashes. Do not wrap the child CLI in `bash.exe`. Python one-liners in Git Bash often print GBK as mojibake — set `PYTHONIOENCODING=utf-8` and `PYTHONUTF8=1`, or use `pwsh`.
- State: `%LOCALAPPDATA%/cli-delegate` or `~/.local/share/cli-delegate` (`CLI_DELEGATE_HOME`). User config is `config.json` there — see **User config**.
