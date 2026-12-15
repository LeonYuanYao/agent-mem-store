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

interface ListResult {
  total: number;
  page: number;
  pageSize: number;
  pageCount: number;
  items: MemorySummary[];
  facets: { category: Record<string, number>; authority: Record<string, number>; scope: Record<string, number>; lifecycle: Record<string, number> };
}

interface Detail extends Omit<MemorySummary, "injections"> {
  body: string | null;
  path: string;
  obsidianUrl: string | null;
  revisionId: string;
  categories: string[];
  semanticContract: { claims: string[]; conditions: string[]; exclusions: string[]; preservedNegations: string[] } | null;
  representations: { compact: { text: string; tokens: number }; standard: { text: string; tokens: number }; identity: unknown } | null;
  applicabilityConditions: string[];
  validityDetails: { state: string; validFrom: string | null; validUntil: string | null } | null;
  lifecycleDetails: { archivedAt?: string; reason?: string };
  provenance: { kind: string; raw: string; sessionId?: string; runId?: string }[];
  relationships: unknown[];
  predecessor: { id: string; label: string; catalogued: boolean } | null;
  successor: { id: string; label: string; catalogued: boolean } | null;
  revisions: { revisionId: string; createdAt: string; predecessorRevisionId: string | null; current: boolean }[];
  injections: {
    count: number;
    lastAt: string | null;
    selected: number;
    omitted: number;
    byCaller: Record<string, { selected: number; omitted: number }>;
    daily: { day: string; selected: number; byCaller: Record<string, number> }[];
    recent: { receiptId: string; createdAt: string; callerKind: string; query: string; band: string; outcome: string; score: number; rank: number; omissionReason: string | null }[];
  };
  dreaming: { createdRunId: string; updatedRunId: string; observationCount: number } | null;
  neighbors: { items: (MemorySummary & { score: number; similarity: number })[]; reason: string | null };
}

async function list(server: DashboardServer, query = ""): Promise<ListResult> {
  const response = await callDashboard(server, `/api/memories${query}`);
  expect(response.status, query).toBe(200);
  return response.body.result as ListResult;
}

async function detail(server: DashboardServer, reference: string): Promise<Detail> {
  const response = await callDashboard(server, `/api/memories/${encodeURIComponent(reference)}`);
  expect(response.status, reference).toBe(200);
  return response.body.result as Detail;
}

const activeCount = fixtureMemories.filter((memory) => memory.lifecycle !== "archived").length;

describe("dashboard memories (read)", () => {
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

  test("lists active memories by default, newest revision first, with facets", async () => {
    const result = await list(server);
    expect(result.total).toBe(activeCount);
    expect(result.page).toBe(1);
    expect(result.pageSize).toBe(30);
    expect(result.items.every((item) => item.lifecycle === "active")).toBe(true);
    const revised = result.items.map((item) => item.revisedAt);
    expect(revised).toEqual([...revised].sort().reverse());
    expect(result.facets.lifecycle).toEqual({ active: activeCount, archived: 1 });
    expect(result.facets.authority).toEqual({ human_authored: 3, agent_derived: 4 });
    expect(result.facets.scope).toEqual({ global: 2, project: 5 });
    expect(result.facets.category.preference_constraint).toBe(1);
    const first = result.items[0];
    expect(first?.label).toMatch(/^M:\d+$/u);
    expect(typeof first?.title).toBe("string");
  });

  test("filters by text, scope, project, authority, lifecycle, category, validity, sensitivity and startup", async () => {
    const alpha = await list(server, "?q=ALPHA");
    expect(alpha.items.map((item) => item.label).sort()).toEqual(["M:2", "M:3", "M:8"]);
    expect((await list(server, "?q=alpha&lifecycle=all")).total).toBe(4);
    expect((await list(server, "?q=M:5")).items.map((item) => item.label)).toEqual(["M:5"]);
    expect((await list(server, "?q=默认使用中文")).items.map((item) => item.label)).toEqual(["M:1"]);

    const global = await list(server, "?scope=global");
    expect(global.items.map((item) => item.label).sort()).toEqual(["M:1", "M:5"]);
    expect(global.items.every((item) => item.scope.projectName === "全局")).toBe(true);
    const projectScoped = await list(server, "?scope=project");
    expect(projectScoped.total).toBe(5);
    const alphaProject = await list(server, `?scope=project&project=${fixtureProjects.alpha.id}`);
    expect(alphaProject.items.map((item) => item.label).sort()).toEqual(["M:2", "M:3", "M:8"]);
    expect(alphaProject.items[0]?.scope.projectName).toBe("alpha-app");

    expect((await list(server, "?authority=human_authored")).items.map((item) => item.label).sort()).toEqual(["M:1", "M:5", "M:7"]);
    const archived = await list(server, "?lifecycle=archived");
    expect(archived.items.map((item) => item.label)).toEqual(["M:6"]);
    expect(archived.items[0]?.archiveReason).toBe("superseded");
    expect(typeof archived.items[0]?.archivedAt).toBe("string");
    expect((await list(server, "?lifecycle=all")).total).toBe(fixtureMemories.length);
    expect((await list(server, "?category=durable_reference&lifecycle=all")).items.map((item) => item.label).sort()).toEqual(["M:6", "M:7"]);
    expect((await list(server, "?validity=review_due")).items.map((item) => item.label)).toEqual(["M:8"]);
    expect((await list(server, "?sensitivity=private")).items.map((item) => item.label)).toEqual(["M:7"]);
    expect((await list(server, "?startup=auto")).total).toBe(activeCount);
    expect((await list(server, "?startup=always")).total).toBe(0);
  });

  test("facets count over every filter except their own dimension", async () => {
    const result = await list(server, "?category=architecture_contract");
    expect(result.items.map((item) => item.label)).toEqual(["M:3"]);
    expect(Object.keys(result.facets.category).length).toBeGreaterThan(3);
    expect(result.facets.authority).toEqual({ agent_derived: 1 });
    const scoped = await list(server, "?scope=global");
    expect(scoped.facets.scope).toEqual({ global: 2, project: 5 });
    expect(scoped.facets.authority).toEqual({ human_authored: 2 });
  });

  test("sorts by created, injections and reference in either order", async () => {
    expect((await list(server, "?sort=created&order=asc")).items[0]?.label).toBe("M:1");
    expect((await list(server, "?sort=created")).items[0]?.label).toBe("M:7");
    const byInjections = await list(server, "?sort=injections");
    expect(byInjections.items[0]?.label).toBe("M:3");
    expect(byInjections.items[0]?.injections.count).toBe(2);
    const counts = byInjections.items.map((item) => item.injections.count);
    expect(counts).toEqual([...counts].sort((left, right) => right - left));
    expect((await list(server, "?sort=ref&order=asc")).items.map((item) => item.ref)).toEqual([1, 2, 3, 4, 5, 7, 8]);
    expect((await list(server, "?sort=ref")).items[0]?.label).toBe("M:8");
  });

  test("pages through results", async () => {
    const third = await list(server, "?sort=ref&order=asc&pageSize=3&page=3");
    expect(third).toMatchObject({ total: activeCount, page: 3, pageSize: 3, pageCount: 3 });
    expect(third.items.map((item) => item.label)).toEqual(["M:8"]);
    expect((await list(server, "?pageSize=3&page=9")).items).toEqual([]);
  });

  test("rejects invalid filters with 400", async () => {
    for (const query of ["?scope=everywhere", "?lifecycle=gone", "?sort=random", "?category=nope", "?pageSize=500", "?page=0", "?order=sideways"]) {
      const response = await callDashboard(server, `/api/memories${query}`);
      expect(response.status, query).toBe(400);
      expect(response.body.ok).toBe(false);
    }
  });

  test("returns the detail of one memory", async () => {
    const memory = await detail(server, "M:3");
    expect(memory).toMatchObject({
      id: fixture.memoryIds[2],
      label: "M:3",
      title: "worker 写库需要 lease",
      body: fixtureMemories[2]?.body,
      authority: "agent_derived",
      origin: "model_extraction",
      category: "architecture_contract",
      categories: ["architecture_contract"],
      scope: { kind: "project", projectId: fixtureProjects.alpha.id, projectName: "alpha-app" },
      validityDetails: { state: "valid", validFrom: null, validUntil: null },
      predecessor: null,
      successor: null
    });
    expect(memory.semanticContract?.claims).toEqual([fixtureMemories[2]?.body]);
    expect(memory.representations?.compact.text).toBe(fixtureMemories[2]?.body);
    expect(memory.representations?.compact.tokens).toBeGreaterThan(0);
    expect(memory.representations?.standard.tokens).toBeGreaterThan(0);
    expect(memory.provenance).toEqual([{ kind: "session", raw: "session:fixture-session-2", sessionId: "fixture-session-2" }]);
    expect(memory.revisions).toHaveLength(1);
    expect(memory.revisions[0]).toMatchObject({ revisionId: memory.revisionId, current: true });
    expect(memory.obsidianUrl).toBe(
      `obsidian://open?vault=vault&file=${encodeURIComponent(`Memories/Projects/${fixtureProjects.alpha.id}/${fixture.memoryIds[2] ?? ""}`)}`
    );
    expect(memory.path.endsWith(`${fixture.memoryIds[2] ?? ""}.md`)).toBe(true);
    expect(memory.dreaming).toMatchObject({ createdRunId: "msdream_fixture-completed", updatedRunId: "msdream_fixture-completed", observationCount: 2 });
    expect(memory.neighbors).toEqual({ items: [], reason: "no_index" });

    expect(memory.injections).toMatchObject({ count: 2, selected: 2, omitted: 0, byCaller: { user_prompt: { selected: 2, omitted: 0 } } });
    expect(memory.injections.daily).toHaveLength(30);
    expect(memory.injections.daily.reduce((sum, day) => sum + day.selected, 0)).toBe(2);
    expect(memory.injections.recent.map((item) => item.receiptId)).toEqual([fixture.receiptIds[0], fixture.receiptIds[4]]);
    expect(memory.injections.recent[0]).toMatchObject({
      callerKind: "user_prompt", query: "how do I commit alpha changes", band: "high", outcome: "selected", rank: 1, omissionReason: null
    });
  });

  test("counts omitted receipt items and explicit recalls separately", async () => {
    const omittedToo = await detail(server, "M:4");
    expect(omittedToo.injections).toMatchObject({ selected: 1, omitted: 1 });
    expect(omittedToo.injections.recent.find((item) => item.outcome === "omitted")).toMatchObject({ omissionReason: "weak_relevance", band: "weak" });
    const explicit = await detail(server, "M:5");
    expect(explicit.injections).toMatchObject({ count: 1, selected: 2, byCaller: { session_start: { selected: 1 }, explicit: { selected: 1 } } });
  });

  test("resolves a memory by M:n, a bare number or its canonical ID", async () => {
    const id = fixture.memoryIds[0] ?? "";
    expect((await detail(server, "1")).id).toBe(id);
    expect((await detail(server, id)).label).toBe("M:1");
  });

  test("answers 404 for unknown memories and revisions", async () => {
    for (const path of ["/api/memories/M:999", "/api/memories/not-a-memory", "/api/memories/M:999/revisions/msrev_x"]) {
      const response = await callDashboard(server, path);
      expect(response.status, path).toBe(404);
      expect(response.body.error?.code).toBe("memory_not_found");
    }
    const unknownRevision = await callDashboard(server, "/api/memories/M:3/revisions/msrev_123e4567-e89b-42d3-a456-426614179999");
    expect(unknownRevision.status).toBe(404);
    expect(unknownRevision.body.error?.code).toBe("revision_not_found");
    const foreign = await detail(server, "M:2");
    const crossed = await callDashboard(server, `/api/memories/M:3/revisions/${foreign.revisionId}`);
    expect(crossed.status).toBe(404);
  });
});

describe("dashboard memories (writes)", () => {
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

  test("archive then restore: preview changes nothing, apply archives, restore reactivates", async () => {
    const preview = await callDashboard(server, "/api/memories/M:3/lifecycle", { body: { action: "archive", apply: false } });
    expect(preview.status).toBe(200);
    expect(preview.body.result).toMatchObject({ dryRun: true, state: "preview", from: "active", to: "archived", label: "M:3" });
    expect(typeof (preview.body.result as { purgeAfter?: string }).purgeAfter).toBe("string");
    expect((await detail(server, "M:3")).lifecycle).toBe("active");

    const applied = await callDashboard(server, "/api/memories/M:3/lifecycle", { body: { action: "archive", reason: "dashboard test", apply: true } });
    expect(applied.body.result).toMatchObject({ dryRun: false, state: "archived", label: "M:3" });
    const archived = await detail(server, "M:3");
    expect(archived).toMatchObject({ lifecycle: "archived", archiveReason: "manual:dashboard test", archivedAt: "2026-12-07T08:00:00.000Z" });
    expect(archived.revisions).toHaveLength(2);
    expect(archived.revisions.filter((revision) => revision.current)).toHaveLength(1);
    expect((await list(server)).items.map((item) => item.label)).not.toContain("M:3");
    expect((await list(server, "?lifecycle=archived")).items.map((item) => item.label)).toContain("M:3");

    const restorePreview = await callDashboard(server, "/api/memories/M:3/lifecycle", { body: { action: "restore", apply: false } });
    expect(restorePreview.body.result).toMatchObject({ dryRun: true, from: "archived", to: "active" });
    expect((await detail(server, "M:3")).lifecycle).toBe("archived");
    const restored = await callDashboard(server, "/api/memories/M:3/lifecycle", { body: { action: "restore", apply: true } });
    expect(restored.body.result).toMatchObject({ state: "restored" });
    const active = await detail(server, "M:3");
    expect(active.lifecycle).toBe("active");
    expect(active.revisions).toHaveLength(3);
  });

  test("reads an older revision's body and metadata", async () => {
    const memory = await detail(server, "M:3");
    const oldest = memory.revisions.at(-1);
    expect(oldest?.current).toBe(false);
    const response = await callDashboard(server, `/api/memories/M:3/revisions/${oldest?.revisionId ?? ""}`);
    expect(response.status).toBe(200);
    expect(response.body.result).toMatchObject({
      revisionId: oldest?.revisionId,
      label: "M:3",
      current: false,
      body: fixtureMemories[2]?.body,
      lifecycle: "active",
      title: "worker 写库需要 lease",
      category: "architecture_contract"
    });
    const archivedRevision = memory.revisions[1];
    const archivedBody = await callDashboard(server, `/api/memories/M:3/revisions/${archivedRevision?.revisionId ?? ""}`);
    expect(archivedBody.body.result).toMatchObject({ lifecycle: "archived", lifecycleDetails: { reason: "manual:dashboard test" } });
  });

  test("validates lifecycle requests", async () => {
    expect((await callDashboard(server, "/api/memories/M:3/lifecycle", { body: { action: "delete", apply: true } })).status).toBe(400);
    expect((await callDashboard(server, "/api/memories/M:3/lifecycle", { body: { action: "archive" } })).status).toBe(400);
    expect((await callDashboard(server, "/api/memories/M:999/lifecycle", { body: { action: "archive", apply: false } })).status).toBe(404);
  });

  test("rescopes a project memory to Global through a successor", async () => {
    const preview = await callDashboard(server, "/api/memories/M:2/scope", { body: { scope: "global", apply: false } });
    expect(preview.status).toBe(200);
    expect(preview.body.result).toMatchObject({ dryRun: true, state: "preview", fromName: "alpha-app", toName: "全局", successorLabel: null });
    expect((await detail(server, "M:2")).lifecycle).toBe("active");

    const applied = await callDashboard(server, "/api/memories/M:2/scope", { body: { scope: "global", reason: "applies everywhere", apply: true } });
    const result = applied.body.result as { state: string; successorLabel: string };
    expect(result.state).toBe("rescoped");
    expect(result.successorLabel).toMatch(/^M:\d+$/u);

    const successor = await detail(server, result.successorLabel);
    expect(successor).toMatchObject({ lifecycle: "active", scope: { kind: "global" }, body: fixtureMemories[1]?.body, predecessor: { label: "M:2", catalogued: true } });
    expect(successor.provenance).toContainEqual(expect.objectContaining({ kind: "moved_from" }));
    const old = await detail(server, "M:2");
    expect(old).toMatchObject({ lifecycle: "archived", successor: { label: result.successorLabel }, archiveReason: "rescoped:applies everywhere" });
  });

  test("validates rescope requests", async () => {
    const noProject = await callDashboard(server, "/api/memories/M:1/scope", { body: { scope: "project", apply: false } });
    expect(noProject.status).toBe(400);
    expect(noProject.body.error?.code).toBe("project_required");
    const unknown = await callDashboard(server, "/api/memories/M:1/scope", {
      body: { scope: "project", projectId: "msproj_123e4567-e89b-42d3-a456-426614179999", apply: false }
    });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error?.code).toBe("unknown_project");
    const archived = await callDashboard(server, "/api/memories/M:6/scope", { body: { scope: "global", apply: false } });
    expect(archived.status).toBe(409);
    const toProject = await callDashboard(server, "/api/memories/M:1/scope", { body: { scope: "project", projectId: fixtureProjects.beta.id, apply: false } });
    expect(toProject.body.result).toMatchObject({ state: "preview", toName: "beta-service" });
  });

  test("remember: preview creates nothing, apply creates a readable Human-authored memory", async () => {
    const text = "Dashboard 测试：发布前先跑 smoke 测试。";
    const before = await list(server, "?lifecycle=all");
    const preview = await callDashboard(server, "/api/memories", {
      body: { text, scope: "project", projectId: fixtureProjects.beta.id, startup: "always", apply: false }
    });
    expect(preview.status).toBe(200);
    expect(preview.body.result).toMatchObject({
      dry_run: true, would_accept: true, authority: "human_authored", startup: "always",
      scope: { kind: "project", projectId: fixtureProjects.beta.id }, would_create: ["canonical_memory"], warnings: []
    });
    expect((await list(server, "?lifecycle=all")).total).toBe(before.total);

    const applied = await callDashboard(server, "/api/memories", {
      body: { text, scope: "project", projectId: fixtureProjects.beta.id, startup: "always", apply: true }
    });
    expect(applied.status).toBe(200);
    const result = applied.body.result as { state: string; label: string; memoryId: string };
    expect(result.state).toBe("created");
    expect(result.label).toMatch(/^M:\d+$/u);
    const created = await detail(server, result.label);
    expect(created).toMatchObject({
      id: result.memoryId, body: text, authority: "human_authored", origin: "direct_human_assertion", startup: "always",
      scope: { kind: "project", projectId: fixtureProjects.beta.id, projectName: "beta-service" }, lifecycle: "active"
    });

    const again = await callDashboard(server, "/api/memories", {
      body: { text, scope: "project", projectId: fixtureProjects.beta.id, startup: "always", apply: false }
    });
    expect(again.body.result).toMatchObject({ existing_memory_id: result.memoryId, existingLabel: result.label, would_create: [] });
  });

  test("remember to Global defaults startup to auto", async () => {
    const applied = await callDashboard(server, "/api/memories", { body: { text: "全局测试记忆：提交信息用英文。", scope: "global", apply: true } });
    const result = applied.body.result as { state: string; label: string };
    expect(result.state).toBe("created");
    expect(await detail(server, result.label)).toMatchObject({ scope: { kind: "global" }, startup: "auto", authority: "human_authored" });
  });

  test("remember preview flags secrets and would not accept them", async () => {
    const secret = "staging password: hunter2hunter2";
    const preview = await callDashboard(server, "/api/memories", { body: { text: secret, scope: "global", apply: false } });
    const previewResult = preview.body.result as { would_accept: boolean; warnings: { code: string }[] };
    expect(previewResult.would_accept).toBe(false);
    expect(previewResult.warnings[0]?.code).toBe("secret");
  });

  test("validates remember requests", async () => {
    const cases: readonly unknown[] = [
      { text: "", scope: "global", apply: false },
      { text: "   ", scope: "global", apply: false },
      { text: "x", scope: "global" },
      { text: "x", scope: "elsewhere", apply: false },
      { text: "x", scope: "global", startup: "sometimes", apply: false },
      { text: "x", scope: "project", apply: false },
      { text: "x", scope: "project", projectId: "msproj_123e4567-e89b-42d3-a456-426614179999", apply: false }
    ];
    for (const body of cases) {
      const response = await callDashboard(server, "/api/memories", { body });
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
  });
});

describe("dashboard memories (centered neighbors)", () => {
  let fixture: DashboardFixture;
  let server: DashboardServer;

  beforeAll(async () => {
    fixture = await createDashboardFixture({ withIndex: true });
    server = await startFixtureDashboard(fixture);
  });

  afterAll(async () => {
    await server.close();
    await fixture.cleanup();
  });

  test("returns centered scores matching palace neighbors and recomputes mean after archiving", async () => {
    const beforeDetail = await detail(server, "M:2");
    expect(beforeDetail.neighbors.reason).toBeNull();
    expect(beforeDetail.neighbors.items.length).toBeGreaterThan(0);
    expect(beforeDetail.neighbors.items.map((item) => item.score))
      .toEqual([...beforeDetail.neighbors.items.map((item) => item.score)].sort((left, right) => right - left));

    // Archive one unrelated active memory without rebuilding the retrieval index:
    // both /api/memories/:ref and /api/map/relations must update the corpus mean identically.
    const archived = await callDashboard(server, "/api/memories/M:8/lifecycle", { body: { action: "archive", apply: true } });
    expect(archived.status).toBe(200);
    const afterDetail = await detail(server, "M:2");
    const relations = (await callDashboard(server, "/api/map/relations")).body.result as {
      neighbors: Record<string, { label: string; score: number; similarity: number }[]>;
    };
    const palaceTop = relations.neighbors["M:2"] ?? [];
    expect(afterDetail.neighbors.items.some((item) => item.label === "M:8")).toBe(false);
    expect(afterDetail.neighbors.items.slice(0, palaceTop.length).map(({ label, score, similarity }) => ({ label, score, similarity })))
      .toEqual(palaceTop);
  });
});
