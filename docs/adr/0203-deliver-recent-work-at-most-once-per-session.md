---
status: accepted
---

# Deliver recent-work notes at most once per Session

`firstPromptRecentWork` (ADR-0164) is intended to attach up to three recent-work notes
from other Sessions of the Project only on a new Session's first prompt. Previously it
checked `SELECT count(*) FROM capture_events WHERE session_id = ? AND event_kind = 'UserPromptSubmit'`
and returned notes whenever `count <= 1`, assuming the current prompt might or might not
have been imported yet.

In production, Hooks write captured events asynchronously to the Capture Inbox, and the
Worker imports them 1–30+ seconds later (especially during idle backoff). As a result:

- On turn 1, the turn-1 event is still in the Inbox (`count = 0 <= 1`), so recent work is
  injected.
- On turn 2, turn 1 is in SQLite while turn 2 is still in the Inbox (`count = 1 <= 1`),
  so the exact same 3 notes (~850 characters) are injected a second time.
- When multiple prompts arrive before the Worker imports the Inbox, recent work repeats
  3 to 7 times in the same Session.

Replay over 7 days of live production `capture_events` (2026-12-07 to 2026-12-14) showed
**65 of 65 multi-turn Sessions (100.0%)** received duplicate `<memstore-recent-work>`
injections (63 twice, 1 three times, 1 seven times; 71 redundant injections total across
Claude Code, Antigravity and Codex).

## Decision

- `firstPromptRecentWork` records delivery using an exclusive per-Session marker file at
  `<runtime>/state/recent-work-shown/<sha256(sessionId)>` (`writeFile(..., { flag: "wx", mode: 0o600 })`),
  following the same cross-process Hook marker pattern as `excluded-roots.ts` (ADR-0173).
- Before reading SQLite, `firstPromptRecentWork` checks the marker; if present, it returns
  `undefined` immediately with no database read.
- As a fallback for pre-existing Sessions, it also checks both `capture_events`
  (`UserPromptSubmit`) and synchronous `retrieval_receipts` (`caller_kind = 'user_prompt'`),
  returning `undefined` if either count exceeds 1.
- Concurrent Hooks for the same Session race on `O_EXCL` (`wx`), so at most one delivers.
- `runNextRecentWorkStep` prunes marker files older than `recent_work_days` alongside
  expired `recent_work_notes`.

## Verification

- Regression tests in `tests/integration/dreaming/recent-work.test.ts` cover Inbox-delayed
  multi-turn delivery, concurrent Hook races, `retrieval_receipts` fallback and marker
  expiration pruning.
- Replaying the 65 live multi-turn Sessions from 2026-12-07 to 2026-12-14 reduces
  duplicate recent-work injection from **100.0% (65/65, 136 total / 71 redundant)** to
  **0.0% (0/65, 65 total / 0 redundant)**.
