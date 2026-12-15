import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import type { RelationsResult } from "../../../src/dashboard/api/relations.js";
import type { DashboardServer } from "../../../src/dashboard/server.js";
import { mergeSuggestionsPath } from "../../../src/dreaming/merges.js";
import { buildRetrievalIndex } from "../../../src/retrieval/index.js";
import { openRuntimeDatabase } from "../../../src/runtime/database.js";
import { writeCanonicalMemory } from "../../../src/vault/index.js";
import { makeCanonicalMemory } from "../../helpers/canonical-memory.js";
import {
  callDashboard,
  createDashboardFixture,
  fixtureEmbeddingAdapter,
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

  test("derives centered semantic relations for active memories only, matching memory detail neighbors", async () => {
    const result = (await callDashboard(server, "/api/map/relations")).body.result as RelationsResult;
    expect(result.semanticUnavailable).toBeNull();
    expect(result.indexRevisionId).toMatch(/^msindex_/u);
    expect(new Set(Object.keys(result.neighbors))).toEqual(activeLabels);
    for (const [label, list] of Object.entries(result.neighbors)) {
      expect(list.length).toBe(Math.min(result.rules.neighborCount, activeLabels.size - 1));
      expect(list.every((entry) => activeLabels.has(entry.label) && entry.label !== label)).toBe(true);
      expect(list.map((entry) => entry.score)).toEqual([...list.map((entry) => entry.score)].sort((left, right) => right - left));
    }
    for (const pair of result.duplicates) {
      expect(pair.score).toBeGreaterThanOrEqual(result.rules.duplicateScore);
      const [a, b] = [scopeOf.get(pair.a), scopeOf.get(pair.b)];
      expect(a?.scope).toBe(b?.scope);
      if (a?.authority === "human_authored" && b?.authority === "human_authored") {
        expect(pair.score).toBeGreaterThanOrEqual(result.rules.humanPairScore);
      }
    }
    for (const pair of result.echoes) {
      expect(pair.score).toBeGreaterThanOrEqual(result.rules.echoScore);
      const [a, b] = [scopeOf.get(pair.a), scopeOf.get(pair.b)];
      expect(a?.scope).not.toBe(b?.scope);
      if (a?.authority === "human_authored" && b?.authority === "human_authored") {
        expect(pair.score).toBeGreaterThanOrEqual(result.rules.humanPairScore);
      }
    }
    const mentioned = [
      ...result.duplicates.flatMap((pair) => [pair.a, pair.b]),
      ...result.echoes.flatMap((pair) => [pair.a, pair.b]),
      ...result.themes.flatMap((theme) => theme.members)
    ];
    expect(mentioned.every((label) => activeLabels.has(label))).toBe(true);
    // Every fixture memory is younger than the dormant cutoff or has been injected.
    expect(result.dormant).toEqual({ total: 0, unseen: [], passedOver: [] });
    expect(result.hidden).toEqual({ duplicates: 0, echoes: 0 });
    expect(result.dismissedPairs).toBe(0);
    expect(result.mergeMembership).toEqual({});

    // Cross-page consistency: palace neighbors and memory detail neighbors report identical centered scores.
    const detailResponse = await callDashboard(server, "/api/memories/M:2");
    expect(detailResponse.status).toBe(200);
    const detailNeighbors = (detailResponse.body.result as { neighbors: { items: { label: string; score: number; similarity: number }[] } }).neighbors.items;
    const palaceNeighbors = result.neighbors["M:2"] ?? [];
    expect(palaceNeighbors.length).toBeGreaterThan(0);
    expect(detailNeighbors.slice(0, palaceNeighbors.length).map(({ label, score, similarity }) => ({ label, score, similarity })))
      .toEqual(palaceNeighbors);
  });

  test("annotates active members of open merge suggestions, excluding others and stale drafts", async () => {
    const database = await openRuntimeDatabase(fixture.runtimeRoot);
    let revisions: Map<string, string>;
    try {
      revisions = new Map(database.prepare("SELECT memory_id, current_revision_id FROM memory_catalog")
        .all().map((row) => [String(row.memory_id), String(row.current_revision_id)]));
    } finally {
      database.close();
    }
    const member = (index: number) => ({
      memoryId: fixture.memoryIds[index] ?? "",
      memoryRef: index + 1,
      revisionId: revisions.get(fixture.memoryIds[index] ?? "") ?? ""
    });
    const path = mergeSuggestionsPath(fixture.runtimeRoot);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${JSON.stringify({
      version: 1,
      suggestions: [
        {
          id: "merge-open-1",
          scope: { kind: "project", projectId: fixtureProjects.alpha.id },
          members: [member(1), member(2)],
          others: [member(7)],
          title: "alpha 工程约束",
          statement: "alpha 合并核心陈述",
          detail: "- 细节",
          reason: "同一话题",
          suggestedAt: "2026-12-06T00:00:00.000Z"
        },
        {
          id: "merge-stale-2",
          scope: { kind: "global" },
          members: [{ ...member(0), revisionId: "msrev_stale" }, member(4)],
          others: [],
          title: "过期的合并建议",
          statement: "旧陈述",
          detail: "",
          reason: "旧",
          suggestedAt: "2026-12-05T00:00:00.000Z"
        }
      ],
      judgments: {},
      dismissed: {},
      accepted: {},
      accepting: {}
    }, null, 2)}\n`, "utf8");

    // Invalidate server cache via a no-op write preview or restart? Just fetch via a fresh server instance.
    const fresh = await startFixtureDashboard(fixture);
    try {
      const result = (await callDashboard(fresh, "/api/map/relations")).body.result as RelationsResult;
      expect(result.mergeMembership["M:2"]).toMatchObject({ id: "merge-open-1", title: "alpha 工程约束" });
      expect(result.mergeMembership["M:3"]).toMatchObject({ id: "merge-open-1", title: "alpha 工程约束" });
      expect(result.mergeMembership["M:8"]).toBeUndefined();
      expect(result.mergeMembership["M:1"]).toBeUndefined();
      expect(result.mergeMembership["M:5"]).toBeUndefined();
    } finally {
      await fresh.close();
    }
  });

  test("counts hidden pairs by current bucket even when a cross-hall dismissal was saved under legacy kind=duplicate", async () => {
    // Add an exact copy of M:2 (alpha) into beta so there is a guaranteed cross-hall echo (score = 1.0).
    const copyId = "msmem_123e4567-e89b-42d3-a456-426614179901";
    const copyMemory = makeCanonicalMemory({
      memoryId: copyId,
      revisionId: "msrev_123e4567-e89b-42d3-a456-426614179901",
      body: fixtureMemories[1]?.body ?? "",
      authority: "agent_derived",
      primaryCategory: "workflow_environment_toolchain",
      lifecycle: "active",
      applicability: { summary: fixtureMemories[1]?.summary ?? "", conditions: [] },
      scope: { kind: "project", projectId: fixtureProjects.beta.id }
    });
    await writeCanonicalMemory({
      runtimeRoot: fixture.runtimeRoot,
      vaultRoot: fixture.vaultRoot,
      actor: "agent",
      memory: {
        ...copyMemory,
        createdAt: "2026-12-07T07:00:00.000Z",
        revisedAt: "2026-12-07T07:00:00.000Z"
      }
    });
    await buildRetrievalIndex({
      runtimeRoot: fixture.runtimeRoot,
      vaultRoot: fixture.vaultRoot,
      adapter: fixtureEmbeddingAdapter,
      builtAt: "2026-12-07T07:30:00.000Z"
    });

    const fresh = await startFixtureDashboard(fixture);
    try {
      const before = (await callDashboard(fresh, "/api/map/relations")).body.result as RelationsResult;
      const echo = before.echoes.find((pair) => [pair.a, pair.b].includes("M:2") && [pair.a, pair.b].includes("M:9"));
      expect(echo).toBeDefined();
      expect(echo?.score).toBe(1);

      // Dismiss using legacy kind "duplicate": hidden count must still classify it under hidden.echoes.
      const body = { a: "M:2", b: "M:9", kind: "duplicate" };
      const preview = await callDashboard(fresh, "/api/map/relations/dismiss", { method: "POST", body: { ...body, apply: false } });
      expect(preview.status, JSON.stringify(preview.body.error)).toBe(200);
      expect(preview.body.result).toMatchObject({ dryRun: true, alreadyDismissed: false });

      const applied = await callDashboard(fresh, "/api/map/relations/dismiss", { method: "POST", body: { ...body, apply: true } });
      expect(applied.body.result).toMatchObject({ dryRun: false, dismissed: true });

      const after = (await callDashboard(fresh, "/api/map/relations")).body.result as RelationsResult;
      expect(after.dismissedPairs).toBe(1);
      expect(after.hidden).toEqual({ duplicates: 0, echoes: 1 });
      expect(after.echoes.some((pair) => [pair.a, pair.b].sort().join("-") === "M:2-M:9")).toBe(false);
      expect((await callDashboard(fresh, "/api/map/relations/dismiss", { method: "POST", body: { a: "M:2", b: "M:2", kind: "echo", apply: true } })).status).toBe(400);

      const restored = await callDashboard(fresh, "/api/map/relations/restore", { method: "POST", body: { apply: true } });
      expect(restored.body.result).toEqual({ dryRun: false, restored: 1 });
      const again = (await callDashboard(fresh, "/api/map/relations")).body.result as RelationsResult;
      expect(again.dismissedPairs).toBe(0);
      expect(again.hidden).toEqual({ duplicates: 0, echoes: 0 });
      expect(again.echoes.some((pair) => [pair.a, pair.b].sort().join("-") === "M:2-M:9")).toBe(true);
    } finally {
      await fresh.close();
    }
  });
});

describe("relations without an index", () => {
  test("still answers usage relations and says why semantic ones are missing", async () => {
    const fixture = await createDashboardFixture();
    const server = await startFixtureDashboard(fixture);
    try {
      const result = (await callDashboard(server, "/api/map/relations")).body.result as RelationsResult;
      expect(result).toMatchObject({
        semanticUnavailable: "no_active_index",
        indexRevisionId: null,
        duplicates: [],
        echoes: [],
        themes: [],
        neighbors: {},
        hidden: { duplicates: 0, echoes: 0 },
        mergeMembership: {}
      });
      expect(result.together).toEqual([]);
    } finally {
      await server.close();
      await fixture.cleanup();
    }
  });
});
