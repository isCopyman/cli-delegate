Read this when you need a flag that is not in the short command list, when `resume` has no session id, or when more than one `list` row could match.

### Find and resume recent sessions

The list merges native transcripts and cli-delegate records, deduplicates by backend/session ID, and sorts by last update (not creation date). Rows include `cli`, `sessionId` (also `id`), `updatedAt`, `title` when available, `cwd`, `path`, and `source`. Recorded worktree sessions are included and resume reuses their checkout. A native transcript may live outside the delegate job history; `source: native` identifies it. Discovery does not guarantee the vendor still accepts every stored ID.

Show a compact list with backend, time, title/preview and ID. “Continue the latest Grok session” maps to `resume --cli grok --last`; `--resume-last` remains an alias. If the user selects a listed row, pass its exact `sessionId` and backend. If no backend is specified, inspect `list` first and use the selected row's backend. Multiple candidates without a selection or an explicit request for the latest require clarification. No sessions means report that result; do not silently create a new chat or continue one from another directory. A listing request alone does not authorize sending a follow-up. Same-host nesting still requires `--allow-nested` (or a Claude settings overlay).

### Start a child

```bash
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" which --cli grok
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" run --cli grok --cwd "<ABS_CWD>" --read-only --prompt-file "<ABS_BRIEF>"
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" run --cli grok --cwd "<ABS_CWD>" --schema "<ABS_SCHEMA_JSON>" --prompt-file "<ABS_BRIEF>"
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" sessions --cli grok --cwd "<ABS_CWD>"
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" extract --file "<jsonl>" --max-chars 8000
```

## Flags

| Flag | Meaning |
|---|---|
| `--prompt-file <path>` | Task brief from a file. Repeat on `run` or `send` to join files in order with two newlines. Prefer this over `$(cat …)` / a huge quoted prompt. `--file` is **extract only**. |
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
| `--model` / `--effort` | Optional. Omit unless the user named them. agy: omitting `--model` sends `gemini-4-neon-high`. Codex: omitting sends `gpt-6.3-astra` / `codex.effort` (fallback `xhigh`), and it also takes `ultra` and `persistent` (see workers.md). |
| `--fast` / `--no-fast` | Codex only. Twice the speed for twice the usage of the plan, or standard speed. On `run` / `resume`, or on `send` to a finished worker; it stays that way for that worker. It does nothing to a turn already running: `stop` the worker, then `send`. Omit both to use the saved worker speed on `send`, then `codex.fast` when configured. See [config-and-hosts.md](config-and-hosts.md). |
| `--name <worker>` | Name the job; every command that takes a job id takes the name. One running job per name. The child gets a note on how to `report`. |
| `--detach` | Return once the job has started. It has its own process and outlives this shell and host. Default `--timeout` becomes 12 h. |
| `--account <name>` | Codex: run on the login stored as `codex.accounts.<name>`. Omit for `~/.codex` (or `CODEX_HOME`). |
| `--allow-nested` | Override same-host refusal |
| `--timeout <ms>` | `run`: first slice, default 50 min. `extend`: extra ms from now, default 50 min. Prefer 10 min (`600000`) when the child is clearly finishing. |
| `-- …` | Extra argv forwarded to the child CLI (after the prompt) |

`resume` with no id: one discovered session for this cwd+cli → that id; none → error; **two or more → error with `candidates`**. Pass `--resume <sessionId>` or, when the user wants the latest, `--last`. Selection uses the same candidates as `list`. `--fresh`, explicit ID and `--last` are mutually exclusive. A recorded worktree is automatically reused when its session is resumed.
