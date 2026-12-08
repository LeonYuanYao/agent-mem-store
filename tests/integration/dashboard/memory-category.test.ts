import { afterAll, beforeAll, describe, expect, test } from "vitest";

import type { MemorySummary } from "../../../src/dashboard/api/shared.js";
import type { DashboardServer } from "../../../src/dashboard/server.js";
import {
  callDashboard,
  createDashboardFixture,
  fixtureMemories,
  fixtureProjects,
  startFixtureDashboard,
  type DashboardFixture
} from "../../helpers/dashboard-fixture.js";

interface Detail extends Omit<MemorySummary, "injections"> {
  body: string | null;
  revisionId: string;
  categories: string[];
  revisions: { revisionId: string; current: boolean }[];
}

interface CategoryResult {
  dryRun: boolean;
  state: "preview" | "recategorized" | "unchanged";
  memoryId: string;
  memoryRef: string;
  from: string;
  to: string;
  safety: { from: boolean; to: boolean };
  revisionId?: string;
  label: string;
}

const knowledgeCategories = [
  "preference_constraint", "architecture_contract", "workflow_environment_toolchain", "failure_recovery_hazard", "durable_reference"
];

async function detail(server: DashboardServer, reference: string): Promise<Detail> {
  const response = await callDashboard(server, `/api/memories/${encodeURIComponent(reference)}`);
  expect(response.status, reference).toBe(200);
  return response.body.result as Detail;
}

async function recategorize(server: DashboardServer, reference: string, body: unknown): Promise<CategoryResult> {
  const response = await callDashboard(server, `/api/memories/${encodeURIComponent(reference)}/category`, { body });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body.result as CategoryResult;
}

async function metaCategories(server: DashboardServer): Promise<string[]> {
  const response = await callDashboard(server, "/api/meta");
  expect(response.status).toBe(200);
  return (response.body.result as { categories: string[] }).categories;
}

describe("dashboard memory category", () => {
  let fixture: DashboardFixture;
  let server: DashboardServer;

  beforeAll(async () => {
    fixture = await createDashboardFixture();
    server = await startFixtureDashboard(fixture);
  });

  afterAll(async () => {
    await server.close();
    await fixture.cleanup();
  });

  test("meta lists the five knowledge categories, then legacy ones some Memory still carries", async () => {
    expect(await metaCategories(server)).toEqual([...knowledgeCategories, "safety_data_integrity", "applicability_limitation"]);
  });

  test("recategorizes an Agent-derived Memory: preview writes nothing, apply writes a revision with only the category changed", async () => {
    const before = await detail(server, "M:3");
    expect(before).toMatchObject({ authority: "agent_derived", category: "architecture_contract", categories: ["architecture_contract"] });

    const preview = await recategorize(server, "M:3", { category: "failure_recovery_hazard", apply: false });
    expect(preview).toMatchObject({
      dryRun: true, state: "preview", memoryId: fixture.memoryIds[2], memoryRef: "M:3", label: "M:3",
      from: "architecture_contract", to: "failure_recovery_hazard", safety: { from: false, to: false }
    });
    expect(preview.revisionId).toBeUndefined();
    const unchanged = await detail(server, "M:3");
    expect(unchanged).toMatchObject({ category: "architecture_contract", revisionId: before.revisionId });
    expect(unchanged.revisions).toHaveLength(1);

    const applied = await recategorize(server, "M:3", { category: "failure_recovery_hazard", apply: true });
    expect(applied).toMatchObject({ dryRun: false, state: "recategorized", label: "M:3", from: "architecture_contract", to: "failure_recovery_hazard" });
    expect(applied.revisionId).toMatch(/^msrev_/u);

    const after = await detail(server, "M:3");
    expect(after).toMatchObject({
      id: before.id, label: "M:3", lifecycle: "active", authority: "agent_derived", origin: before.origin,
      scope: before.scope, body: fixtureMemories[2]?.body, title: before.title,
      category: "failure_recovery_hazard", categories: ["failure_recovery_hazard"], revisionId: applied.revisionId
    });
    // Filing is not new knowledge: the revision keeps the knowledge's revision time, one millisecond later.
    expect(Date.parse(after.revisedAt) - Date.parse(before.revisedAt)).toBe(1);
    expect(after.importance).not.toContain("safety");
    expect(after.revisions).toHaveLength(2);
    expect(after.revisions[0]).toMatchObject({ revisionId: applied.revisionId, current: true });

    const older = await callDashboard(server, `/api/memories/M:3/revisions/${before.revisionId}`);
    expect(older.body.result).toMatchObject({ current: false, category: "architecture_contract", body: fixtureMemories[2]?.body });

    const again = await recategorize(server, "M:3", { category: "failure_recovery_hazard", apply: true });
    expect(again).toMatchObject({ state: "unchanged", from: "failure_recovery_hazard", to: "failure_recovery_hazard" });
    expect((await detail(server, "M:3")).revisions).toHaveLength(2);
  });

  test("recategorizes a Human-authored legacy Memory with the safety mark; it stays Human-authored", async () => {
    const before = await detail(server, "M:5");
    expect(before).toMatchObject({ authority: "human_authored", category: "safety_data_integrity" });
    expect(before.importance).not.toContain("safety");

    const preview = await recategorize(server, "M:5", { category: "preference_constraint", safety: true, apply: false });
    expect(preview).toMatchObject({
      // The older safety category counts as the safety mark.
      state: "preview", from: "safety_data_integrity", to: "preference_constraint", safety: { from: true, to: true }, label: "M:5"
    });
    expect((await detail(server, "M:5")).category).toBe("safety_data_integrity");

    const applied = await recategorize(server, "M:5", { category: "preference_constraint", safety: true, apply: true });
    expect(applied).toMatchObject({ state: "recategorized", safety: { from: true, to: true } });
    const after = await detail(server, "M:5");
    expect(after).toMatchObject({
      id: before.id, authority: "human_authored", origin: before.origin, scope: { kind: "global" }, lifecycle: "active",
      body: fixtureMemories[4]?.body, category: "preference_constraint", categories: ["preference_constraint"],
      revisionId: applied.revisionId
    });
    expect(after.importance).toContain("safety");
    expect(after.revisions).toHaveLength(2);

    // No Memory carries safety_data_integrity any more, so it leaves the listed categories.
    expect(await metaCategories(server)).toEqual([...knowledgeCategories, "applicability_limitation"]);

    // Omitting `safety` keeps the mark; `false` clears it.
    expect(await recategorize(server, "M:5", { category: "preference_constraint", apply: false }))
      .toMatchObject({ state: "unchanged", safety: { from: true, to: true } });
    const cleared = await recategorize(server, "M:5", { category: "preference_constraint", safety: false, apply: true });
    expect(cleared).toMatchObject({ state: "recategorized", safety: { from: true, to: false } });
    const final = await detail(server, "M:5");
    expect(final.importance).not.toContain("safety");
    expect(final).toMatchObject({ authority: "human_authored", category: "preference_constraint", body: fixtureMemories[4]?.body });
  });

  test("refuses an archived Memory with 409 and leaves it alone", async () => {
    const before = await detail(server, "M:6");
    expect(before.lifecycle).toBe("archived");
    for (const apply of [false, true]) {
      const response = await callDashboard(server, "/api/memories/M:6/category", { body: { category: "preference_constraint", apply } });
      expect(response.status).toBe(409);
      expect(response.body.error?.code).toBe("memory_not_active");
    }
    expect(await detail(server, "M:6")).toMatchObject({ category: "durable_reference", revisionId: before.revisionId });
  });

  test("validates category requests", async () => {
    const cases: readonly unknown[] = [
      { category: "nope", apply: false },
      { category: "safety_data_integrity", apply: false },
      { category: "applicability_limitation", apply: false },
      { category: "preference_constraint" },
      { category: "preference_constraint", safety: "yes", apply: false },
      { apply: false }
    ];
    for (const body of cases) {
      const response = await callDashboard(server, "/api/memories/M:2/category", { body });
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    const missing = await callDashboard(server, "/api/memories/M:999/category", { body: { category: "preference_constraint", apply: false } });
    expect(missing.status).toBe(404);
  });

  test("remember stores the chosen category and echoes it in the preview", async () => {
    const text = "Dashboard 测试：发布脚本在 scripts/release.sh。";
    const body = { text, scope: "project", projectId: fixtureProjects.alpha.id, category: "workflow_environment_toolchain" };
    const preview = await callDashboard(server, "/api/memories", { body: { ...body, apply: false } });
    expect(preview.status).toBe(200);
    expect(preview.body.result).toMatchObject({ dry_run: true, would_accept: true, category: "workflow_environment_toolchain" });

    const applied = await callDashboard(server, "/api/memories", { body: { ...body, apply: true } });
    const result = applied.body.result as { state: string; label: string; category: string };
    expect(result).toMatchObject({ state: "created", category: "workflow_environment_toolchain" });
    expect(await detail(server, result.label)).toMatchObject({
      body: text, authority: "human_authored", category: "workflow_environment_toolchain", categories: ["workflow_environment_toolchain"]
    });

    const plain = await callDashboard(server, "/api/memories", { body: { text: "Dashboard 测试：没有选类别的记忆。", scope: "global", apply: true } });
    const plainResult = plain.body.result as { label: string };
    expect((await detail(server, plainResult.label)).category).toBe("durable_reference");

    for (const category of ["safety_data_integrity", "nope"]) {
      const rejected = await callDashboard(server, "/api/memories", { body: { text: "x", scope: "global", category, apply: false } });
      expect(rejected.status, category).toBe(400);
    }
  });
});
