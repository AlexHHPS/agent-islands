# Factory workspace retention

Run `node factory/server/cleanup-worker.mjs` from the source tree to inspect the current factory. The command only previews, even if the service has deletion enabled. It opens the existing SQLite database read-only and does not create a home, migrate the schema, signal processes, copy files or remove worktrees. Set `FACTORY_HOME` to inspect a different factory.

## Service settings

The service previews by default. Only after reviewing the preview, set `FACTORY_CLEANUP_ENABLED=1` in the factory service environment and restart the service to opt in. Unset it and restart to return to previews. Do not set it in the agent or recipe.

| Environment variable | Default hours after attempt end |
| --- | ---: |
| FACTORY_CLEANUP_READY_FOR_REVIEW_HOURS | 0 |
| FACTORY_CLEANUP_FAILED_HOURS | 24 |
| FACTORY_CLEANUP_CANCELLED_HOURS | 24 |

Use nonnegative decimal hours. Invalid values stop the sweep, not the queue. The worker runs at startup, after a job finishes and hourly. A minute check warns and requests an earlier sweep below 20 GiB (at most once per five minutes); this never shortens retention. Eligible orphan processes are stopped at job end even during retention.

In a project entry in `projects.json`, `cleanupCaptureDirs` replaces the default list:

```json
["screenshots", "public/gallery", "frontend/.access-shots", ".atelier"]
```

Use repository-relative directories, not globs. Include all ignored evidence you want to retain. Other ignored build outputs are disposable. A remaining `.factory-report` is also rescued. The worker does not remove branches, artifacts, containers, global caches or unregistered folders. It uses the project's Git registration, not directory names alone.

The service user needs Git, ps, lsof and access to the local Docker CLI when Docker is present. A failed inspection, open handle, mounted directory, unresolved session, dependent job, locked worktree, nested repository, submodule, unsupported file or failed verification keeps the directory. Inspect the job events (`cleanup.processes`, `cleanup.prepared`, `cleanup.skipped`, `cleanup.removed`) and the service log. The freed byte count is the observed change in available filesystem space, not an exact APFS allocation measurement. It is unknown after a crash between removal and event recording.

## Recovering a workspace

1. Find the saved paths in the job's artifacts or `cleanup.prepared` event. Each recovery set lives under `artifacts/JOB-n/attempt-nnn/recovery/<snapshot-id>/`. Use the registered set, not an incomplete directory left by a failed copy. The original validation manifest and review diff are not rewritten.
2. Create a fresh detached worktree from the exact `head` in `snapshot.json`. The job branch is retained. A supplementary `committed.patch`, when present, documents changes from the base to this head; do not apply it on top of the head.
3. From that worktree run `git apply --index /absolute/path/to/staged.patch` then `git apply /absolute/path/to/working.patch`, skipping absent or empty patches. This preserves staged and unstaged changes separately.
4. Restore the raw files under `files/` to their corresponding relative paths, including new files and ignored captures. Check modes and SHA-256 values against `snapshot.json`. Review the result with `git status` before doing further work.

To exercise deletion without touching production, run `node tests/factory-cleanup.test.mjs`. It creates temporary repositories and a private SQLite database and tests both worker modes.
