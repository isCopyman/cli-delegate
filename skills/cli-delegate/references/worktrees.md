Read this before `--worktree` or `--worktree-name`, and before deleting a checkout.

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

```bash
node "/absolute/path/to/this-skill/scripts/cli-delegate.mjs" resume --cli grok --cwd "<ABS_CWD>" --resume "<SESSION_ID>" --worktree-name ui --prompt-file "<ABS_FOLLOWUP>"
```

### Worktree cleanup (host git, rare)

Default: **do not delete**. Removing the checkout breaks further `resume` into that session until you reattach the branch.

Only remove a path after **all** of: the work is merged or you are discarding it; you will not `--resume` that `sessionId`; for a named lane, you are done with that environment.

```bash
git worktree list
git worktree remove "<worktreePath>"   # from the job JSON
git worktree prune
```

Keep `cli-delegate-<slug>` if you might reattach. After the branch is fully merged and the session is retired: `git branch -d cli-delegate-<slug>`. Do not `git worktree add -B`.
