# Indexing, recall and automatic injection

[Source map](../../src/README.md) · [Agent guide](../../AGENTS.md)

## Responsibility

Builds derived search snapshots, selects relevant memories and serves both explicit recall and automatic hook injection.

## Start here

- [index.ts](index.ts)
- [snapshot.ts](snapshot.ts)
- [recall.ts](recall.ts)
- [packs.ts](packs.ts)
- [foreground-runtime.ts](foreground-runtime.ts)
- [index-vectors.ts](index-vectors.ts) — reads the active index revision's documents and vectors, read-only, for the dashboard and the merge suggestions.

## Flow and collaborators

index.ts builds indexes; snapshot.ts loads immutable search data; recall.ts serves explicit search/show/related/provenance; packs.ts ranks and budgets automatic candidates; foreground-* files own worker IPC and execution.

- [embeddings/README.md](embeddings/README.md)
- [health/README.md](../../src/health/README.md)
- [configuration/hook-display.ts](../../src/configuration/hook-display.ts)
- [operations/recall.ts](../../src/operations/recall.ts)

## State and side effects

Writes indexes, receipts, attempt records and irrelevant feedback. index-coordinator.ts handles publication; receipt-retention.ts handles historical receipts. judge.ts owns the explicit retrieval judge; do not move it into every hook call.

`shadow-worker.ts` evaluates captured Codex `SessionStart`/`UserPromptSubmit` events only
in Shadow-mode installations; Active installations (recorded in `install/setup.json` or an
active `cutover/*/manifest.json`) settle any legacy `retrying` rows once and skip
background Shadow replay so unfiltered receipts never pollute live `context_epochs` or
audits. Non-Codex events and non-prompt payloads (such as `msexplicit_*` file extraction
events) are skipped rather than retried. See
[ADR-0202](../../docs/adr/0202-stop-background-shadow-evaluation-in-active-installations.md).

`prompt-overlap.ts` deterministically suppresses automatic user-prompt candidates
whose compact and full `standardText` are both already largely contained in the
current prompt (`>= 45%` normalized token/CJK-bigram containment on prompts of
at least 100 characters and memories of at least 12 units), while preserving
explicit `M:<id>` references. Omitted items are recorded with
`omissionReason = "already_in_prompt"` before Jev so scheduled-task echoes do
not consume Jev slots or repeat prompt instructions. See
[ADR-0206](../../docs/adr/0206-suppress-memories-already-stated-in-prompt.md).

jev.ts provides a separate, opt-in UserPromptSubmit filter after the local pack
has been selected. foreground-ipc.ts owns its lifetime and short failure cooldown.
It is disabled by default and falls back to the unchanged local pack when
unconfigured or unavailable. A valid all-rejected result stays empty. packs.ts
filters before rendering and recording epoch tokens/deduplication, and records
provider telemetry under receipt `timings.jev`. Host hooks forward `agent`
(`"claude"`, `"codex"`, `"antigravity"`) on the foreground request so `jev.ts`
sets `state.current_agent` (`"Claude Code"`, `"Codex"`, `"Antigravity"`) and
rejects style/behavior rules restricted to a different coding assistant while
keeping rules about invoking, delegating to, or configuring another assistant
(ADR-0205). SessionStart and explicit recall do not invoke Jev. See
[ADR-0135](../../docs/adr/0135-add-opt-in-jev-automatic-relevance-filter.md) and
[ADR-0205](../../docs/adr/0205-pass-host-agent-to-jev-relevance-filtering.md).

With Jev enabled, one request judges up to 18 candidates: the local selection first,
then the next candidates by reciprocal rank fusion of their semantic and BM25 ranks
(plus a vote for exact metadata and applicability). Pool candidates carry
`jev_pool_candidate`; weak ones need 0.6 and at most two are kept. Kept items are
ordered by Jev score into the six-item, token-bounded pack. Without a Jev judgment
pool candidates are dropped and the ADR-0152 fallback applies. On a Session's first
prompt, up to three eligible `recent_work_notes` piggyback on the same Jev request
(within the 24-item cap, never written to receipts or epochs); notes scoring at least
0.15 are returned on the foreground response (`recentWork`), and pure continuation
openers (`isContinuationOnly`) or unconfigured-Jev setups pass them through directly
(ADR-0204). Jev's latency barely grows with the candidate count, while a second
parallel request would pay a proxied TLS handshake. See
[ADR-0175](../../docs/adr/0175-let-jev-judge-a-fused-candidate-pool.md) and
[ADR-0204](../../docs/adr/0204-filter-first-prompt-recent-work-with-jev.md).

A prompt of up to 160 characters that follows an Assistant reply adds a third fusion
list: an excerpt of that reply (at most 320 tokens, chosen as for Jev's context) is
embedded in the time left before the semantic deadline, and the ten Memories most
similar to it get a reciprocal-rank vote. Only the Jev pool changes; local selection,
scores and bands do not, and a late embedding drops just this list; receipts record
`timings.assistantContext` (`used` or `late`, with its embedding time). See
[ADR-0180](../../docs/adr/0180-rank-a-short-prompts-pool-by-the-reply-it-answers.md).

Lexical ranking in both automatic and explicit recall uses BM25 over
[snapshot.ts](snapshot.ts) search terms: words, their Latin and CJK runs and CJK
character bigrams, so a Chinese word is found inside a longer run of Chinese text.
Explicit recall no longer ranks with the FTS5 `unicode61` table, which keeps such a
run as one token. See [ADR-0176](../../docs/adr/0176-rank-explicit-recall-with-bigram-bm25.md).

[conversation-cache.ts](conversation-cache.ts) keeps at most three prior User/Assistant
turns per Project and Session (128 session entries, bounded messages). UserPromptSubmit
starts a turn; a lightweight Stop update attaches the last Assistant reply only when
its session and latest turn identity match. SessionStart/SessionEnd and sensitive
input clear the cache; Worker restart loses it. Updates use the private socket outside
the retrieval lane and do not create capture events, receipts or model work.

[conversation-context.ts](conversation-context.ts) selects role-labeled verbatim
paragraphs for Jev regardless of the local short-prompt history gate. It prefers the
latest referred-to proposal and request, then ranks remaining paragraphs by recency,
query terms, entities and constraints. Unused space is shared rather than reserved
per message. Whole oversized paragraphs are omitted; this is lossy selection, not a
semantic summary or a guarantee that all qualifications survive. History is capped
at 1,024 local `o200k_base` tokens including labels/JSON. Current request, candidates
and criteria take precedence within a 4,096-token serialized request and 48 KiB cap,
each growing by 512 tokens and 6 KiB per candidate beyond six (ADR-0175);
provider token accounting may differ. No additional model call extracts keywords.
Local scoring still uses its existing User-only history rules; only the Jev pool
also ranks by the latest reply (ADR-0180). Jev must resolve the
current action, target and conditions before judging applicability; Assistant text
is neither factual proof nor authority. Local fallback and Human eligibility remain
unchanged. See [ADR-0146](../../docs/adr/0146-bound-jev-conversation-context.md).

Optional receipt fields `contextPolicyVersion`, `contextStatus`,
`contextMessageCount`, `contextTokens`, `contextTruncated` and `requestTokens` report
selection without storing historical message bodies. `available` means the cached
turns have paired replies, not complete conversation history or proven facts;
`contextTruncated` also reports paragraph selection. Cold or unbound history is
`missing` or `partial` and Jev must not invent missing applicability.

Jev receipt diagnostics distinguish local deadline pressure from its stage timeout.
`deadlineRemainingMs` is the nonnegative foreground time remaining at filter entry.
`budgetMs` is the latest total stage allowance, including time already spent: at
most 1,300 ms after reserving 200 ms for receipt/delivery, reduced by the configured
timeout when that setting is applied. Early skips may report only the initial
allowance; it is not time spent or proof that a request ran. `budgetSource` identifies
the limiting foreground deadline or stage timeout (ties use `stage_timeout`).
`httpStarted` means the fetch adapter was invoked, not that the provider received
the request. `stage` identifies the last stage reached, from admission and local
preparation through response headers, body decoding, validation and completion.
The fields are optional when reading historical receipts; absence is unknown,
not a negative observation. No provider payloads or credentials are recorded.
These diagnostics require a committed receipt and cannot explain an outer
foreground failure that ended before receipt creation. They do not change timeout,
cooldown, filtering or core health policy.

The default foreground client deadline is at most 1,500 ms, including local retrieval,
Jev, receipt persistence and delivery. Jev defaults to a 1,300 ms stage timeout;
local retrieval and the receipt reserve reduce its actual allowance below that
ceiling under the default foreground deadline. The host Hook
limit remains two seconds. Hook callers further reduce the IPC deadline by time
already spent reading input, resolving scope and updating ephemeral context,
leaving output headroom within a 1,700 ms asynchronous Hook budget. See [ADR-0144](../../docs/adr/0144-extend-jev-and-foreground-timeouts.md).

## Invariants and change risks

SessionStart (off unless `[adapters].session_start_injection` is true) has no
prompt to rank against: it takes `startup: always` Memory first, then walks
priority tiers, rotating through categories. It stops at the machine's
`[adapters].session_start_item_limit` (1–12, default 12), the 1,200-token budget
or four identity items, whichever comes first. Both settings are read on each request.

Machine-local `[adapters].human_authored_only_injection = true` excludes
Agent-derived memories before automatic candidate ranking and Jev. Both
SessionStart bucket paging and UserPromptSubmit scope loading enforce it for
SQLite and resident snapshots. Startup priority, direct IDs, relationships and
Jev fallback cannot bypass this gate. With `[adapters].dreaming_injection = true` the gate also admits Agent-derived Memory whose policy version is `dreaming-v1` (stored on retrieval documents; ADR-0148). The flag is read on each request; false
restores the original authority range without changing the index or memories.
The Hook also uses the flag to stop new capture while still requesting injection
without a capture event ID. Retrieval receipts remain for accounting and dedup;
they are not new captured evidence. Explicit recall and background processing of
existing capture remain available.
See [ADR-0145](../../docs/adr/0145-control-automatic-injection-authority.md).

Preserve project scope, lifecycle/working-set eligibility and relevance gates. Automatic hook retrieval has a deadline and cannot block on background extraction. Explicit recall and automatic injection have different budgets and model paths.

Automatic exact-term evidence trims trailing periods and colons before matching, preserving
internal API, filename, path and error-code structure. Common prose/configuration words cannot
become strong singleton anchors through capitalization or rarity alone. They remain eligible
for lexical and corroborated multi-term matching; this is not a stop-word filter or a change to
embedding inputs, semantic thresholds, term weights or contextual recall. See
[ADR-0134](../../docs/adr/0134-normalize-automatic-exact-term-boundaries.md).

## Verification

Run from the repository root:

```sh
pnpm exec vitest run tests/integration/retrieval tests/fault/automatic-retrieval.test.ts tests/fault/foreground-deadline-cancellation.test.ts tests/contract/progressive-recall.test.ts
pnpm exec vitest run tests/contract/jev-relevance.test.ts
```

Check these test scenarios before changing behavior.

## Design references

Use [CONTEXT.md](../../CONTEXT.md) for domain vocabulary, [SPEC.md](../../SPEC.md) for product contracts and the [ADR directory](../../docs/adr/) for decision history. Update this guide when responsibilities, state ownership or verification paths change.
