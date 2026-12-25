Read this before starting named workers, when choosing an effort level or an account, or when a worker is `lost`.

## What happens

`run --name <worker> --detach` starts the runner in a process of its own and returns as soon as it has taken the job, or with the error it ended on. From then on everything is a file under `%LOCALAPPDATA%/cli-delegate/jobs/<jobId>/`. A host that was restarted runs `status 'app-*'` and `watch 'app-*'` and is back where it was.

| Command | |
|---|---|
| `watch <pattern>…` | Prints one block per event until killed: `started`, `report`, `answered, goes on`, `finished`, `lost`. The place is kept per set of patterns: the next `watch` of the same names begins with what was missed. The first one leaves out workers that had already finished. `--once` ends after the first news. |
| `wait <pattern>…` | Ends when all of them have ended and prints their final JSON. `--timeout <ms>` returns earlier with `status: "running"`. |
| `status <pattern>…` | A short row each: status, minutes, `waiting` messages, `quietSeconds` since the child last did anything, `said` (its last sentence; Codex only). |
| `show <name>` | The job, its whole last answer, and all its reports. |
| `send --id <name> --mode now\|next\|interrupt` | A running worker gets the message (modes: [send-and-jobs.md](send-and-jobs.md)). One that has ended goes on in its session. |
| `stop <pattern>…` | Ends the current turn, then the process. The session stays. |
| `report --id <name>` | For the worker itself. |

A pattern is a name, a job id, or a name with `*`. Quote it, or the shell expands it. A name always means its newest job.

`lost` means the runner died without a result: the computer restarted, or someone killed it. Files and commits are still there. `send` continues the session; say what may have been cut off and let it check its working tree first.

`quietSeconds` of several minutes is normal in a long build. Look at `said` and the worktree before calling it stuck. Do not poll `status` on a timer; `watch` speaks up.

## The brief

The worker knows nothing of your conversation. Write to a file:

- the goal, and what "done" means, in checks it can run itself
- its one work folder, the branch, and what it must not touch
- which files and documents to read first, instead of retelling them
- what is already decided and already ruled out
- what the final answer must contain: commits, what was verified, what was not

Leave out how to report; the runner adds that. To carry on from an earlier conversation, give a short written state plus where the old transcript is. An id alone sends the worker through megabytes to find out what one paragraph says.

One worker per worktree. Two that write in one folder overwrite each other. `--worktree-name <slug>` makes one, or pass your own folder as `--cwd`.

A report or an answer is a claim. Check the commit and rerun the decisive test before building on it.

## Effort for Codex (gpt-6.3-astra)

| Level | For |
|---|---|
| `low`, `medium` | Mechanical work with a fixed recipe: renames, moving files, running a list of checks |
| `high` | The usual choice when the brief says what to build and how it is checked |
| `xhigh` | Default when omitted. Concurrency, state machines, several modules at once, a cause that is not known yet, reviews |
| `max` | One hard question that `xhigh` got wrong or where a mistake is expensive |
| `persistent` | Long work with a check to run until it passes. It keeps going by itself, so the brief needs a clear end |
| `ultra` | Hands parts to its own sub-agents. Avoid it for a worker: you cannot see or talk to those, and they share its folder |

Higher levels use more of the account's allowance and take longer. Raise one step when a worker missed something, rather than starting high everywhere. Other models have other levels: `models --cli codex`.

## Accounts

Without `--account` a Codex worker uses `~/.codex`, whatever account is signed in there at that moment. If an account switcher changes that folder while a worker runs, the worker may be signed out when its login is next renewed. For long work and for spreading over several subscriptions give each account its own folder:

```bash
node "$D" config set codex.accounts.second "<ABS_FOLDER>"
node "$D" run --cli codex --account second --name app-login --detach --cwd "<ABS>" --prompt-file "<ABS_BRIEF>"
```

A worker keeps its account when it is continued. A failed turn names the vendor's reason; `usageLimitExceeded` means this account is used up. Another account can only continue the same session when both folders share one `sessions` directory.
