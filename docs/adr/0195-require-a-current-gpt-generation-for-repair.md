---
status: accepted
---

# Require a current GPT generation for repair

ADR-0035 and ADR-0067 require the Bad Case repair workflow to run in a user-started foreground
Codex session on GPT-5.6, and `repair prepare` checked the active model against `gpt-5.6`. Codex
has since moved to GPT-6 (`gpt-6-luna`, `gpt-6.1-terra`, `gpt-6.1-sol`), so every current session
failed the check and was told not to claim the requirement, which made the warning noise.

Decision: the requirement is a GPT model of generation 6 or later, in any tier.
`repair prepare` reports `required: "gpt-6-or-later"`; a model identity such as `gpt-6.1-sol` or
`gpt-7` satisfies it, while `gpt-5.6`, another vendor's model or an unknown identity does not and
keeps the warning. The memstore-repair Skill states the same. The rest of ADR-0035 and ADR-0067
is unchanged: the session is still user-started and foreground, and repair never runs silently.

Consequences: the check no longer goes stale at each model release, at the cost of accepting a
future generation without review. Repairs prepared earlier on GPT-5.6 now inspect as unconfirmed,
since the requirement is computed from the recorded model.
