import { afterAll, beforeAll, describe, expect, test } from "vitest";

import type { MemorySummary } from "../../../src/dashboard/api/shared.js";
import type { DashboardServer } from "../../../src/dashboard/server.js";
import { openRuntimeDatabaseReadOnly } from "../../../src/runtime/database.js";
import {
  callDashboard,
  createDashboardFixture,
  fixtureProjects,
  startFixtureDashboard,
  type DashboardFixture
} from "../../helpers/dashboard-fixture.js";

interface SearchItem extends MemorySummary {
  recall: { rank: number; revisionId: string; description: string; relevanceReasons: string[]; warnings: string[] };
}

interface SearchResult {
  query: string;
  scope: string;
  projectId: string | null;
  items: SearchItem[];
  total: number;
  hasMore: boolean;
  receiptId: string;
  semanticStage: "complete" | "lexical_only";
  judgmentStage: string;
  embeddingAvailable: boolean;
  elapsedMs: number;
}

async function search(server: DashboardServer, query: string): Promise<SearchResult> {
  const response = await callDashboard(server, `/api/search${query}`);
  expect(response.status, query).toBe(200);
  return response.body.result as SearchResult;
}

describe("dashboard search over an indexed fixture", () => {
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

  test("searches all projects by default and maps hits to memory summaries", async () => {
    const result = await search(server, `?q=${encodeURIComponent("worker lease")}`);
    expect(result).toMatchObject({ query: "worker lease", scope: "all_projects", projectId: null, semanticStage: "complete", judgmentStage: "not_configured", embeddingAvailable: true });
    const hit = result.items.find((item) => item.label === "M:3");
    expect(hit).toMatchObject({
      id: fixture.memoryIds[2],
      title: "worker 写库需要 lease",
      scope: { kind: "project", projectName: "alpha-app" }
    });
    expect(hit?.recall.relevanceReasons).toContain("lexical_match");
    expect(result.items.map((item) => item.recall.rank)).toEqual(result.items.map((_, index) => index + 1));
    expect(result.items.every((item) => item.lifecycle === "active" && item.sensitivity === "normal")).toBe(true);
    expect(result.total).toBe(result.items.length);
  });

  test("records an explicit receipt for the dashboard caller", async () => {
    const result = await search(server, "?q=pnpm");
    const database = await openRuntimeDatabaseReadOnly(fixture.runtimeRoot);
    try {
      const row = database.prepare("SELECT caller_kind, caller_identity FROM retrieval_receipts WHERE receipt_id = ?").get(result.receiptId);
      expect(row).toMatchObject({ caller_kind: "explicit", caller_identity: "dashboard" });
    } finally {
      database.close();
    }
  });

  test("narrows to Global or to one Project", async () => {
    const global = await search(server, `?q=${encodeURIComponent("私钥 private keys")}&scope=global`);
    expect(global.items.map((item) => item.label)).toContain("M:5");
    expect(global.items.every((item) => item.scope.kind === "global")).toBe(true);

    const beta = await search(server, `?q=${encodeURIComponent("symlink cache directory")}&scope=project&project=${fixtureProjects.beta.id}`);
    expect(beta).toMatchObject({ scope: "project", projectId: fixtureProjects.beta.id });
    expect(beta.items.map((item) => item.label)).toContain("M:4");
    expect(beta.items.every((item) => item.scope.projectId === fixtureProjects.beta.id)).toBe(true);
  });

  test("limits the number of results", async () => {
    const result = await search(server, "?q=alpha&limit=1");
    expect(result.items.length).toBeLessThanOrEqual(1);
  });

  test("rejects invalid searches with 400", async () => {
    for (const query of ["", "?q=", "?q=%20%20", "?q=x&scope=everywhere", "?q=x&scope=project", "?q=x&limit=0", "?q=x&limit=99",
      "?q=x&scope=project&project=msproj_123e4567-e89b-42d3-a456-426614179999"]) {
      const response = await callDashboard(server, `/api/search${query}`);
      expect(response.status, query).toBe(400);
      expect(response.body.ok).toBe(false);
    }
  });

  test("memory detail lists similar memories from the active index", async () => {
    const response = await callDashboard(server, "/api/memories/M:3");
    const detail = response.body.result as { neighbors: { items: (MemorySummary & { score: number; similarity: number })[]; reason: string | null } };
    expect(detail.neighbors.reason).toBeNull();
    expect(detail.neighbors.items.length).toBeGreaterThan(0);
    expect(detail.neighbors.items.length).toBeLessThanOrEqual(8);
    expect(detail.neighbors.items.map((item) => item.label)).not.toContain("M:3");
    expect(detail.neighbors.items.every((item) => item.lifecycle === "active")).toBe(true);
    const scores = detail.neighbors.items.map((item) => item.score);
    expect(scores).toEqual([...scores].sort((left, right) => right - left));
    expect(detail.neighbors.items.every((item) => typeof item.similarity === "number")).toBe(true);

    const archived = await callDashboard(server, "/api/memories/M:6");
    expect((archived.body.result as { neighbors: { reason: string } }).neighbors).toEqual({ items: [], reason: "not_active" });
  });
});

describe("dashboard search without a retrieval index", () => {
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

  test("explains that the index is missing", async () => {
    const response = await callDashboard(server, "/api/search?q=alpha");
    expect(response.status).toBe(409);
    expect(response.body.error?.code).toBe("no_retrieval_index");
  });
});
