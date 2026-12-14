---
status: accepted
---

# Filter first-prompt recent-work notes with foreground Jev

The 2026-11-24 injection-helpfulness evaluation found that unconditionally attaching up to
three `<memstore-recent-work>` notes (~850 characters) on a new Session's first prompt was
ignored 81% of the time and helpful only 3.9% of the time—especially in multi-task
workspaces like `AgentScratchpad`.

## Experiment (2026-12-14)

We collected all 99 real first-prompt Sessions from the past 7 days (2026-12-07 to
2026-12-14) that had available `recent_work_notes` (265 `(first_prompt, note)` pairs across
5 Projects). An isolated Codex `gpt-6.1-terra` (medium, no MemStore/skills/hooks, rollout
audited) blind-labeled every pair as `relevant` (23, 8.7%), `partial` (48, 18.1%) or
`irrelevant` (194, 73.2%; 84.7% in `AgentScratchpad`).

We evaluated two zero-extra-RTT filters on the exact same 265 pairs:

1. **Local `multilingual-e5-base` cosine similarity**: ROC AUC **0.621** (barely above
   chance; precision stayed at 9%–10% across thresholds because notes in the same workspace
   cluster tightly at 0.82–0.88). Rejected.
2. **Piggybacking `<=3` recent-work notes on the single foreground Jev request** (alongside
   up to 18 Memory candidates, staying within `maximumJevItems = 24`):
   - **ROC AUC**: **0.978** overall (**0.943** on older 49 Sessions DEV split; **0.989** on
     newer 50 Sessions out-of-sample TEST split).
   - **Latency cost**: Jev p50 **257 ms → 271 ms** (+14 ms), p90 **307 ms → 299 ms** (−8 ms),
     0 extra RTTs, and runs only on turn 1 of a Session.
   - **Memory score interference** (502 real Memory candidates A/B): median drift **0.000**,
     p90 **0.020**, threshold-0.45 flips **2/502 (0.40%)**.

| Strategy (99 Sessions / 265 pairs) | Kept | Relevant Recall | Precision | Rel+Part | F1 | Irrelevant Cut | Relevant Sessions | Noisy Sessions |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Baseline (all 3 notes) | 265 | 23/23 (100.0%) | 8.7% | 26.8% | 16.0 | 0.0% | 14/14 | 82 |
| Local e5 cosine ≥ 0.85 | 119 | 11/23 (47.8%) | 9.2% | 34.5% | 15.5 | 59.8% | 8/14 | 39 |
| **Piggyback Jev ≥ 0.15** | **40** | **19/23 (82.6%)** | **47.5%** | **82.5%** | **60.3** | **96.4%** | **14/14** | **4** |
| Piggyback Jev ≥ 0.20 | 31 | 15/23 (65.2%) | 48.4% | 87.1% | 55.6 | 97.9% | 11/14 | 2 |

On the chronological out-of-sample TEST split (newer 50 Sessions, 143 pairs), `Jev >= 0.15`
achieved the highest F1 (**60.9** vs baseline 21.2), **11/11 (100%)** relevant Session
coverage, **93.1%** `rel+part` precision, and **97.9%** irrelevant noise reduction (noisy
Sessions **41 → 2**).

## Decision

- Move first-prompt recent-work lookup into foreground retrieval (`foreground-ipc.ts` +
  `packs.ts`), returning optional `recentWork: { text, count }` on both `"completed"` and
  `"empty"` `ForegroundWireResponse` envelopes so Hook entrypoints no longer open SQLite a
  second time.
- Piggyback up to 3 eligible recent-work candidates on the same foreground Jev call under
  synthetic IDs (`__recent_work__:<sessionId>`, never persisted in `retrieval_receipt_items`
  or `context_epochs`). Keep only notes scoring `>= 0.15`, ordered by Jev score.
- Claim the per-Session marker (`state/recent-work-shown/<sha256(sessionId)>`, ADR-0203)
  once turn-1 evaluation finishes, so turn 2+ pays zero SQLite reads and zero Jev items.
- Pure continuation openers (`isContinuationOnly`, e.g. `"继续"`) and machines where Jev is
  unconfigured (`configuration_unavailable`) still deliver recent-work notes unfiltered;
  when Jev is enabled but transiently unavailable (`timeout`, `network_error`, `cooldown`,
  `sensitive_input`), recent-work notes are withheld rather than dumping ~85% noise.
