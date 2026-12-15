---
status: accepted
---

# Center similarity scores and refine palace duplicates and echoes

Partially supersedes [ADR-0199](./0199-draw-a-3d-palace-with-relationships-from-existing-data.md)
(thresholds and pair bucketing) and [ADR-0200](./0200-act-on-palace-relationships-and-suggest-merging-fragmented-themes.md)
(offering "archive the Project copy" as the primary action on Global-Project echoes).

On 2026-12-15 a read-only review of the live corpus (610 active Memories across 9 halls, indexed
with `onnx-community/multilingual-e5-base-ONNX`) found that raw cosine similarity suffered from
strong embedding anisotropy (corpus mean vector norm 0.9235; unrelated pairs averaged 0.8526 with
std 0.0197):

- **Echoes had low signal-to-noise (32 pairs):** only 2 were true cross-hall repeats (a third
  was captured by `duplicates` because the `if / else if` check put cross-hall pairs ≥ 0.95 into
  `duplicates`), over a third were pure false positives linked by shared project prefixes or
  category tags in `searchableText`, and half touched a retired legacy hall.
- **Duplicates missed near-repeats and lacked workflow context (15 pairs):** raw 0.95 missed
  same-topic near-repeats whose centered similarity was higher than admitted pairs, and the palace
  gave no warning when archiving or moving a Memory would invalidate an open merge suggestion.
- **Palace echo actions were misleading:** after centering, all 3 Global-Project echoes were
  complementary facts or mis-scoped Memories rather than redundant copies, so making "archive the
  Project Memory" a solid primary button risked deleting unique knowledge; and moving a mis-scoped
  Memory often targets a third hall rather than the echo's other side.

Decision:

- **Single-path mean centering (`src/quality/relations.ts`):** subtract the corpus mean vector
  $\mu$ of the active indexed Memory set before taking cosine similarity, computed algebraically
  from existing raw dot products (`score`: ~0 = unrelated, 1 = identical; rows with residual norm
  `< 1e-6` are skipped). There is no small-corpus raw fallback branch: if the embedding model is
  isotropic ($\mu \approx 0$), centered cosine naturally reduces to raw cosine. Both `score`
  (rounded to 3 decimals) and raw `similarity` are returned; threshold checks compare the rounded
  `score` so the UI never displays a score meeting the threshold on an excluded pair.
- **Orthogonal bucketing and unified Human-pair rule:** a single global centered top-10 list feeds
  mutual top-3 (`pairRank = 3`) pairs, partitioned strictly by hall:
  - `duplicates` (高度相似): same hall and `score >= 0.65` (`duplicateScore`, 16 live pairs);
  - `echoes` (跨厅回响): different halls and `score >= 0.55` (`echoScore`, 9 live pairs — down
    from 32, without adding CSLS or per-domain ranking, which ablations showed added complexity
    for negligible or zero gain on the working point);
  - two Human-authored Memories require `score >= 0.80` (`humanPairScore`) in either bucket,
    preventing short phrasing-similar rules from matching while avoiding a regression where
    verbatim cross-hall Human duplicates would disappear after orthogonal bucketing.
- **Neighbors centered across both pages; themes unchanged:** `neighbors` in both the 3D palace
  (top-5) and `GET /api/memories/:ref` (top-8) switch to centered `score` using the same shared
  `vectorCentering` helper over the current active indexed set (never caching $\mu$ solely on
  `indexRevisionId`, because archiving changes the active set without rebuilding the index).
  `themes` keep their separate raw cosine top-10 pass so weekly automatic merging (ADR-0200/0201)
  stays byte-for-byte unchanged.
- **Palace actions, merge awareness and dismissal counts:**
  - Echo actions become four ghost buttons (`归档 A · 归档 B · 移动… · 不是一回事`) with neutral
    copy; `移动…` reuses an extracted rescope flow (`web/lib/rescope.js`) where the user picks A
    or B and explicitly chooses Global or a Project (no preselected project, excluding the source
    Memory's current hall).
  - `GET /api/map/relations` adds `mergeMembership` for active Memories that belong to any open
    merge suggestion's `members` (excluding `others`), reusing `openMerges` status derivation from
    `inbox.ts`. Both archive and move confirmation dialogs warn that proceeding invalidates the
    draft.
  - `GET /api/map/relations` adds `hidden: { duplicates, echoes }` counted during current-bucket
    filtering (independent of the legacy `kind` stored in `dashboard-relation-dismissals.json`),
    while preserving `dismissedPairs` (stored entry count) and full restore without splitting the
    dismissal schema or API.

Calibration and known limitations:

- Thresholds (`0.65 / 0.55 / 0.80`) were calibrated in-sample on 610 live Memories indexed with
  `multilingual-e5-base`; re-verify pair counts when changing the embedding model, and calibrate
  future adjustments from real archive, rescope and dismissal actions.
- Global top-3 mutual ranking can theoretically push a cross-hall twin out of top-3 when one side
  sits inside a dense same-hall fragment cluster; paraphrased cross-hall Human duplicates below
  `0.80` will not appear; and corpus centering removes only global anisotropy, not shared
  subgroup terms such as category/tag tokens appended by `searchableText` or project prefixes in
  Global Memories.

Consequences: the 3D palace and memory detail page share one intuitive 0–1 similarity scale,
echo noise drops sharply without model calls, users can rescope mis-scoped echoes in place without
risking accidental primary-button deletion, and weekly automatic merge candidates are untouched.
