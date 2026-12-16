# Project identity and session routing

[Source map](../../src/README.md) · [Agent guide](../../AGENTS.md)

## Responsibility

Resolves directories into memory scopes, handles explicit project markers and tracks session-specific project routes.

## Start here

- [index.ts](index.ts)
- [config.ts](config.ts)
- [session-route.ts](session-route.ts)

## Flow and collaborators

resolveProject performs discovery; inspectProject reports identity (read-only); configureProjectMarker handles explicit configuration. `[projects].container_roots` in machine-local `config.toml` ([config.ts](config.ts), ADR-0209) lists parent directories whose direct non-hidden non-Git child directories act as virtual registered roots above an enclosing catch-all root (real registered roots win ties or deeper paths; Git repositories always take precedence). Unresolved lookups from `inspectProject` distinguish `candidate: "git" | "container_child" | "plain"`. A non-Git directory below an enclosing registered root, or an unregistered container child, can also be pre-registered with `memstore project register` (ADR-0171, ADR-0209). Running `git init` inside an already-registered plain directory preserves its existing `project_id`, and both Git and non-Git registration paths re-check inside `BEGIN IMMEDIATE` to prevent concurrent hook races. Session routes override routing for a migrated thread.

`inspectProject` and `resolveProject` accept an optional AbortSignal. Cancellation kills
the current Git child and propagates rather than being interpreted as a non-Git
directory or invalid marker. A canceled Hook lookup must not register a new
Project. Registration fallback preserves the same signal, including inherited
submodule lookups. Background deferred capture resolution receives the original Session ID.

- [adapters/codex/hook.ts](../../src/adapters/codex/hook.ts)
- [operations/project.ts](../../src/operations/project.ts)
- [operations/session-migration.ts](../../src/operations/session-migration.ts)

## State and side effects

Writes project registrations and routing records; explicit marker operations may write .memstore-project. Ordinary discovery must not create an explicit marker.

## Invariants and change risks

Preserve distinctions between Git identity, non-Git registered roots and explicit markers. Submodules inherit the parent project unless explicitly overridden. Do not infer shared identity from a directory name alone without the implemented checks.

## Verification

Run from the repository root:

```sh
pnpm exec vitest run tests/integration/projects/project-resolution.test.ts tests/integration/projects/container-roots.test.ts tests/contract/session-project-migration.test.ts
```

Check these test scenarios before changing behavior.

## Design references

Use [CONTEXT.md](../../CONTEXT.md) for domain vocabulary, [SPEC.md](../../SPEC.md) for product contracts and the [ADR directory](../../docs/adr/) for decision history. Update this guide when responsibilities, state ownership or verification paths change.
