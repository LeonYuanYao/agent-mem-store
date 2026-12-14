---
status: accepted
---

# Prune kaboo-verified session files from a dedicated Codex eval home

ADR-0189 moved MemStore's background `codex exec` calls (dreaming, Luna, Terra
retrieval judge, and recall-audit labeling) into a dedicated Codex home such as
`~/.codex-eval` without `--ephemeral` so kaboo can count their token usage.
Because these calls run dozens of times per day, `~/.codex-eval` grows steadily
(by 2026-12-14: 1.18 GB total — 3,732 rollout `.jsonl` files occupying 672.7 MB
in `sessions/`, plus 503.7 MB in Codex's own `state_5.sqlite` and
`thread_history_1.sqlite`).

Kaboo tracks every ingested session file in
`~/.local/share/kaboo/ingest-file-snapshot.json` (`version`, `files[path]`
with `source`, `size`, `mtime_ns`, and parsed `sessions`) and uploads
incremental 30-minute buckets (`last_run.upload_acknowledged = true`). Deleting
an old session file after kaboo has already ingested it at its final size leaves
reported usage intact (the snapshot already retains 1,243 entries whose files
were previously cleaned up from `~/.codex/sessions` and `~/.claude/projects`),
whereas moving or renaming files is forbidden because kaboo indexes by path.

Decision:

- Add `src/luna/codex-session-cleanup.ts` (`pruneCodexEvalSessions`) and a
  dry-run-by-default CLI script `scripts/prune-codex-eval-sessions.ts`
  (requiring `--apply` to delete).
- Enforce strict fail-closed safety invariants before unlinking any file:
  1. Never run against the user's own `~/.codex` (compared by `realpath`).
  2. Fail closed (`snapshot_unavailable`) if kaboo's `ingest-file-snapshot.json`
     is missing, unreadable, or malformed.
  3. Only scan regular `.jsonl` files whose real path lies inside
     `<codexHome>/sessions/`; never follow symlinks, never move or rename files,
     and never touch `auth.json`, `config.toml`, `skills/`, or Codex's SQLite
     state databases (whose size is reported separately as `unmanagedStateBytes`).
  4. Require every candidate file to be older than `retainDays` (default `14`
     days), older than the snapshot's own `mtime`, and present in
     `snapshot.files` with `source === "codex"`, non-empty `sessions`, exact
     final `size` match, and `mtime_ns` match (within 1,000 ns to accommodate
     IEEE-754 float64 precision on 19-digit nanosecond timestamps).
  5. Re-`lstat` immediately before `unlink` to guard against concurrent
     modifications, then prune now-empty date subdirectories bottom-up without
     ever removing `sessions/` itself.

Verification (2026-12-14):

- Unit tests (`tests/unit/luna/codex-session-cleanup.test.ts`) verify refusal
  of `~/.codex`, fail-closed snapshot checks, dry-run immutability, symlink/
  size-mismatch/mtime-mismatch/empty-sessions/too-recent skips, selective
  deletion, and empty date-dir pruning.
- Live dry-run against `~/.codex-eval` verified 3,732/3,732 session files match
  kaboo's snapshot at exact final size and mtime (`0` mismatches): at 14-day
  retention **1,674 files (294.8 MB)** are safely eligible; at 7-day retention
  **2,526 files (445.5 MB)** are safely eligible, with zero files modified
  during preview.
