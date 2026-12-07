# Installation and managed host integration

[Source map](../../src/README.md) · [Agent guide](../../AGENTS.md)

## Responsibility

Plans and applies installation of hooks, MCP configuration, worker launch settings and supporting assets.

## Start here

- [setup.ts](setup.ts)
- [managed.ts](managed.ts)
- [codex-hook-state.ts](codex-hook-state.ts)
- [worker-launch-agent.ts](worker-launch-agent.ts)

## Flow and collaborators

previewFriendlySetup / applyFriendlySetup provide the installer workflow; managed.ts owns manifests, preservation, upgrades, uninstall and native-memory cutover. codex-hook-state.ts reads, without writing, whether Codex still runs each owned Hook; `doctor --deep` reports the result as `codex_hooks` (ADR-0169). Codex keys `hooks.state` by Hook position, so another tool that reorders `hooks.json` can leave a disabled flag on a MemStore Hook.

Setup mode: an explicit `--mode` always wins. Without it, a new installation is Active; an existing one stays Active while its Codex files match an Active cutover, and while a cutover they no longer match (a legacy one awaiting adoption) is in place unless Shadow was recorded after it; otherwise it keeps the mode recorded in `<runtime>/install/setup.json`, and stays Shadow when nothing is recorded (installations made before the record existed). The preview reports the choice as `modeSource`, and a kept Shadow preview carries a `cutover.note` that `--mode active` switches it. Apply writes the record before starting the Worker, so an Active setup whose Worker failed stays in Shadow and a rerun without `--mode` resumes to Active. `integration rollback-cutover` records Shadow, so a later rerun does not switch Codex over again; it needs only the cutover manifest, so it runs before the ownership manifest is read, and a setup record it cannot update comes back as `setupRecordWarning` rather than a failure after Codex was already restored. Setup still refuses `--mode shadow` on an Active installation; roll the cutover back instead.

Managed command hooks have an explicit `MemStore (<event>)` statusMessage.
Stop, SessionStart, UserPromptSubmit and PostToolUse allow two host seconds;
SessionEnd allows three. Updating an existing hook definition may require Codex
trust review; never fabricate a host-owned trusted hash to suppress that review.

- [operations/initialize.ts](../../src/operations/initialize.ts)
- [cli/command.ts](../../src/cli/command.ts)
- [adapters/README.md](../../src/adapters/README.md)

## State and side effects

Writes host configuration and managed files, and can control launch services. Tests must use isolated configuration roots, not the operator's real account.

worker-launch-agent.ts holds the Worker job label and its launchctl access. `integration uninstall` boots the Worker job out (`launchctl bootout gui/<uid>/<label>`; a job launchd reports as unknown, exit 113, counts as stopped; any other launchctl failure, or running as root, stops the uninstall) after the owned targets pass their pre-check and before it removes or restores any of them, so a deleted plist never leaves a Worker running; if the job cannot be stopped, nothing is removed. `uninstallManagedIntegration` takes the launchctl access as a required argument. The real Worker job uses the same label as any test installation, so tests and evidence scripts pass a fake and never reach launchctl. `integration uninstall --preview` reads the ownership manifest and lists the Worker stop and every target apply removes or restores (including the `memstore` CLI wrapper), in apply order, together with targets that have diverged and would make apply refuse.

## Invariants and change risks

Never overwrite unmanaged user configuration merely to make installation pass. Preserve preview-first behavior and divergence detection. Installing, enabling active injection and changing native memory are explicit operations.

The ownership manifest records the request that installed it (`request`: home, checkout, Vault, Runtime, notifier source, Node, Codex executable, Luna Codex home and embedding model directory), and the request identity covers the same fields. `memstore integration …` on an installed Runtime defaults every request field it is not given to the recorded value, so the installed command works from any directory; explicit flags still win, and an explicit `--repo` also moves the notifier default into that checkout. For a manifest written before requests were recorded, managed.ts recovers them from the Worker plist in the manifest and uses them only when they reproduce the request identity. Only the Runtime root is required (`--runtime` or `MEMSTORE_RUNTIME_ROOT`); the Vault falls back to the recorded one.

`integration upgrade` can update the owned CLI and the notifier executable, Info.plist and signature resources from the supplied built app. It compares current bytes with the ownership manifest before replacement; notifier drift is not adopted silently. This upgrade does not rewrite Hooks, change native memory or restart the Worker. Register the installed bundle with LaunchServices after updating native artifacts and validate notification click behavior separately from delivery.

## Verification

Run from the repository root:

```sh
pnpm exec vitest run tests/contract/friendly-setup.test.ts tests/integration/managed-install/preservation.test.ts tests/fault/managed-install/divergence.test.ts
```

Check these test scenarios before changing behavior.

## Design references

Use [CONTEXT.md](../../CONTEXT.md) for domain vocabulary, [SPEC.md](../../SPEC.md) for product contracts and the [ADR directory](../../docs/adr/) for decision history. Update this guide when responsibilities, state ownership or verification paths change.
