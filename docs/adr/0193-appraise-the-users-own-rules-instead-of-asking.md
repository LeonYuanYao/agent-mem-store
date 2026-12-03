---
status: accepted
---

# Appraise the user's own rules instead of asking

ADR-0191 left the rules dreaming finds in the user's own words to the user: the digest asked, and
only `memstore rules accept` wrote one. In the nine nights after it shipped dreaming put 16 rules
to the user; comparison closed 5 as already kept, and the user answered none of the other 11.
On 2026-12-03 the user said they do not want to take part in this and asked for a way that is
accurate without them. Unanswered suggestions are never written, so the user's rules stopped
reaching Memory at all, the useful ones included.

ADR-0191 also skipped the appraisal for user-stated items, trusting the verifier to tell a lasting
rule from a one-task request. The suggestions show what that lets through: a status ("the
maintainer has nothing left to confirm") and a wish too vague to act on were put to the user like
lasting rules.

Decision:

- User-stated items are appraised like the others, a Session's items judged together. The item
  carries `user_stated: true`, and the prompt asks the same strictness of the user's words: an
  arrangement, decision, progress or state that holds for one task or moment is `one_off`, a wish
  an agent cannot act on is `narrow`, and only a preference or requirement that still applies to
  new tasks is `keep_rule`.
- Nothing becomes a suggestion any more. An admitted rule of the user's own is tiered `inject` and,
  in apply mode, written as Agent-derived dreaming Memory after the usual comparison with
  Human-authored Memory, dreaming Memory and the user-wide instruction files; Human-authored
  Memory still wins. It is Global only when the user's words state it and the verifier reads it
  as Global (ADR-0006), as before ADR-0191.
- Written without the user's say, the user's words need both judgments: the appraisal must keep
  the item and the verifier must not find it episodic. For other items the appraisal still
  overrides the verifier's durability guess (ADR-0179).
- Items tiered `suggest` before this change stay as they are: open ones are neither written nor
  shown by the digest again, and `memstore rules` still lists, accepts or dismisses them. Apply
  mode compares earlier suggestions, open or dismissed, only with items tiered `suggest`, so they
  do not block a rule found again.

Evaluation (2026-12-03, Codex Terra in an isolated `CODEX_HOME`, the production appraisal call
batched by Session): the 520 dreaming Memories of the 11-24 usefulness study, whose 96 user-stated
ones include 12 that helped in real Sessions, plus the 16 suggestions with the other items of their
Sessions. Criteria were fixed before the run.

- C1, at least 10 of the 12 helpful user-stated Memories kept: 12 kept. Met.
- C2, what it drops helps at most half as often as what it keeps, dropping at least 15%: dropped
  11 of 96 (11%), none of them helpful, against 14.1% helpful among the kept. The rate condition
  holds; the 15% share does not. Adopted anyway: the alternative is not a stricter filter but
  writing none of the user's rules (ADR-0191 without answers) or all of them (before ADR-0191),
  and this one keeps every helpful rule while removing only ones that never helped.
- C3, other items kept within 8% of the 11-24 run of the production prompt (240 of 424): 244. Met.
- Of the 11 open suggestions, the status and a project naming convention were judged `one_off`
  and an operational hint `narrow`; the other 8 were kept.

The appraisal does not see instruction files; restatements of them are left to the verifier's
documented check and the comparison at apply, which closed 3 of the 16 suggestions.

Consequences: the digest no longer asks about rules; reports and the overview show the suggestion
section only for earlier runs. This supersedes the decision of ADR-0191 that the user decides on
their own rules; its comparison of rules with kept Memory and instruction files stays.
