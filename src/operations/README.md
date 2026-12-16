# Application operations

[Source map](../../src/README.md) · [Agent guide](../../AGENTS.md)

## Responsibility

Provides user-facing use cases shared by command and tool surfaces: setup, recall, remembering, lifecycle changes, diagnostics and migration.

## Start here

- [recall.ts](recall.ts)
- [remember.ts](remember.ts)
- [memory-lifecycle.ts](memory-lifecycle.ts)
- [memory-merge.ts](memory-merge.ts)
- [maintenance.ts](maintenance.ts)
- [status.ts](status.ts)

## Flow and collaborators

Start at the file matching the command. project.ts and session-migration.ts manage scope changes; portability.ts owns handoff/backup; quality.ts and knowledge-verification.ts expose quality workflows. memory-category.ts files Memory under one of the five knowledge categories (`memstore recategorize`, ADR-0197): one Memory by reference, or a model classification of all active Memory of normal sensitivity into a plan file that is previewed and applied separately; like memory-scope.ts (rescope, ADR-0186) it acts on the user's request, so Human-authored Memory is revised with Human authority and its text kept. remember.ts takes the category of an assertion (`--category`, default `durable_reference`). memory-merge.ts accepts a merge suggestion (`memstore merges accept`, the dashboard's 待处理, ADR-0200): like rescope it writes the merged Memory first, as dreaming Memory in the members' scope with every fact as a claim and `merged-from:` provenance, records the new Memory in `dream_memories` so reconciliation compares new knowledge with it, then archives each member pointing at it. Every member is checked against the catalog first (a member changed since the draft, or whose file the catalog has not reconciled, refuses the merge before anything is written: `suggestion_stale`), and the new Memory's identity is recorded in the suggestion state before it is written, so accepting again after an interruption finishes the same merge. The same file merges the drafts that passed the automatic check (ADR-0201), at most ten in seven days and none with a safety-marked member, and undoes any merge (`memstore merges undo`): the members are restored first, then the merged Memory is archived, and the members are never suggested for merging again. rule-suggestions.ts accepts or dismisses the user's own rules that earlier runs put to the user (`memstore rules`, ADR-0191; new runs no longer do, ADR-0193); accepting goes through `remember assert`.

Initialization writes `[adapters].subagents_enabled = false` in machine-local
configuration. Older configurations receive the same default at Hook read time.

- [cli/command.ts](../../src/cli/command.ts)
- [mcp/server.ts](../../src/mcp/server.ts)
- [candidates/README.md](../../src/candidates/README.md)
- [vault/README.md](../../src/vault/README.md)

## State and side effects

Some operations are read-only; others write Vault/runtime/configuration or install model artifacts. Read the selected operation's preview and apply paths before invoking it on installed data.

## Invariants and change risks

Doctor reports recoverable exhausted Luna work as waiting for evidence/cooldown,
and exhausted recovery as actionable. It does not infer network loss from timeout
alone. Explicit retry resets both the fast-retry epoch and recovery allowance.
Authentication-blocked work remains a warning until subsequent successful model
work establishes healthy authentication. It then shows recovery waiting until
the ordinary Worker completes the operation. Exhausting the two recovery attempts
still requires explicit handling; a healthy model alone cannot clear that warning.

Doctor's `runtime_config` check reads `<runtime>/config.toml` and validates
`[dreaming]`, `[jev]`, `[adapters]` and `[projects]` with the schemas their readers use; `[adapters]`
is checked strictly, so an unknown key is reported although its reader ignores it. It also warns if
`[projects].container_roots` lists unsafe catch-all/temporary paths or roots at/inside an existing
registered Project root (ADR-0209). An invalid section is a warning naming each offending key path
and the validation message, never the value; valid or absent sections are ok. A file that does not
parse is a warning with only the line and column. When registered roots differ on disk from their
recorded `git`/`non_git` `root_kind`, doctor emits an informational `project_roots` check. `projectRegister`
also accepts unregistered `container_child` roots, and `projectRelinkRoot` allows moving a de-gitted
root when the new path has no `.git` marker. The config check reads files only and runs in quick
doctor too.

Deep doctor checks managed installations from the host side: `managed_worker`
probes the foreground socket, and `codex_hooks` warns when Codex has disabled an
owned Hook or the Hook is missing from `hooks.json` (ADR-0169).

Doctor also checks governance, Compact quality and duplicate assessment using
the same recovery eligibility as their Workers. Recoverable waiting and scheduled
retries are informational; exhausted or non-recoverable blocked work is a warning.
`status.governance` includes the safe failure diagnostic, attempt and recovery
counts, and retry time. `operation retry` accepts a blocked or
retrying governance run ID, supports a zero-write preview, and resumes its frozen
checkpoint without resetting completed coverage or lifetime attempts.

`status.corpus_retention` reports the opt-in archive policy, schema readiness,
remaining excess, pending batch, last execution/error and twelve-hour pressure.
Inspecting it never starts archival or migrates the database.

Keep request validation, preview and authorization consistent across CLI/MCP callers. A status request does not authorize repair. Preserve exact Human assertions, project routing and migration continuity.

## Verification

Run from the repository root:

```sh
pnpm exec vitest run tests/integration/operations tests/contract/cli-operations.test.ts tests/contract/session-project-migration.test.ts
```

Check these test scenarios before changing behavior.

## Design references

Use [CONTEXT.md](../../CONTEXT.md) for domain vocabulary, [SPEC.md](../../SPEC.md) for product contracts and the [ADR directory](../../docs/adr/) for decision history. Update this guide when responsibilities, state ownership or verification paths change.
