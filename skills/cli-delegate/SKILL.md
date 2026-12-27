---
name: cli-delegate
description: Spawn grok, cursor-agent, claude, codex, or agy (Antigravity) as a child CLI. Use to delegate to another coding CLI, run several named workers in the background and talk to them while they work, list recent sessions, resume or continue previous work, or run a second opinion without a fresh chat.
---

# CLI Delegate

Three ways to use it. Same script, same JSON stdout.

| Mode | Command | When |
|---|---|---|
| Fire-and-forget | `run` | New child thread. One prompt, take `result`, stop. |
| Continue | `resume` | Same cwd+cli thread. Follow-ups, multi-turn, "keep going". |
| Worker | `run --name <worker> --detach` | Longer or parallel work. Returns at once, survives this host, reports while it works, is addressed by name. |

`run` still records the session. Later `resume` can pick it up. That does not make `run` a continuing turn — only `resume` (or `run --resume` / `--resume-last`) continues.

Unrelated new work: `run --fresh`, never `resume` onto the last thread.

Do **not** spawn the same CLI as this host unless the user passed Claude `--settings` (a stored name or a file) or `--allow-nested`. agy has no host marker to detect, so nothing blocks `--cli agy` from an agy host — do not do it on purpose.

Claude, Codex, Grok, and agy `run` / `resume` keep one child process open and can take more turns until the job is idle. Cursor, and any run with `--schema`, stay one-shot: the child exits after each turn.

This skill is for **host agents** (Claude Code, Codex, Grok, Cursor), not a human CLI.

The runner is `scripts/cli-delegate.mjs` in the same folder as this `SKILL.md`. Call it with `node` and an **absolute path**. Parse JSON on stdout. No interactive TUI.

## Workers

```bash
D="/absolute/path/to/this-skill/scripts/cli-delegate.mjs"
node "$D" run --cli codex --name app-login --detach --cwd "<ABS_WORKTREE>" --prompt-file "<ABS_BRIEF>"
node "$D" watch --once 'app-*'             # waits for news, prints it, ends. Run it in the background
node "$D" send --id app-login --mode now --prompt-file "<ABS_TEXT>"
node "$D" status 'app-*'                   # one short row per worker
node "$D" stop app-login
```

- Give the workers of one job a common prefix (`app-*`), so one `watch` covers them and nobody else's.
- To hear from them: `watch --once` in a background shell that wakes you when it ends (Claude Code: `Bash` with `run_in_background`). Read the news, start it again; nothing in between is lost. Do not poll `status`.
- `send` also continues a worker that finished, was stopped, or was lost: same session, model, effort, account and folder.
- The worker is told how to report. Do not put that in the brief.
- Workers do not see each other's files unless you give them the same folder. Writing workers each get their own worktree.

Everything else about them: [references/workers.md](references/workers.md).

## How to call it

When the user asks what recent sessions exist, use `list` (`sessions` is an alias). It is read-only and does not start a child. Default scope is the current working directory; pass `--cwd` for another project. Omit `--cli` to list all five backends, or supply it to filter. `--limit` defaults to 20.

Short quoted prompts are fine; a real task brief goes in `--prompt-file`. Write jobs that must not touch the host tree: `--worktree`. Structured answers: `--schema`.

`send` returns when the message is queued. It does not wait for the child.

```bash
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" list --cwd "<ABS_CWD>" --limit 10
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" list --cli grok --cwd "<ABS_CWD>" --limit 5
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" run --cli grok --cwd "<ABS_CWD>" --prompt-file "<ABS_BRIEF>"
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" run --cli grok --cwd "<ABS_CWD>" --worktree-name ui --prompt-file "<ABS_BRIEF>"
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" resume --cli grok --cwd "<ABS_CWD>" --last --prompt-file "<ABS_FOLLOWUP>"
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" resume --cli grok --cwd "<ABS_CWD>" --resume "<SESSION_ID>" --prompt-file "<ABS_FOLLOWUP>"
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" send --id "<JOB_ID>" --mode now|next|interrupt --prompt-file "<ABS_TEXT>"
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" status --cli grok --cwd "<ABS_CWD>"
```

## Background

The host shell timeout around `node` is the hard cap (`extend` cannot move it); the runner `--timeout` defaults to 50 min and can be extended. Do not poll. Table and per-host shell syntax: [references/send-and-jobs.md](references/send-and-jobs.md).

## Response

Stdout is one JSON object. Use `status` (`success` | `partial` | `error`), `result`, `sessionId`, and `jobId`.

```json
{
  "status": "success",
  "sessionId": "...",
  "jobId": "run-...",
  "result": "..."
}
```

Full object (`turns`, `messages`, `continued`, `warnings`, `worktreePath`): [references/send-and-jobs.md](references/send-and-jobs.md).

## Where the details are

Read a file only when that case comes up.

- [references/team.md](references/team.md) — leading several workers, shared brief template, separate reviews and merging in batches.
- [references/workers.md](references/workers.md) — named workers: what a brief needs, `watch` / `wait` / `stop` / `report`, accounts, which effort level, what is lost and what is not.
- [references/send-and-jobs.md](references/send-and-jobs.md) — `send` modes and each CLI's fallback, `turns` / `messages`, timeout / `extend`, per-host shell, cancel, and the full result JSON.
- [references/flags.md](references/flags.md) — every flag, `resume` with no id, and how `list` picks a row.
- [references/worktrees.md](references/worktrees.md) — parallel checkouts (`--worktree-name`), fast-forward, reattach, and cleanup.
- [references/config-and-hosts.md](references/config-and-hosts.md) — user config and Claude `--settings`, host notes, transcript paths, agy exceptions, and `models`.
