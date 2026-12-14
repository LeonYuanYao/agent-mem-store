# Background work orchestration

[Source map](../../src/README.md) · [Agent guide](../../AGENTS.md)

## Responsibility

Drives capture import, distillation, candidate processing, quality, governance, retention, indexing and reminders.

## Start here

- [main.ts](main.ts)
- [distillation.ts](distillation.ts)
- [evidence.ts](evidence.ts)
- [recovery-policy.ts](recovery-policy.ts)

## Flow and collaborators

runWorker loops over runWorkerOnce. distillation.ts seals batches and consolidates sessions; governance.ts evaluates Candidates; candidate-maintenance.ts, human-conflicts.ts and session-catchup.ts handle their queues.

candidate-maintenance.ts runs once after each completed weekly governance run: it
schedules and expires Candidates, keeping tombstones for the policy's
`retention.candidate_tombstone_days`, purges due tombstones and evaluates high-value
anomalies. It reads the policy before changing anything, so an unreadable policy
leaves the run for a later iteration.

- [capture/README.md](../../src/capture/README.md)
- [luna/README.md](../../src/luna/README.md)
- [governance/README.md](../../src/governance/README.md)
- [retrieval/README.md](../../src/retrieval/README.md)

## State and side effects

Owns scheduling order and adapter composition, not a second copy of each domain's rules. Worker governance.ts handles Candidates; src/governance handles durable-memory scans.

## Invariants and change risks

Keep idle iterations low-write and protect foreground work. Open long-running turns are not automatically actionable batches. Respect leases, retry times and idempotency; success must follow persisted completion. In Active installations, the Shadow evaluation step skips new events via a read-only check after settling any legacy retrying rows so idle backoff is preserved (ADR-0202).

Human-only injection mode stops new Hook capture, not existing background work.
With `[dreaming].enabled`, captured events are handed to the nightly run: the Worker
marks unclaimed pending events completed and skips per-turn distillation and Session
consolidation, then schedules and advances one dream step per iteration without other
model work. See [dreaming/README.md](../../src/dreaming/README.md).
Continue importing the existing Inbox, distilling batches, consolidating sessions
and evaluating Candidates under the normal retry and capacity policies. Generated
Agent-derived memories remain stored but cannot enter automatic injection while
the flag is on. Do not pause or reset these queues when the flag changes.

Portable `[corpus_retention].mode` defaults to `off`. Its opt-in preview/apply
scheduler checks every six hours, continues bounded progress after thirty seconds
and retries failures after five minutes. Pending plans survive interruption and
yield to foreground work; disabling or changing configuration stops the old plan.
No model calls occur. `runWorkerOnce.corpusRetentionPreviewPolicy` remains a
preview-only test adapter. Live activation requires a separate reviewed decision.

Distillation preserves optional retention assessments through Candidate ingestion.
Existing extraction/consolidation and governance calls produce these soft values;
the Worker does not create a separate backfill queue or foreground model request.

Consolidation checkpoints the validated model output and structured input hash in `session_consolidations.result_json` before admission. Retries reuse this result and replay idempotent Candidate ingestion in pages of at most 64. Advance the Session cursor only after all pages persist; then replace the checkpoint with the final admitted output. A long Session has no 64-Candidate total ceiling.

## Verification

Run from the repository root:

```sh
pnpm exec vitest run tests/fault/worker-idle-lock.test.ts tests/fault/worker-loop-recovery.test.ts tests/fault/luna-worker.test.ts tests/e2e/distillation.test.ts
```

Check these test scenarios before changing behavior.

## Design references

Use [CONTEXT.md](../../CONTEXT.md) for domain vocabulary, [SPEC.md](../../SPEC.md) for product contracts and the [ADR directory](../../docs/adr/) for decision history. Update this guide when responsibilities, state ownership or verification paths change.
