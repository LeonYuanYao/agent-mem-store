---
status: accepted
---

# Pass host agent to Jev relevance filtering

Foreground hooks in Claude Code, Codex and Antigravity all called the same
foreground retrieval socket without identifying which coding assistant was
handling the turn. As a result, Jev (`jev-1.13.0`) judged every candidate
Memory without knowing the active host assistant. Over the 30 days ending
2026-12-14, the most frequently injected global Memory (`M:9253`, a Codex-only
reply style preference) was injected 33 times — 23 times into Claude Code, 8
times into Antigravity, and only twice into Codex (93.9% cross-host noise).
Another Codex-only behavior preference (`M:9385`) was injected 7 times, all 7
into Antigravity or Claude Code. Weekly recall audits (`scripts/audit-recall.ts`)
similarly omitted the session's host agent, causing blind labelers to mark
Codex-only style rules as relevant in Claude Code and Antigravity sessions.

Hardcoded keyword filtering by agent name would break legitimate cross-host
rules — for example, rules telling Claude Code or Antigravity how to invoke
Codex for evaluations (`M:8991`), which subagent host to delegate batch runs to
(`M:8778`, `M:9339`), or how to work on MemStore's Claude Code hook (`M:8928`).

Decision:

- Extend the foreground retrieval protocol (`schemaVersion: 2`, backward
  compatible) with an optional `agent` field on requests. `claude-hook.ts`,
  `codex-hook.ts`, and `antigravity-hook.ts` pass `"claude"`, `"codex"`, and
  `"antigravity"`, respectively; `foreground-ipc.ts` and `packs.ts` forward it
  to `AutomaticRelevanceFilter.filter`.
- In `jev.ts`, map known slugs to display names (`"Claude Code"`, `"Codex"`,
  `"Antigravity"`) and include `state.current_agent` when provided. Keep
  `criteria` and the opening sentence of `question` unchanged to preserve score
  calibration, and add one targeted rejection sentence for host-specific rules:
  reject style or behavior rules that govern only how a different coding
  assistant replies or works when `current_agent` is not that assistant, while
  explicitly preserving rules about invoking, delegating to, or configuring
  another assistant. Callers that omit `agent` keep the original `question` and
  `state`.
- Populate `agent` in `scripts/audit-recall.ts` from `capture_events` and pass
  `current_agent` in `scripts/lib/relevance-labels.ts` so weekly recall audits
  apply the same host-applicability distinction.

Evaluation (real Jev API `jev-1.13.0` + blind isolated Codex `gpt-6.1-terra`
labels across three datasets, 2026-12-14):

- **30-day host-mentioning live injections** (123 unique pairs / 141 weighted
  live injections; blind-labeled with `current_agent` into 37 unique / 38
  weighted `wrong_host`, 39/42 `relevant`, 39/51 `partial`, 8/10 `irrelevant`):
  - `wrong_host` kept dropped from `15/37 (16/38w)` to `1/37 (1/38w)`
    (**-93.8%**; `M:9253` wrong-host dropped to `0/31` while keeping `2/2`
    Codex turns; `M:9385` dropped `5/7 -> 1/7`).
  - `relevant` kept increased from `34/39 (37/42w)` to `36/39 (39/42w)` (all
    delegation/invocation rules such as `M:8991`, `M:8778`, `M:9339`, `M:8602`
    preserved).
  - Counterfactual check on the 37 non-Codex `M:9253`/`M:9385` turns: actual
    Claude/Antigravity host `1/37` kept (median score `0.27`) vs flipped to
    Codex `23/37` kept (median score `0.60`), compared to host-blind baseline
    `15/37 (0.47)` vs `12/37 (0.48)`.
- **Frozen 140-prompt general benchmark** (`tmp/recall-eval/`, 139 valid calls,
  54 Codex / 86 Claude recovered from `capture_events`):
  - Recall unchanged (`33.3% -> 33.3%`; DEV `18.8% -> 18.8%`, TEST `47.1% -> 47.1%`).
  - `relevant + partial` precision rose `87.9% -> 91.7%` (DEV `76.9% -> 85.7%`,
    TEST `95.0% -> 95.5%`); noisy prompts fell `4 -> 3` (`-25%`).
  - Latency unchanged (p50 `235 ms -> 222 ms`, p90 `463 ms -> 425 ms`).
- **Rejected ablation**: combining an additional prompt-echo rejection clause
  into the same `jev-1.13.0` question (`D2`/`E1`/`E2` variants) degraded
  host-relevant retention (`36/39 -> 27–29/39`) and counterfactual Codex recall
  (`23 -> 3–14`), so only the verified host-aware change is adopted.
