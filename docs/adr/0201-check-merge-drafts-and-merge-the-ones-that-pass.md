---
status: accepted
---

# Check merge drafts and merge the ones that pass

ADR-0200 drafts merges of one topic's fragments once a week and merges nothing until the user
accepts a draft. On 2026-12-11 the user asked for the judging and merging to be automatic. Merging
without a check is not safe: of 18 first drafts an independent model found 4 that needed a fix,
three for a dropped detail (a port, a method name, a service name) and one for a generalization the
members did not state, and the values a merge drops are the ones an agent looks up.

Decision:

- Every open draft is checked before it can merge. A value match: code spans, flags, paths,
  dotted, snake_case or camelCase identifiers and numbers of two or more digits in a member must
  appear verbatim in the draft ([dreaming/merge-check.ts](../../src/dreaming/merge-check.ts)). And
  an independent review by `merge_check_model` (default `gpt-6.2-sol`, high effort), not the model
  that drafted: same topic, nothing lost, nothing added, the statement says what the Memory governs,
  and no rule stated more widely than the members limit it (a statement that drops a condition or
  an object is a change of meaning). A draft passes only if the reviewer accepts it as it is with
  nothing lost or added and no value is missing.
- A draft that fails on the same topic is revised once by the drafting model with what the check
  found, then checked again. One that fails again, or is not one topic, waits for the user in 待处理
  with the findings, as every draft did before.
- A draft that passes is merged as if the user had accepted it (ADR-0200: the merged Memory first,
  then the members archived pointing at it), unless a member is safety-marked or the draft shares
  two or more members with a merge the user declined or undid, and at most ten in seven days; the
  others wait for the next week or the user. An automatic merge that was interrupted is finished
  the next night; a second process starting the same merge is refused (`merge_in_progress`).
- A check or revision applies only to the text it read: if the draft changed while the model was
  out (another process revised it), the result is dropped and the new text waits for its own check.
  A revision that brings nothing usable makes the failed check final, so the draft reaches the user.
  Drafting and checking keep separate failure records, so a failure of one never resets the other's
  wait and the report stage always reaches its report.
- Each step of the dream report stage makes at most one call: drafting first (weekly), then checks
  of drafts not yet checked in their current text, then revisions; then the merges, which make no
  call. The checks run every night, so a draft is merged within a night or two of being drafted.
- Every merge, automatic or not, can be undone in one step (`memstore merges undo <id>`, 「撤销」 in
  the overview's 「最近整理」): the members are restored, then the merged Memory is archived, and the
  members are never suggested for merging again. Members first, so an interruption leaves the
  knowledge active twice rather than gone; undoing again finishes it. If a member can no longer be
  restored (purged, or archived since for another reason), undo refuses before writing anything
  (`undo_unavailable`), so the merged Memory is never the only copy to go. 「最近整理」 lists the merges of
  its window, automatic ones marked.
- 待处理 lists every open draft with where its check stands, but counts only those left to the user
  (failed, safety-marked, overlapping a declined merge, interrupted, or every draft when automatic
  merging is off). `merge_auto = false`
  returns to ADR-0200.

Evaluation, before turning it on, on the 26 drafts the ADR-0200 evaluation produced, with
gpt-6.1-sol's review of them as the reference (17 acceptable as they were, 9 not; a model, not a
person, of the same family as the reviewer):

- The value match flagged none of the 17 and 3 of the 9 (the dropped port, method name and service
  name). Numbers match only whole (a member's port 80 is not kept by 8080), a dotted run of digits
  such as an address counting as one value; on the 26 drafts and their revisions this flags the
  same drafts.
- gpt-6.2-sol with the ADR-0200 review prompt passed 11 drafts, 10 of the 17 and 1 of the 9: a
  statement that widened 「脚本文字翻译」 to 「翻译」. Drafts it failed, revised once by Luna, passed
  10 of 15, all accepted by gpt-6.1-sol on review.
- With the scope rule added (its example deliberately from another domain), it passed 4 drafts,
  all among the 17, and failed the widened one. It now fails many drafts the reference accepted,
  mostly for a statement that drops a condition the members state (「绑定工作日历时」, 「建议」 made
  「需」), which is the same kind of error. Of the 15 revised drafts it passed 12, all accepted on
  review. The 7 drafts that only the stricter check fails were not revised in the evaluation; that
  first happens on the live drafts.
- Projected on the 22 open suggestions: 15 merge, 1 waits for the user, 6 depend on their revision.
  The evaluation cost about 400,000 tokens; checking and revising the 22 is estimated at 170,000,
  and later weeks only changed themes.

Consequences: a merge can now happen without the user reading it, so the trust rests on the check
and on undo. Restored members keep their successor pointer to the archived merged Memory, as
`memstore restore` keeps it, since the Vault keeps owned values a revision omits. Knowledge a later
dreaming run added to a merged Memory is archived with it when the merge is undone.
