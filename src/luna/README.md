# Background model adapter and operation state

[Source map](../../src/README.md) · [Agent guide](../../AGENTS.md)

## Responsibility

Defines structured model requests/responses and invokes the configured Codex subprocess for extraction, consolidation and governance.

## Start here

- [index.ts](index.ts)
- [operations.ts](operations.ts)
- [model.ts](model.ts): current invocation identity and accepted historical assessment identities.

## Flow and collaborators

CodexLunaAdapter owns prompt/schema construction, isolated execution and validation. operations.ts owns durable queue claims, leases, retry epochs and health reporting.

`recovery-policy.ts` supplies backoff and recovery eligibility to ordinary Luna
operations, governance pages, Compact generation/validation, duplicate assessment
and Doctor. Retryable failures allow six retries after the initial attempt, at
30, 60, 120, 240, 480 and 900 seconds with deterministic 0.9–1.0 jitter.
After the fast retry budget, claims allow two single-attempt probes with
a six-hour cooldown and independent healthy-model success evidence. Authentication
failures stop immediately, then become eligible for the same bounded recovery
after the configured model succeeds again. They do not need seven failed attempts.
Migrations 0061 and 0066 persist the allowance, including when a recovery attempt
changes between authentication and transient failure. Schema/configuration/local
failures remain explicit-retry-only once blocked. See ADR-0138, ADR-0142 and
[ADR-0143](../../docs/adr/0143-unify-background-model-retry-policy.md); a failed recovery
attempt does not reopen fast retries. No health-only model calls are added.

Invocation diagnostics store fixed reason codes for HTTP authentication rejection,
invalid credentials, login requirements and recognized transport failures. Raw
provider messages and credentials are excluded. Transport failure during token
refresh remains retryable, and incidental substrings such as `author` do not
classify a failure as authentication.

- [worker/distillation.ts](../../src/worker/distillation.ts)
- [quality/pipeline.ts](../../src/quality/pipeline.ts)
- [governance/contracts.ts](../../src/governance/contracts.ts)

## State and side effects

Spawns Codex and uses isolated runtime work files; operation records live in SQLite. [codex-sessions.ts](codex-sessions.ts) decides whether a `codex exec` call of Luna, dreaming or the retrieval judge is ephemeral: only in the user's own `~/.codex` (ADR-0189). [codex-session-cleanup.ts](codex-session-cleanup.ts) and `scripts/prune-codex-eval-sessions.ts` preview or delete old `.jsonl` files from a dedicated Codex home's `sessions/` directory only after verifying exact final size and mtime in kaboo's `ingest-file-snapshot.json`, refusing `~/.codex` and never touching auth/config/SQLite files (ADR-0207). Unit/contract mocks verify protocol behavior, not real-model knowledge quality.

## Invariants and change risks

Keep background calls isolated from workspace instructions, hooks and recursive MemStore capture. Do not silently change model, reasoning or service tier. Preserve schema validation and distinguish invocation failure from a valid empty result.

New calls use `gpt-6-luna`, medium reasoning and the default service tier.
Keep saved `gpt-5.6-luna` assessments readable without rewriting their provenance.
Compact quality records the persisted generator and current fidelity validator
separately, including when a queued draft spans the model change. Exact Candidate
representations identify the local renderer rather than inferring a model from
the current deployment.

The exported consolidation output schema also validates the Worker's saved model checkpoint. Its 128-clause model-response bound is distinct from the Worker's final result, which may additionally contain locally restored priority Candidates and is admitted in pages.

Oversized semantic assessments page complete evidence items below the process
input limit, retaining the claim, conditions, exclusions and exact evidence
identities on every page. No evidence text is truncated or deleted. All pages
share the existing invocation time budget and must succeed before the Worker
persists an assessment. Support disagreements
yield `insufficient_evidence`; durability disagreements yield `uncertain`.
An individual evidence item or claim that cannot fit still fails explicitly as
`input_too_large`, before making any model calls. Ordinary inputs use one call.

## Verification

Extraction/consolidation prompt v7 include a separate retention-value judgment in
the same response. Governance prompt v7 evaluates only requested missing targets
(at most twenty), using one fixed nullable output field per ID. The adapter
restores the existing array-based review contract before returning to the Worker.
The shared contract lives in `capacity/retention-value.ts`.
Legacy saved responses without this field remain usable and unassessed. Reasons
are derived ranking metadata, never replacement knowledge or injection text.

Run from the repository root:

```sh
pnpm exec vitest run tests/contract/luna-adapter.test.ts tests/fault/luna-health.test.ts tests/integration/governance/luna-governance-adapter.test.ts
pnpm exec vitest run tests/contract/semantic-input-budget.test.ts
```

Check these test scenarios before changing behavior.

## Design references

Use [CONTEXT.md](../../CONTEXT.md) for domain vocabulary, [SPEC.md](../../SPEC.md) for product contracts and the [ADR directory](../../docs/adr/) for decision history. Update this guide when responsibilities, state ownership or verification paths change.
