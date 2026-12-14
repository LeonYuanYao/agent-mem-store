---
status: accepted
---

# Stop background Shadow evaluation in Active installations

Background Shadow evaluation (`src/retrieval/shadow-worker.ts`) was built for the
pre-cutover Codex Shadow Window (Gate 5): when Hooks only capture events and do not call
foreground retrieval, the Worker replays `SessionStart` and `UserPromptSubmit` events
into `retrieval_receipts` and `context_epochs`.

After Active foreground injection cutover and the addition of Claude Code, Antigravity
and `remember extract --file`, four production issues emerged from the same root cause:

1. **Infinite retry storm**: `remember extract --file` stores `msexplicit_*` events with
   `event_kind = 'UserPromptSubmit'` and payload `{ path, body, explicitExtraction: true }`
   (no `prompt` string). `shadow-worker.ts` claimed them, failed Zod validation, and
   retried every 60 seconds indefinitely—25 events accumulated 540,166 failed attempts over
   25 days, preventing `runWorker` from ever entering idle backoff and contending for
   SQLite `BEGIN IMMEDIATE` write locks every ~1–2 seconds.
2. **Unfiltered fake injections polluting live sessions**: Whenever a foreground Hook
   timed out before reservation or skipped `SessionStart` (`session_start_injection = false`),
   `shadow-worker.ts` replayed the captured event without `relevanceFilter` (no Jev, and no
   ADR-0152 fallback gate because `jev` telemetry was absent). Over 30 days it wrote 38
   unfiltered fake `UserPromptSubmit` injections into production `context_epochs` and
   `retrieval_receipts`—blocking 8 subsequent real foreground turns with false
   `already_present` omissions and consuming up to 582 tokens of live session budget—plus
   ~500–760 unneeded `SessionStart` shadow packs per month.
3. **Host mismatch**: Claude Code and Antigravity have no Shadow evaluation mode; their
   events only run through Active foreground injection.
4. **Audit pollution**: `scripts/audit-recall.ts` and `scripts/evaluate-injection.ts`
   queried all `user_prompt` rows from `retrieval_receipts`, pulling historical Shadow
   receipts (which were never delivered to any agent and skipped Jev) into weekly recall
   and precision metrics (e.g., 2026-12-14 audit case #24).

## Decision

- `runNextShadowEvaluation` checks whether the runtime is in Active mode using the same
  precedence as `setup` (ADR-0196): `install/setup.json` records `requestedMode = "active"`,
  or a `cutover/*/manifest.json` with `state = "active"` is newer than any recorded
  Shadow choice.
- In Active mode, `runNextShadowEvaluation` settles any legacy `retrying` rows in
  `shadow_event_evaluations` to `state = 'skipped'` (`active_installation`) in one pass
  and then returns `empty` via a read-only check without acquiring a write lock or
  evaluating new events.
- In Shadow mode, `claimNextShadowEvent` only considers `agent = 'codex'` events and skips
  new `msexplicit_*` events; `runNextShadowEvaluation` settles non-Codex, explicit-file,
  and non-prompt `UserPromptSubmit` payloads as `skipped` (`not_shadow_eligible` or
  `non_prompt_payload`) rather than retrying them.
- `scripts/audit-recall.ts` and `scripts/evaluate-injection.ts` exclude receipts linked
  to `shadow_event_evaluations` so audits measure only live foreground retrieval.

## Verification

- Regression tests in `tests/integration/retrieval/shadow-worker.test.ts` cover explicit
  extraction payloads, non-Codex hosts, Active installation cutover gating, legacy retry
  settlement, idle lock safety and rollback to Shadow mode.
- Verified on the live database before/after deployment: legacy `retrying` rows drop from
  25 (540,166 attempts) to 0, worker resumes idle backoff, no new shadow receipts are
  written in Active mode, and `audit-recall.ts` excludes historical shadow receipts.
