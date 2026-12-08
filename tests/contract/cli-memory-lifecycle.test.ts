import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";

import { writeCanonicalMemory } from "../../src/vault/index.js";
import { makeCanonicalMemory } from "../helpers/canonical-memory.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function runCli(arguments_: readonly string[]): Promise<Record<string, unknown>> {
  const execution = await execFileAsync(process.execPath, [
    "--import",
    "tsx",
    "src/cli/main.ts",
    ...arguments_,
    "--json"
  ], { cwd: process.cwd() });
  return JSON.parse(execution.stdout) as Record<string, unknown>;
}

test("CLI exposes preview-first archive, restore, and approval-bound purge-memory", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-cli-lifecycle-"));
  roots.push(root);
  const runtimeRoot = join(root, "runtime");
  const vaultRoot = join(root, "vault");
  const backupRoot = join(root, "backup");
  await writeCanonicalMemory({
    runtimeRoot,
    vaultRoot,
    actor: "agent",
    memory: makeCanonicalMemory({
      memoryId: "msmem_123e4567-e89b-42d3-a456-426614179201",
      revisionId: "msrev_123e4567-e89b-42d3-a456-426614179202",
      body: "Remove this obsolete temporary note.",
      authority: "agent_derived"
    })
  });
  const rootsArguments = ["--runtime", runtimeRoot, "--vault", vaultRoot];

  await expect(runCli(["archive", "M:1", "--reason", "obsolete", ...rootsArguments]))
    .resolves.toMatchObject({
      ok: true,
      command: "memory.archive",
      result: { dryRun: true, state: "preview" }
    });
  await expect(runCli(["archive", "M:1", "--reason", "obsolete", "--apply", ...rootsArguments]))
    .resolves.toMatchObject({ result: { dryRun: false, state: "archived" } });
  await expect(runCli(["restore", "M:1", "--apply", ...rootsArguments]))
    .resolves.toMatchObject({ command: "memory.restore", result: { state: "restored" } });
  await runCli(["archive", "M:1", "--reason", "obsolete", "--apply", ...rootsArguments]);
  await cp(vaultRoot, backupRoot, { recursive: true });

  const purgePreview = await runCli([
    "purge-memory",
    "M:1",
    "--backup",
    backupRoot,
    ...rootsArguments
  ]);
  expect(purgePreview).toMatchObject({
    command: "memory.purge",
    result: {
      dryRun: true,
      state: "preview"
    }
  });
  const approvalDigest = (purgePreview.result as { readonly approvalDigest: string }).approvalDigest;
  expect(approvalDigest).toMatch(/^[0-9a-f]{64}$/u);
  await expect(runCli([
    "purge-memory",
    "M:1",
    "--backup",
    backupRoot,
    "--gate",
    approvalDigest,
    "--apply",
    ...rootsArguments
  ])).resolves.toMatchObject({ result: { dryRun: false, state: "purged" } });
});

test("CLI rescope previews by default and moves a Memory to global scope on --apply", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-cli-rescope-"));
  roots.push(root);
  const runtimeRoot = join(root, "runtime");
  const vaultRoot = join(root, "vault");
  await writeCanonicalMemory({ runtimeRoot, vaultRoot, actor: "agent", memory: makeCanonicalMemory({
    memoryId: "msmem_123e4567-e89b-42d3-a456-426614179211", revisionId: "msrev_123e4567-e89b-42d3-a456-426614179212",
    body: "Never print secret files.", authority: "agent_derived"
  }) });
  const rootsArguments = ["--runtime", runtimeRoot, "--vault", vaultRoot];
  await expect(runCli(["rescope", "M:1", "--scope", "global", ...rootsArguments]))
    .resolves.toMatchObject({ command: "memory.rescope", result: { dryRun: true, state: "preview", to: { kind: "global" } } });
  await expect(runCli(["rescope", "M:1", "--scope", "global", "--apply", ...rootsArguments]))
    .resolves.toMatchObject({ result: { state: "rescoped", successor: { memoryRef: "M:2" } } });
  await expect(runCli(["rescope", "M:1", ...rootsArguments])).rejects.toThrow();
});

test("CLI recategorize previews by default, applies with --apply, and applies a plan file (ADR-0197)", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-cli-recategorize-"));
  roots.push(root);
  const runtimeRoot = join(root, "runtime");
  const vaultRoot = join(root, "vault");
  await writeCanonicalMemory({ runtimeRoot, vaultRoot, actor: "agent", memory: makeCanonicalMemory({
    memoryId: "msmem_123e4567-e89b-42d3-a456-426614179221", revisionId: "msrev_123e4567-e89b-42d3-a456-426614179222",
    body: "setVideo clears unsaved caches; save first.", authority: "agent_derived", primaryCategory: "durable_reference", importanceTags: []
  }) });
  const rootsArguments = ["--runtime", runtimeRoot, "--vault", vaultRoot];
  await expect(runCli(["recategorize", "M:1", "--category", "failure_recovery_hazard", ...rootsArguments]))
    .resolves.toMatchObject({ command: "memory.recategorize", result: { dryRun: true, state: "preview", from: "durable_reference", to: "failure_recovery_hazard" } });
  await expect(runCli(["recategorize", "M:1", "--category", "failure_recovery_hazard", "--safety", "true", "--apply", ...rootsArguments]))
    .resolves.toMatchObject({ result: { state: "recategorized", safety: { to: true } } });
  await expect(runCli(["recategorize", "M:1", "--category", "safety_data_integrity", ...rootsArguments])).rejects.toThrow();

  const plan = join(root, "plan.json");
  const current = await runCli(["recall", "show", "M:1", ...rootsArguments]);
  const revisionId = JSON.stringify(current).match(/msrev_[0-9a-f-]{36}/u)?.[0] ?? "";
  await writeFile(plan, JSON.stringify({ schemaVersion: 1, createdAt: "2026-12-08T10:00:00.000Z", includeHuman: false, unanswered: [], entries: [{
    memoryId: "msmem_123e4567-e89b-42d3-a456-426614179221", memoryRef: "M:1", revisionId, authority: "agent_derived",
    from: "failure_recovery_hazard", to: "architecture_contract", safety: false }] }));
  await expect(runCli(["recategorize", "--plan", plan, ...rootsArguments]))
    .resolves.toMatchObject({ command: "memory.recategorize.plan", result: { dryRun: true, counts: { would_change: 1 } } });
  await expect(runCli(["recategorize", "--plan", plan, "--apply", ...rootsArguments]))
    .resolves.toMatchObject({ result: { dryRun: false, counts: { recategorized: 1 } } });
});
