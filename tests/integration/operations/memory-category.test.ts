import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";

import {
  applyCategoryPlan,
  applyMemoryCategoryChange,
  classifyMemoryCategories,
  previewMemoryCategoryChange,
  type MemoryCategorizer
} from "../../../src/operations/memory-category.js";
import { hasMemorySummary, storeMemorySummary } from "../../../src/quality/summaries.js";
import { openRuntimeDatabase } from "../../../src/runtime/database.js";
import { readCanonicalMemory, writeCanonicalMemory, type CanonicalMemory } from "../../../src/vault/index.js";
import { makeCanonicalMemory } from "../../helpers/canonical-memory.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const ids = {
  agent: "msmem_123e4567-e89b-42d3-a456-426614179401",
  human: "msmem_123e4567-e89b-42d3-a456-426614179402",
  private: "msmem_123e4567-e89b-42d3-a456-426614179403",
  archived: "msmem_123e4567-e89b-42d3-a456-426614179404"
};

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "memstore-recategorize-"));
  roots.push(root);
  const runtimeRoot = join(root, "runtime");
  const vaultRoot = join(root, "vault");
  const write = (memory: CanonicalMemory) =>
    writeCanonicalMemory({ runtimeRoot, vaultRoot, actor: memory.authority === "human_authored" ? "human" : "agent", memory });
  await write(makeCanonicalMemory({
    memoryId: ids.agent, revisionId: "msrev_123e4567-e89b-42d3-a456-426614179411", authority: "agent_derived",
    primaryCategory: "durable_reference", importanceTags: [],
    body: "TTEH 的 setVideo 会清空未保存的缓存，调用前先保存。"
  }));
  await write(makeCanonicalMemory({
    memoryId: ids.human, revisionId: "msrev_123e4567-e89b-42d3-a456-426614179412", authority: "human_authored",
    primaryCategory: "durable_reference", importanceTags: [],
    body: "以后提 MR 都用 Bits。"
  }));
  await write({ ...makeCanonicalMemory({
    memoryId: ids.private, revisionId: "msrev_123e4567-e89b-42d3-a456-426614179413", authority: "agent_derived",
    primaryCategory: "durable_reference", body: "Private note that never leaves the machine."
  }), sensitivity: "private" });
  await write(makeCanonicalMemory({
    memoryId: ids.archived, revisionId: "msrev_123e4567-e89b-42d3-a456-426614179414", authority: "agent_derived",
    lifecycle: "archived", primaryCategory: "durable_reference", body: "An archived statement."
  }));
  const read = async (memoryId: string) => (await readCanonicalMemory({ runtimeRoot, vaultRoot, memoryId }))?.memory;
  return { runtimeRoot, vaultRoot, read };
}

test("recategorize files one Memory under a knowledge category without touching anything else", async () => {
  const f = await fixture();
  const request = { runtimeRoot: f.runtimeRoot, vaultRoot: f.vaultRoot, memory: "M:1", category: "failure_recovery_hazard" as const,
    changedAt: "2026-12-08T10:00:00.000Z" };
  await expect(previewMemoryCategoryChange(request)).resolves.toMatchObject({
    dryRun: true, state: "preview", memoryRef: "M:1", from: "durable_reference", to: "failure_recovery_hazard", safety: { from: false, to: false } });
  expect((await f.read(ids.agent))?.primaryCategory).toBe("durable_reference");

  const before = await f.read(ids.agent);
  const applied = await applyMemoryCategoryChange({ ...request, safety: true });
  expect(applied).toMatchObject({ dryRun: false, state: "recategorized", safety: { from: false, to: true } });
  const after = await f.read(ids.agent);
  expect(after).toMatchObject({ primaryCategory: "failure_recovery_hazard", categoryTags: ["failure_recovery_hazard"], importanceTags: ["safety"],
    authority: "agent_derived", body: before?.body, predecessorRevisionId: before?.revisionId });
  // The representations stay usable: they now belong to the new revision.
  expect(after?.representations.compact.sourceRevisionId).toBe(after?.revisionId);
  expect(after?.representations.compact.text).toBe(before?.representations.compact.text);

  // Same category again is unchanged; clearing the safety mark is a change.
  await expect(applyMemoryCategoryChange(request)).resolves.toMatchObject({ state: "unchanged" });
  await applyMemoryCategoryChange({ ...request, safety: false });
  expect((await f.read(ids.agent))?.importanceTags).toEqual([]);
  // Only the five knowledge categories are accepted, and only for active Memory.
  await expect(applyMemoryCategoryChange({ ...request, category: "safety_data_integrity" as never })).rejects.toThrow();
  await expect(applyMemoryCategoryChange({ ...request, memory: ids.archived })).rejects.toThrow("Only an active Memory can change category");
});

test("a Human-authored Memory is recategorized on the user's request and stays Human-authored", async () => {
  const f = await fixture();
  const before = await f.read(ids.human);
  await applyMemoryCategoryChange({ runtimeRoot: f.runtimeRoot, vaultRoot: f.vaultRoot, memory: ids.human, category: "preference_constraint",
    changedAt: "2026-12-08T10:00:00.000Z" });
  expect(await f.read(ids.human)).toMatchObject({ authority: "human_authored", originKind: before?.originKind, body: before?.body,
    primaryCategory: "preference_constraint", categoryTags: ["preference_constraint"] });
});

test("classification plans skip private and, unless asked, Human-authored Memory; applying skips what changed since", async () => {
  const f = await fixture();
  const seen: string[] = [];
  const categorizer: MemoryCategorizer = {
    categorize: (request) => {
      seen.push(...request.items.map((item) => `${item.author}:${item.text}`));
      // The model answers for the first item only when there are two, to exercise unanswered ones.
      return Promise.resolve({ results: request.items.slice(0, request.items.length > 1 ? 1 : request.items.length).map((item) => ({
        id: item.id, category: item.text.includes("Bits") ? "preference_constraint" as const : "failure_recovery_hazard" as const, safety: true
      })) });
    }
  };
  const agentOnly = await classifyMemoryCategories({ ...f, categorizer, includeHuman: false, createdAt: "2026-12-08T10:00:00.000Z" });
  expect(seen).toEqual(["agent 提炼:TTEH 的 setVideo 会清空未保存的缓存，调用前先保存。"]);
  expect(agentOnly).toMatchObject({ includeHuman: false, unanswered: [],
    entries: [{ memoryId: ids.agent, memoryRef: "M:1", from: "durable_reference", to: "failure_recovery_hazard", safety: true, authority: "agent_derived" }] });

  seen.length = 0;
  const withHuman = await classifyMemoryCategories({ ...f, categorizer, includeHuman: true, createdAt: "2026-12-08T10:00:00.000Z", batchSize: 2 });
  expect(seen).toHaveLength(2);
  expect(seen.some((item) => item.includes("Private"))).toBe(false);
  expect(withHuman.entries).toHaveLength(1);
  expect(withHuman.unanswered).toEqual(["M:2"]);

  const plan = { ...agentOnly, entries: [...agentOnly.entries, { memoryId: ids.human, memoryRef: "M:2", revisionId: "msrev_123e4567-e89b-42d3-a456-426614179412",
    authority: "human_authored" as const, from: "durable_reference", to: "preference_constraint" as const, safety: false }] };
  const preview = await applyCategoryPlan({ ...f, plan, apply: false, changedAt: "2026-12-08T11:00:00.000Z" });
  expect(preview).toMatchObject({ dryRun: true, counts: { would_change: 2, recategorized: 0 },
    distribution: { failure_recovery_hazard: 1, preference_constraint: 1 } });
  expect((await f.read(ids.agent))?.primaryCategory).toBe("durable_reference");

  // The Human-authored Memory is revised after the plan was made: applying leaves it alone.
  await applyMemoryCategoryChange({ ...f, memory: ids.human, category: "durable_reference", safety: true, changedAt: "2026-12-08T10:30:00.000Z" });
  const applied = await applyCategoryPlan({ ...f, plan, apply: true, changedAt: "2026-12-08T11:00:00.000Z" });
  expect(applied).toMatchObject({ dryRun: false, counts: { recategorized: 1, stale: 1 } });
  expect(await f.read(ids.agent)).toMatchObject({ primaryCategory: "failure_recovery_hazard", importanceTags: ["safety"] });
  expect((await f.read(ids.human))?.importanceTags).toEqual(["safety"]);

  // A plan's `safety: false` never removes a mark someone set.
  const current = await f.read(ids.agent);
  const keep = { ...agentOnly, entries: agentOnly.entries.map((entry) => ({ ...entry, safety: false, revisionId: current?.revisionId ?? "" })) };
  await expect(applyCategoryPlan({ ...f, plan: keep, apply: true, changedAt: "2026-12-08T12:00:00.000Z" }))
    .resolves.toMatchObject({ counts: { unchanged: 1 } });
  expect((await f.read(ids.agent))?.importanceTags).toEqual(["safety"]);
});

test("refiling keeps what the text earned: its summary, its revision time, and a legacy safety mark (ADR-0197)", async () => {
  const f = await fixture();
  const before = await f.read(ids.human);
  // A long Human-authored Memory is injected through a summary keyed by its revision.
  const database = await openRuntimeDatabase(f.runtimeRoot);
  try {
    storeMemorySummary(database, { memoryId: ids.human, revisionId: before?.revisionId ?? "", summary: "提 MR 用 Bits。", renderedTokenCount: 8,
      generatorIdentity: "test", validationReasonCode: "exact", now: "2026-12-08T09:00:00.000Z" });
  } finally {
    database.close();
  }
  const result = await applyMemoryCategoryChange({ ...f, memory: ids.human, category: "preference_constraint", changedAt: "2026-12-08T10:00:00.000Z" });
  const after = await f.read(ids.human);
  const check = await openRuntimeDatabase(f.runtimeRoot);
  try {
    expect(hasMemorySummary(check, ids.human, result.revisionId ?? "")).toBe(true);
  } finally {
    check.close();
  }
  // Filing is not new knowledge: the revision time moves by one millisecond only.
  expect(Date.parse(after?.revisedAt ?? "") - Date.parse(before?.revisedAt ?? "")).toBe(1);

  // A Memory filed under the older safety category keeps its safety status as the tag.
  await writeCanonicalMemory({ ...f, actor: "agent", memory: makeCanonicalMemory({
    memoryId: "msmem_123e4567-e89b-42d3-a456-426614179405", revisionId: "msrev_123e4567-e89b-42d3-a456-426614179415", authority: "agent_derived",
    primaryCategory: "safety_data_integrity", importanceTags: [], body: "Never print private key files."
  }) });
  await expect(previewMemoryCategoryChange({ ...f, memory: "msmem_123e4567-e89b-42d3-a456-426614179405", category: "preference_constraint",
    changedAt: "2026-12-08T10:00:00.000Z" })).resolves.toMatchObject({ safety: { from: true, to: true } });
  await applyMemoryCategoryChange({ ...f, memory: "msmem_123e4567-e89b-42d3-a456-426614179405", category: "preference_constraint",
    changedAt: "2026-12-08T10:00:00.000Z" });
  expect((await f.read("msmem_123e4567-e89b-42d3-a456-426614179405"))?.importanceTags).toEqual(["safety"]);
});

test("a classification call that fails is tried again, and a batch that fails twice is left unanswered", async () => {
  const f = await fixture();
  let calls = 0;
  const flaky: MemoryCategorizer = {
    categorize: (request) => {
      calls += 1;
      if (calls === 1) return Promise.reject(new Error("network"));
      return Promise.resolve({ results: request.items.map((item) => ({ id: item.id, category: "architecture_contract" as const, safety: false })) });
    }
  };
  const recovered = await classifyMemoryCategories({ ...f, categorizer: flaky, includeHuman: false, createdAt: "2026-12-08T10:00:00.000Z" });
  expect(recovered.entries.map((entry) => entry.to)).toEqual(["architecture_contract"]);
  const broken: MemoryCategorizer = { categorize: () => Promise.reject(new Error("down")) };
  const unanswered = await classifyMemoryCategories({ ...f, categorizer: broken, includeHuman: true, createdAt: "2026-12-08T10:00:00.000Z" });
  expect(unanswered).toMatchObject({ entries: [], unanswered: ["M:1", "M:2"] });
});
