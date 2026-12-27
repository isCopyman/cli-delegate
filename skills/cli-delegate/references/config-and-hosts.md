Read this for user `config.json` and Claude `--settings`, host permission or path notes, transcript locations, the agy listing and default-model exceptions, or `models`.

## User config

Jobs live under `%LOCALAPPDATA%/cli-delegate` or `~/.local/share/cli-delegate` (`CLI_DELEGATE_HOME` overrides). **User config** is `config.json` in that same folder. Hand-copy `config.example.json` from this skill if you are creating it by hand. Inspect with `config`; change with `config get` / `config set`.

This file stores Claude `--settings` links, Codex login folders and optional Codex defaults. Look up the link here. Do not hunt under `~/.claude` for a path the user already named.

| Key | Meaning |
|---|---|
| `claude.settings` | Map of name → absolute path (`config get claude.settings`) |
| `claude.settings.<name>` | One file. Names are yours (`cpa`, `official`, …). |
| `codex.fast` | Boolean. `config set codex.fast true` enables fast mode by default. |
| `codex.effort` | Level. For example, `config set codex.effort high`. |
| `codex.accounts.<name>` | One folder holding one Codex login (`CODEX_HOME`). Relative folders in `config.json` resolve from its directory. `run --cli codex --account <name>` uses it. |

For Codex `run` and direct `resume`, explicit flags win over configuration. With neither, effort is `xhigh` and the service tier is left to Codex. For `send` to a finished worker, explicit `--fast` / `--no-fast` and `--effort` win, then the worker's saved values (including false), then configuration for missing values. The choices persist on that worker. A running turn keeps its settings. Use `config set codex.fast null` or `config set codex.effort null` to remove a default.

`quota` works offline. It checks the ten most recently modified rollouts in each Codex home, including the default (`account: null`). It returns the newest recorded `rate_limits` sample time (`at`) and usage, window length and reset time for the primary and secondary windows. Times are UTC. Missing data is null. This can be stale. Homes sharing a sessions folder see the same samples. It never checks login files.

A login folder is used in place. Never copy an `auth.json` into a second folder: the vendor renews a login by replacing it, and the copy that renews second is refused. Another account needs its own `codex login` with `CODEX_HOME` set to its folder, or a folder an account manager keeps for it.

When the user points at a settings file, store it once: `config set claude.settings.<name> "<ABS>"`. Next time they say that name, `config get` then `run --cli claude --settings <name>`. `--settings` with a raw path still works.

**Omit `--settings`** unless the user asked for a specific overlay. No flag means Claude's own default layers (whatever `claude` would load without `--settings`). Do not auto-apply a stored file.

`config` / `config get` report `exists` for each stored path (missing is OK to remember). `run --cli claude --settings …` fails if that file is gone. Nested Claude is allowed only when this run actually passes `--settings`.

```bash
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" config
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" config get claude.settings
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" config set claude.settings.cpa "<ABS_SETTINGS_JSON>"
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" config set claude.settings.official "<ABS_SETTINGS_JSON>"
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" run --cli claude --cwd "<ABS_CWD>" --settings cpa --prompt-file "<ABS_BRIEF>"
```

## Models and the agy / Codex defaults

Default: omit `--model` and `--effort`. The child CLI uses its own default. Do not invent an id and do not keep a roster in this skill. If the user named a model, pass `--model <id>` (and `--effort` if they named that too), or put vendor flags after `--`.

**Two exceptions:**
- **agy**: print mode has no default model of its own, so omitting `--model` sends `gemini-4-neon-high` (Neon). Pass `--model` for any other id from `models --cli agy`.
- **Codex**: the user's pick for delegated work. Omitting `--model` sends `gpt-6.3-astra`, omitting `--effort` uses `codex.effort` or `xhigh`. Pass either to override; which level for what is in [workers.md](workers.md). Levels go to Codex as written, and each model lists its own in `models --cli codex`.

Optional probe only: `models --cli grok|cursor|codex|agy` wraps that vendor's list command (`grok models`, `cursor-agent models`, `codex debug models` slugs, `agy models`). Claude has no list command — `models --cli claude` returns `unsupported`.

## agy listing

agy is the thin case. A delegated agy session is listed from this skill's own records (`source: delegate`). The native scan reads `~/.gemini/antigravity-cli/conversations/<id>.meta`, which the agy TUI writes with the conversation's cwd — **print mode writes no `.meta`**, so an agy conversation this skill did not start (or that another tool started non-interactively) will not show up. Do not go hunting in the `.db` files for it; ask the user for the id.

## Transcripts

Do **not** peek mid-run for NDJSON; there is none in the host shell. Want tools, thoughts, or command dumps? `list --cli <name> --cwd "<ABS_CWD>"` then Read/Grep **slices** of a non-null `path` (Grok `updates.jsonl`, Claude project jsonl, Cursor `agent-transcripts`, Codex `rollout-*.jsonl`). Never slurp. `extract --file` if you only want spoken turns. Claude/Cursor/Grok store transcripts in a folder named after that cwd. Codex does not — rollouts live under `~/.codex/sessions/YYYY/MM/DD/`; discovery checks file activity and filters transcript cwd. agy is **not text**: each conversation is a SQLite db at `~/.gemini/antigravity-cli/conversations/<id>.db` (`GEMINI_HOME` names that `.gemini` folder itself). Do not Read/Grep or `extract` that `path`; ask the child to summarize instead.

Need prior chat as context: put the **jsonl/transcript path** in the child prompt (or `sessions --cli` to find it). The child should Read/Grep **slices**, never slurp the whole file, never treat it as its own `--resume`. Do not convert Claude jsonl into a Grok/Codex native session. Searching “did we already fix this” is `deja`. `extract` is optional only when the raw file is unreadable event soup — write a small text file the child can Read; do not paste it into the `run` prompt.

## Where it stops

Named workers cover what a host's own subagents do: start, talk, hear back, stop. There is no task board, no dependency graph and no shared memory between workers; the host plans and merges. Orca and Herdr do persistent multi-agent collaboration.

## Host notes

- Two timeouts: runner `--timeout` (50 min, `extend` can add more) vs host shell (set once to the ceiling: Grok omit/`timeout: 0`, else 10 h). A detached run has no host shell above it. Cancel with `stop`.
- Do not assume every host will ping you when the child exits. Grok and Claude usually will; Codex often will not. Read stdout JSON if you were waiting; otherwise `status` / `show`.
- The host does not drive a permission TUI. Write mode auto-approves; `--read-only` refuses writes. Codex write is full access (`danger-full-access` / `--dangerously-bypass-approvals-and-sandbox`; its workspace-write sandbox blocks `.git`). Claude write on the live path is `--permission-mode bypassPermissions`. Grok write passes `--always-approve`. agy write passes `--dangerously-skip-permissions` (`--mode accept-edits` would still stop on non-edit tools); `--read-only` is `--mode plan`.
- agy has no `--cwd` flag: `--cwd` / `--worktree` land as the child's spawn directory. A live run sends the prompt on stdin (`-p=` so `-p` does not swallow the next flag). `--schema` still passes the prompt with `-p` on argv.
- Windows: `cursor-agent`, never bare `agent` (collides with Grok).
- Windows Git Bash: the `node` path must use forward slashes (`C:/Users/...`), not backslashes. Do not wrap the child CLI in `bash.exe`. Python one-liners in Git Bash often print GBK as mojibake — set `PYTHONIOENCODING=utf-8` and `PYTHONUTF8=1`, or use `pwsh`.
- State: `%LOCALAPPDATA%/cli-delegate` or `~/.local/share/cli-delegate` (`CLI_DELEGATE_HOME`). User config is `config.json` there — see **User config**.
