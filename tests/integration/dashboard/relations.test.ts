import { afterAll, beforeAll, describe, expect, test } from "vitest";

import type { RelationsResult } from "../../../src/dashboard/api/relations.js";
import type { DashboardServer } from "../../../src/dashboard/server.js";
import { openRuntimeDatabase } from "../../../src/runtime/database.js";
import {
  callDashboard,
  createDashboardFixture,
  fixtureMemories,
  fixtureProjects,
  startFixtureDashboard,
  type DashboardFixture
} from "../../helpers/dashboard-fixture.js";

const activeLabels = new Set(fixtureMemories
  .map((memory, index) => ({ memory, label: `M:${String(index + 1)}` }))
  .filter(({ memory }) => memory.lifecycle !== "archived")
  .map(({ label }) => label));
const scopeOf = new Map(fixtureMemories.map((memory, index) => [`M:${String(index + 1)}`, memory]));

/** Adds receipts that select the given fixture memories together. */
async function addReceipts(fixture: DashboardFixture, receipts: readonly { readonly kind: string; readonly selected: readonly number[] }[]): Promise<void> {
  const database = await openRuntimeDatabase(fixture.runtimeRoot);
  try {
    const insertReceipt = database.prepare(
      `INSERT INTO retrieval_receipts(
         receipt_id, caller_kind, caller_identity, query_identity, normalized_query, scope_binding,
         project_id, rendered_token_count, budget_tier, semantic_stage, empty_reason, latency_ms, created_at, timing_json
       ) VALUES (?, ?, 'fixture', ?, 'q', 'project', ?, 40, 'standard', 'complete', NULL, 100, '2026-12-06T08:00:00.000Z', '{}')`
    );
    const insertItem = database.prepare(
      `INSERT INTO retrieval_receipt_items(
         receipt_id, memory_id, revision_id, rank_ordinal, relevance_band, representation_kind,
         rendered_token_count, score, reasons_json, outcome, omission_reason
       ) VALUES (?, ?, ?, ?, 'high', 'compact', 20, 80, '[]', 'selected', NULL)`
    );
    receipts.forEach((receipt, index) => {
      const id = `msreceipt_together-${String(index)}`;
      insertReceipt.run(id, receipt.kind, `together-${String(index)}`, fixtureProjects.alpha.id);
      receipt.selected.forEach((memoryIndex, rank) => {
        const memoryId = fixture.memoryIds[memoryIndex] ?? "";
        const revision = database.prepare("SELECT current_revision_id FROM memory_catalog WHERE memory_id = ?").get(memoryId);
        insertItem.run(id, memoryId, String(revision?.current_revision_id ?? ""), rank);
      });
    });
  } finally {
    database.close();
  }
}

describe("relations over an indexed fixture", () => {
  let fixture: DashboardFixture;
  let server: DashboardServer;

  beforeAll(async () => {
    fixture = await createDashboardFixture({ withIndex: true });
    // The fixture already has one user prompt that selected M:2 and M:3. One more makes the pair
    // count; session starts never do; a pair with the archived M:6 is left out.
    await addReceipts(fixture, [
      { kind: "user_prompt", selected: [1, 2] },
      { kind: "session_start", selected: [1, 2] },
      { kind: "session_start", selected: [1, 2] },
      { kind: "user_prompt", selected: [1, 5] },
      { kind: "user_prompt", selected: [1, 5] },
      { kind: "user_prompt", selected: [3, 0] },
      { kind: "user_prompt", selected: [3, 0] }
    ]);
    server = await startFixtureDashboard(fixture);
  });

  afterAll(async () => {
    await server.close();
    await fixture.cleanup();
  });

  test("pairs memories injected into the same user prompt, active ones only", async () => {
    const response = await callDashboard(server, "/api/map/relations");
    expect(response.status, JSON.stringify(response.body.error)).toBe(200);
    const result = response.body.result as RelationsResult;
    // M:2 and M:3 are both alpha; M:1 is Global and M:4 is beta.
    const pairs = result.together
      .map((pair) => ({ pair: [pair.a, pair.b].sort().join("-"), count: pair.count, crossHall: pair.crossHall }))
      .sort((left, right) => left.pair.localeCompare(right.pair));
    expect(pairs).toEqual([
      { pair: "M:1-M:4", count: 2, crossHall: true },
      { pair: "M:2-M:3", count: 2, crossHall: false }
    ]);
    expect(result.hubs).toEqual([]);
  });

  test("derives semantic relations from the index for active memories only", async () => {
    const result = (await callDashboard(server, "/api/map/relations")).body.result as RelationsResult;
    expect(result.semanticUnavailable).toBeNull();
    expect(result.indexRevisionId).toMatch(/^msindex_/u);
    expect(new Set(Object.keys(result.neighbors))).toEqual(activeLabels);
    for (const [label, list] of Object.entries(result.neighbors)) {
      expect(list.length).toBe(Math.min(result.rules.neighborCount, activeLabels.size - 1));
      expect(list.every((entry) => activeLabels.has(entry.label) && entry.label !== label)).toBe(true);
    }
    for (const pair of result.duplicates) expect(pair.similarity).toBeGreaterThanOrEqual(result.rules.duplicateSimilarity);
    for (const pair of result.echoes) {
      expect(pair.similarity).toBeGreaterThanOrEqual(result.rules.echoSimilarity);
      const [a, b] = [scopeOf.get(pair.a), scopeOf.get(pair.b)];
      expect(a?.scope).not.toBe(b?.scope);
      expect(a?.authority === "human_authored" && b?.authority === "human_authored").toBe(false);
    }
    const mentioned = [
      ...result.duplicates.flatMap((pair) => [pair.a, pair.b]),
      ...result.echoes.flatMap((pair) => [pair.a, pair.b]),
      ...result.themes.flatMap((theme) => theme.members)
    ];
    expect(mentioned.every((label) => activeLabels.has(label))).toBe(true);
    // Every fixture memory is younger than the dormant cutoff or has been injected.
    expect(result.dormant).toEqual({ total: 0, unseen: [], passedOver: [] });
    expect(result.dismissedPairs).toBe(0);
  });

  test("a pair marked as not the same is hidden until restored, and neither memory changes", async () => {
    const before = (await callDashboard(server, "/api/map/relations")).body.result as RelationsResult;
    // Any two active memories will do: the route takes the pair as given.
    const body = { a: "M:2", b: "M:3", kind: "duplicate" };
    const preview = await callDashboard(server, "/api/map/relations/dismiss", { method: "POST", body: { ...body, apply: false } });
    expect(preview.status, JSON.stringify(preview.body.error)).toBe(200);
    expect(preview.body.result).toMatchObject({ dryRun: true, alreadyDismissed: false });
    const applied = await callDashboard(server, "/api/map/relations/dismiss", { method: "POST", body: { ...body, apply: true } });
    expect(applied.body.result).toMatchObject({ dryRun: false, dismissed: true });
    const after = (await callDashboard(server, "/api/map/relations")).body.result as RelationsResult;
    expect(after.dismissedPairs).toBe(1);
    const has = (result: RelationsResult) => [...result.duplicates, ...result.echoes]
      .some((pair) => [pair.a, pair.b].sort().join("-") === "M:2-M:3");
    expect(has(after)).toBe(false);
    expect((await callDashboard(server, "/api/map/relations/dismiss", { method: "POST", body: { a: "M:2", b: "M:2", kind: "echo", apply: true } })).status).toBe(400);

    const restored = await callDashboard(server, "/api/map/relations/restore", { method: "POST", body: { apply: true } });
    expect(restored.body.result).toEqual({ dryRun: false, restored: 1 });
    const again = (await callDashboard(server, "/api/map/relations")).body.result as RelationsResult;
    expect(again.dismissedPairs).toBe(0);
    expect(has(again)).toBe(has(before));
  });
});

describe("relations without an index", () => {
  test("still answers usage relations and says why semantic ones are missing", async () => {
    const fixture = await createDashboardFixture();
    const server = await startFixtureDashboard(fixture);
    try {
      const result = (await callDashboard(server, "/api/map/relations")).body.result as RelationsResult;
      expect(result).toMatchObject({ semanticUnavailable: "no_active_index", indexRevisionId: null, duplicates: [], echoes: [], themes: [], neighbors: {} });
      expect(result.together).toEqual([]);
    } finally {
      await server.close();
      await fixture.cleanup();
    }
  });
});
