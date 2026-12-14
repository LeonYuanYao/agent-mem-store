---
status: accepted
---

# Suppress memories already stated in the current prompt

Scheduled-task prompts and detailed instruction prompts routinely restate the
exact procedure, file paths, and guardrails that dreaming previously distilled
into project Memories from earlier runs of the same task. Over the 30 days
ending 2026-12-14, 186 of 965 live foreground injections (19.3%) occurred on
scheduled-task prompts, and isolated Codex (`gpt-6.1-terra`) blind labeling
showed that 58 of those injections (29% of scheduled injections) were pure
verbatim echoes (`redundant_in_prompt`) adding no information beyond what the
prompt already stated (for example `M:8882`, `M:9310`, `M:9325`, `M:9352`,
`M:9266`, `M:9256`, `M:9098`).

ADR-0205's ablation showed that adding a prompt-echo rejection clause directly
inside `jev-1.13.0` alongside host-agent awareness degraded host-relevant
retention (`36/39 -> 27–29/39`) and counterfactual Codex recall (`23 -> 3–14`).
Because verbatim/near-verbatim prompt overlap is directly observable in text,
handling it deterministically before Jev avoids Jev prompt bloat and adds zero
model latency.

Decision:

- Add `src/retrieval/prompt-overlap.ts` and filter automatic user-prompt
  candidates in `packs.ts` before local selection and Jev pool construction
  when all of the following hold:
  1. The normalized prompt has at least 100 characters (`PROMPT_ECHO_MINIMUM_PROMPT_CHARS = 100`).
  2. The candidate was not matched by an explicit `M:<id>` reference (`!directIdentity`).
  3. The Memory's compact text contains at least 12 normalized lexical units
     (Latin/code/numeric tokens >= 2 chars excluding 15 English function words,
     plus CJK character bigrams; `PROMPT_ECHO_MINIMUM_MEMORY_UNITS = 12`).
  4. Both the compact text and (when distinct) the full standard text have at
     least 45% unit containment inside the current prompt
     (`PROMPT_ECHO_CONTAINMENT_THRESHOLD = 0.45`). Requiring both preserves
     `R:C+` Memories whose fuller body adds commands, paths, or caveats not
     written in the prompt.
- Record omitted candidates with `omissionReason: "already_in_prompt"` in
  `retrieval_receipt_items` (and `emptyReason: "already_in_prompt"` when all
  otherwise-relevant candidates were already stated in the prompt).
- Recognize `"already_in_prompt"` in `scripts/audit-recall.ts` as its own
  report stage (`提示词已写明`) counted as served alongside `already_present`.

Evaluation (100% blind-labeled 30-day live stream + four historical benchmarks,
2026-12-14):

- **All 965 live foreground injections over 30 days** (100% blind-labeled with
  isolated Codex `gpt-6.1-terra` for all 21 candidate groups `>= 0.35`, split
  chronologically into DEV `11-14..11-29` and out-of-sample TEST `11-30..12-14`):
  - Threshold `0.45` sits on a flat plateau (`0.45–0.48` produce identical cuts,
    with a `+0.05` safety margin above the highest non-echo user question `0.40`).
  - Eliminates **52 live injections** (`51/52 = 98.1%` noise precision: 39
    `redundant_in_prompt` + 12 redundant `partial`, only 1 borderline `M:9290`
    whose `rpcContractSnapshot.ts` + `npm run generate:rpc-contract` step was
    already written in the prompt).
  - Chronological split: DEV `16/17` (`94.1%` precision); out-of-sample TEST
    **`35/35` (`100.0%` precision, 0 `helpful_new` lost)**.
- **Historical labeled benchmarks (6,500+ labeled pairs)**:
  - `tmp/recall-eval/labels-ctx.json` (3,127 pairs): **0** `relevant` lost.
  - `tmp/recall-eval/labels.json` (4,630 pairs): **0** non-echo memories touched
    (only 4 verbatim `M:8882` digest scheduled-task echoes).
  - `tmp/recall-audit-20261103-baseline` (480 pairs), `tmp/recall-audit-20261214`
    (620 pairs), and D2 host dataset (123 pairs): **0** `relevant` lost.
  - `tmp/recall-audit-20261119-adhoc` (626 pairs): only `M:8882` digest echo.
- Runtime overhead: `< 0.3 ms` per prompt, zero model calls, zero Jev drift.
