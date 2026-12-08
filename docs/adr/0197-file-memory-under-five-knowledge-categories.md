---
status: accepted
---

# File Memory under five knowledge categories

ADR-0047 introduced seven controlled categories to rotate variety into the SessionStart pack: a
Memory could carry several category tags, and its primary category was the first tag in a fixed
precedence. Dreaming, which now writes almost all Agent-derived Memory, never used them. It mapped
its six claim types onto three categories (`preference_constraint`,
`workflow_environment_toolchain`, `durable_reference`), and `remember assert` filed every
Human-authored assertion under `durable_reference`. On 2026-12-08 all 853 Memories of the
installation sat in those three, so the dashboard's category view said little. Pitfalls had no
category of their own, so the archiving protection meant for them never applied.

An evaluation on 400 of the 627 active Memories had two models (gpt-6-luna and gpt-6.1-terra)
classify each one independently. The tag-plus-precedence use of the seven categories agreed
worst (kappa 0.63): safety and applicability come first and fit almost anything. Single-choice
schemes reached 0.75–0.78 and did not differ significantly. The smallest categories, safety,
applicability, environment and reference, were the least reliable, with 38–59% agreement on
items either model put there. A five-category scheme matched the best agreement, was the most
stable when one model labelled twice (kappa 0.95), and was the most evenly spread.

Decision: each Memory takes exactly one of five knowledge categories, chosen for what it mainly
tells an agent. The existing keys are kept:

- `preference_constraint` (要求与决定): preferences, requirements, decisions and rules from people.
- `architecture_contract` (系统机制): how a system, code, tool or API works, including the
  software's own rules and invariants.
- `workflow_environment_toolchain` (操作与环境): how to do something, and how a machine or account
  is actually set up.
- `failure_recovery_hazard` (坑与故障): pitfalls, counter-intuitive behaviour, known defects, and how
  to diagnose and recover from failures.
- `durable_reference` (资料与背景): where material lives, background, names and versions.

`safety_data_integrity` and `applicability_limitation` remain valid for existing Memory but are
no longer assigned. Safety is the `safety` importance tag. It keeps the critical priority tier,
and it now also gives the hard protection from capacity archiving that the safety category gave.
Applicability stays in the applicability fields. `categoryTags` holds the one category.

Dreaming asks the judge model for the category and safety mark of the items it may write, in
one call per apply batch, with the instruction text the evaluation validated
(`knowledgeCategoryInstruction`). It files new Memory under the answer and refiles a dreaming
Memory it revises. Without an answer (the call failed or skipped an item), new Memory falls back
to the claim-type mapping, and a revised Memory keeps its category; a failed call never holds up
apply. `remember assert --category` lets the user or their agent
choose. `memstore recategorize` changes one Memory, or classifies all active Memory of normal
sensitivity into a plan file and then applies the plan. It previews by default and skips a
Memory revised since the plan was made. As with rescope (ADR-0186), the change is made on the
user's request, so Human-authored Memory is revised with Human authority and its text is
untouched. Private Memory is never sent to the model. A plan's `safety: false` never removes a
mark, and a Memory still filed under `safety_data_integrity` counts as marked. A category-only
revision keeps the knowledge's revision time (one millisecond later, so it orders after its
predecessor), so refiling is not fresh activity for capacity and does not reorder the library.
It also carries a Human-authored Memory's injection summary (ADR-0155) to the new revision. A
classification call that fails is tried once more, and a batch that fails twice is left out of
the plan.

Consequences: SessionStart rotation (off by default) now rotates through five categories. The
ADR-0047 precedence still decides between tags of older Memory. Hard protection now covers
`failure_recovery_hazard`, which dreaming produces for the first time, and safety-tagged Memory,
so more Agent-derived Memory is exempt from capacity archiving. Each apply batch makes one more
judge call. Categories come from one model judgment, and the two evaluated models disagreed on
about one Memory in six, mostly between system mechanism and pitfall.
