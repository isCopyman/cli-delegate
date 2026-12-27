# One lead, several workers

The lead sets direction, splits the work, checks the result and merges. Keep the lead free to read the first small diff while the other workers are still building. A wrong assumption is cheaper to catch there.

Give each writer a worktree and one independently testable change. Give each file one owner. If two features need a shared registry, have one worker land the registration hook first. Give the others that commit and let them add separate files.

## Dispatch

Put common rules in `shared.md`. Put the base commit, owned files, failure to reproduce, exclusions and acceptance command in each assignment. For example, one writer restores a draft after restart and another checks cancellation during upload.

```bash
node "$D" run --cli codex --name app-draft --detach --cwd "$DRAFT" --prompt-file shared.md --prompt-file draft.md
node "$D" run --cli codex --name app-upload --detach --cwd "$UPLOAD" --prompt-file shared.md --prompt-file upload.md
node "$D" watch --once 'app-*' --min-ms 540000 --events report,question,error,lost,finished --max-chars 1700
```

Leave that watch in a background shell and restart it after each batch. Include questions and errors so urgent decisions reach you early. Use `send --id app-draft --id app-upload --mode now --prompt-file base-update.md` for a shared change of base. Send private assignments separately.

Use Codex `high` for a clear brief, `xhigh` for concurrency, unfamiliar state or review, and `persistent` for a long checklist with a definite end. Reserve `--fast` for a worker blocking others. It spends allowance faster. Check `quota` before speeding up the whole team.

## Review and merge

Ask each writer to update from the agreed base and rerun focused checks before review. Start a fresh read-only conversation on the submitted commit. Give the reviewer the failure to look for and ask for a reproducible case. After a fix, send that case back to the same reviewer.

Treat reports as claims. Inspect the actual commit, check its scope and rerun the decisive test. Merge each accepted change promptly. Once a few changes are in, record the combined commit, close that batch to further edits and run the full suite once on that commit. Put later work in the next batch.

## Shared brief to copy

```text
Work only in the assigned checkout. Read its instructions and inspect the branch,
recent commits and local changes first. Preserve other people's edits.
Own only the assigned files. Reproduce the failure, add a failing check, fix it
and run focused checks. Decide reversible implementation details yourself.
Use temporary data and fake services. Stop only processes you started, by PID.
Commit small changes locally. Do not push, merge other branches or delegate.
Ask before spending money, touching accounts or real data, publishing,
changing agreed behavior or crossing another writer's file boundary.
Report a blocker with what you tried and the decision needed. Flag data loss
or misdelivery immediately. Otherwise report at milestones.
Finish with commit IDs, what changed, checks and results, and what remains unverified.
```
