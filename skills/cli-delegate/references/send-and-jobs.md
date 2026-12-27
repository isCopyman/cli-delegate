Read this before `send`, before a long background `run` or `resume`, or when you need `extend`, `turns`, `messages`, or the per-host shell timeout.

### Send into a running job

`send` returns when the message is queued. It does not wait for the child.

```bash
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" send --id "<JOB_ID>" --mode now|next|interrupt --prompt-file "<ABS_TEXT>"
```

Repeat `--id` to deliver one message concurrently to several workers. For example, `send --id app-login --id app-api --mode now --prompt-file context.md --prompt-file change.md` delivers both files to **both** workers. Send separate commands for different assignments. A multi-target response has `results` in input order with each requested `id` and its receipt or error. Repeated names, case variants and IDs resolving to the same job share one delivery and the same receipt. Any failure sets exit code 1 without cancelling the others. A single target keeps the original receipt.

| `--mode` | When a turn is running | When nothing is running |
|---|---|---|
| `now` | Inject at the next tool boundary. The same turn's reply includes this text. | Same as `next`. |
| `next` | New turn after the current one, same session. | Start that turn now. |
| `interrupt` | Stop the current turn, then start a new turn with this text. | Same as `next`. |

Cursor and `--schema` cannot inject. `now` is accepted and run as `next`; the receipt and `messages[].delivery` say `fallback-next`. `next` waits for the child to exit, then resumes. `interrupt` kills the child, then resumes.

agy cannot inject mid-turn. `now` is accepted as the next turn; the receipt says `fallback-next`. `next` (and that fallback) writes a user line to the open stdin. agy queues those lines and runs them in order on the same process. `interrupt` kills the process and starts another with `--conversation` and the id from the startup `init` event, then sends this text. The conversation is kept.

`messages[].delivery` is `steered`, `queued`, `interrupted`, `fallback-next`, or `failed`. `status` adds `inboxPending` and `deliveries` (last 10). A finished unnamed job returns `error: "job_finished"` — use `resume`. A finished **named** job goes on in its session, detached; the receipt says `status: "resumed"` and carries the new `jobId`. The runner exits once, when no turn is running and the inbox is empty. `--timeout` and `extend` cover the whole job. On timeout the current turn stops, later messages stay queued, and `status` is `partial`.

The final JSON keeps the old fields. `result` is the last turn's reply. Also: `turns` (`index`, `trigger` of `initial` or a message id, `status`, `result`) and `messages` (`messageId`, `mode`, `delivery`, `at`).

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

```bash
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" extend --id "<JOB_ID>"
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" extend --id "<JOB_ID>" --timeout 600000
```

To cancel: `stop <name|jobId>`. It ends the current turn first, so the session stays usable, and the job ends as `stopped` (exit 130). Stopping the host background shell also works for a run that is not detached: the child is in the same process tree and dies with it.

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

`status`: `success` | `partial` (timeout) | `stopped` | `error`. On `error`, `error` holds the vendor's own reason when it gave one (`usageLimitExceeded: …`). `status` additionally shows `lost` for a job whose runner is gone without a result. Use `result` — extracted per child CLI, last spoken message only. Wire events stay in the vendor jsonl. Keep `sessionId` from `run` and pass `--resume <sessionId>` on the next turn whenever this cwd+cli might have more than one child. Bare `resume` only auto-picks if exactly one session is discovered. `continued` is true on resume.

`--schema` constrains the **child CLI** (Grok/Claude tool or Codex `text.format`). It is not a retry loop inside this runner. Treat `result` as a claim; re-run tests in the host tree yourself.
