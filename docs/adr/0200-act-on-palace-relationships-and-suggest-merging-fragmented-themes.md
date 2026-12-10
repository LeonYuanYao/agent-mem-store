---
status: accepted
---

# Act on the palace's relationships and suggest merging fragmented themes

ADR-0199 drew relationships between Memories in the 3D palace for the user to read. On
2026-12-10 the user asked what they reveal and how to act on them, without much complexity.
A read-only review of the live corpus (584 active Memories) found:

- Of the 15 "likely duplicate" pairs, few were the same fact written twice (one Human-authored
  rule stored twice, one dreaming statement restated three days later, one pair in two
  languages). Most were facets of one topic that dreaming's reconciliation had compared and
  correctly judged to be different facts, such as a dashboard's two display rules.
- That fragmentation is common: of 240 user prompts that injected two or more Memories, 63 took
  two or more from one theme; the Codex quota board alone was nine Memories.
- Of 119 dormant Memories, 114 had been retrieval candidates and were always left out (mostly
  scored below Jev's threshold); only 5 were never offered.
- A 17-member theme across four halls was Human-authored rules that share a phrasing, linked
  rule to rule, as echoes between such rules had been (ADR-0199).

Decision:

- The 3D palace says what the data shows. "Likely duplicates" become 「高度相似」, described as
  mostly facets of one topic and sometimes true repeats. Two Human-authored Memories never join a
  theme through each other, as they never form an echo. Dormant Memories are split into those no
  user prompt ever offered and those offered but never selected, with how often Jev rejected each.
  The semantic rules move to `quality/relations.ts` so dreaming can use them too.
- A similar pair or an echo can be handled where it is shown: archive either side (the existing
  lifecycle operation, previewed, with a reason naming the other side; in an echo with the
  Global hall the Project's Memory is offered first, as the one that would be a copy; similar
  wording is not proof, so the dialog shows both texts), or mark the pair 「不是一回事」, which
  hides it from then on. The marks are the dashboard's own state in
  `<runtime>/state/dashboard-relation-dismissals.json`; they change no Memory and can be shown again.
- Merge suggestions. Once a week, as its own step of the dream report stage, the extraction model
  (Luna) looks at every theme whose members (3 to 12) are all active dreaming Memory in one hall:
  agent-derived under dreaming's policy, not private, starting `auto`, neither pinned nor kept
  forever, and at most 1,200 characters, so the model reads each whole and nothing the user set
  apart, or that injection did not admit, is folded into a Memory injection admits. Per theme it decides which members are one topic (a subset when only some are;
  none when they contradict each other) and drafts the merged Memory: a statement of at most about
  120 characters, which injection shows, and every other fact, condition, value and exception of
  the members as detail lines. Drafts are kept in `<runtime>/state/merge-suggestions.json` and
  listed in 待处理 and by `memstore merges`. Nothing merges until the user accepts a draft,
  optionally corrected; accepting writes the merged Memory as dreaming Memory in the members'
  scope (every fact a claim, `merged-from:` provenance, recorded in `dream_memories` so
  reconciliation compares new knowledge with it), then archives each member pointing at it, like
  rescope (ADR-0186). Restoring the members and archiving the merged Memory undoes it. Every
  member is checked against the catalog before anything is written, and the merged Memory's
  identity is recorded first, so accepting again after an interruption finishes the same merge
  instead of writing a second one. A draft whose members changed since is refused and drafted
  again the next week; a declined draft is
  never suggested again for the same members. A theme is judged once per set of member revisions,
  so after the first pass only changed themes cost a call. `merge_suggestions = false` turns it off.
- Not done: removing near-duplicates at injection time (a similar pair was injected together for
  9 of about 2,500 prompts), re-enabling background duplicate discovery (dreaming already
  reconciles each new item, and its 0.92 threshold would put about 2,800 pairs to the model), and
  ranking by co-injection (the recall bottleneck is Jev's threshold, not the candidates).

Evaluation before turning the pass on, on the live corpus with the configured models: 23 themes
qualified (95 Memories). Luna drafted 18 merges of 63 Memories and declined 5 (one for a
contradiction between members). An independent Codex model (gpt-6.1-sol) checked every draft
against its members: all 18 were one topic; 14 could be accepted as they were and 4 after a small
fix (three dropped a minor detail such as a port number, one added a generalization the members
did not state); none should be rejected. It found 4 of the 5 declined themes held a mergeable
pair. Asking the drafter to merge such subsets and to keep values and qualifiers verbatim turned
those 4 into 3 acceptable merges and 1 needing a fix; on the 4 drafts re-done with the revised
prompt, fixes were still needed in 3 and one overstated a statement, so the prompt change helps
coverage, not fidelity. That is why the accept dialog lets the user edit the draft and shows the
members' text beside it. The first pass cost about 70,000 tokens (four calls).

Consequences: the merged Memory is agent-derived like its members, so a later dreaming run may
revise it like any dreaming Memory. Merges reduce the number of Memories competing for injection
slots, but a fact moved into the detail lines is seen only when an agent reads the full body
(`R:C+`), not in the injected statement.
