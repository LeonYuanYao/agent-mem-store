import { afterAll, beforeAll, describe, expect, test } from "vitest";

import type { FloorplanRoom, SemanticResult } from "../../../src/dashboard/api/map.js";
import type { DashboardServer } from "../../../src/dashboard/server.js";
import {
  callDashboard,
  createDashboardFixture,
  fixtureMemories,
  fixtureProjects,
  startFixtureDashboard,
  type DashboardFixture
} from "../../helpers/dashboard-fixture.js";

const active = fixtureMemories
  .map((memory, index) => ({ ...memory, label: `M:${String(index + 1)}` }))
  .filter((memory) => memory.lifecycle !== "archived");

function inScope(scope: "global" | "alpha" | "beta"): typeof active {
  return active.filter((memory) => memory.scope === scope);
}

describe("palace map over an indexed fixture", () => {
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

  test("floor plan lists one hall per scope with active memories, Global first", async () => {
    const response = await callDashboard(server, "/api/map/floorplan");
    expect(response.status).toBe(200);
    const { rooms } = response.body.result as { rooms: FloorplanRoom[] };

    expect(rooms.map((room) => room.id)).toEqual(["global", fixtureProjects.alpha.id, fixtureProjects.beta.id]);
    expect(rooms[0]).toMatchObject({ kind: "global", name: "全局" });
    expect(rooms[1]).toMatchObject({ kind: "project", name: "alpha-app" });

    for (const [room, scope] of [[rooms[0], "global"], [rooms[1], "alpha"], [rooms[2], "beta"]] as const) {
      const expected = inScope(scope);
      expect(room?.total).toBe(expected.length);
      expect(room?.memories).toHaveLength(expected.length);
      expect(room?.human).toBe(expected.filter((memory) => memory.authority === "human_authored").length);
      expect(new Set(room?.memories.map((memory) => memory.label))).toEqual(new Set(expected.map((memory) => memory.label)));
      const categoryTotal = Object.values(room?.categories ?? {}).reduce((sum, count) => sum + count, 0);
      expect(categoryTotal).toBe(expected.length);
    }

    // The archived alpha memory (M:6) is not on the plan.
    const labels = rooms.flatMap((room) => room.memories.map((memory) => memory.label));
    expect(labels).not.toContain("M:6");
    expect(labels).toHaveLength(active.length);

    // Tiles are grouped by category in display order: the five knowledge categories first, so preference (M:1)
    // comes before the legacy safety category (M:5) in the central hall.
    expect(rooms[0]?.memories.map((memory) => memory.label)).toEqual(["M:1", "M:5"]);

    // Private text never leaves the server; normal text is the compact form, clipped.
    const privateMemory = rooms[2]?.memories.find((memory) => memory.label === "M:7");
    expect(privateMemory).toMatchObject({ sensitivity: "private", text: "", authority: "human_authored", category: "durable_reference" });
    const normal = rooms[1]?.memories.find((memory) => memory.label === "M:3");
    expect(normal?.text).toContain("lease");
    expect(normal?.injections).toBe(2);
    expect(rooms.every((room) => room.memories.every((memory) => memory.text.length <= 120))).toBe(true);
  });

  test("semantic map places every active indexed memory inside the unit square, deterministically", async () => {
    const first = await callDashboard(server, "/api/map/semantic");
    expect(first.status).toBe(200);
    const result = first.body.result as SemanticResult;

    expect(result.indexRevisionId).toMatch(/^msindex_/u);
    expect(result.method).toBe("tsne");
    expect(result.reason).toBeUndefined();
    expect(result.points).toHaveLength(active.length);
    expect(new Set(result.points.map((point) => point.label))).toEqual(new Set(active.map((memory) => memory.label)));
    for (const point of result.points) {
      expect(point.x).toBeGreaterThanOrEqual(0);
      expect(point.x).toBeLessThanOrEqual(1);
      expect(point.y).toBeGreaterThanOrEqual(0);
      expect(point.y).toBeLessThanOrEqual(1);
    }
    // Coordinates span the square on at least one axis (uniform scaling keeps the aspect ratio).
    const spanX = Math.max(...result.points.map((point) => point.x)) - Math.min(...result.points.map((point) => point.x));
    const spanY = Math.max(...result.points.map((point) => point.y)) - Math.min(...result.points.map((point) => point.y));
    expect(Math.max(spanX, spanY)).toBeCloseTo(1, 5);

    const lease = result.points.find((point) => point.label === "M:3");
    expect(lease).toMatchObject({
      scopeKind: "project", projectId: fixtureProjects.alpha.id, projectName: "alpha-app",
      category: "architecture_contract", authority: "agent_derived", title: "worker 写库需要 lease", injections: 2
    });
    expect(lease?.excerpt).toMatch(/^The alpha-app worker must never write/u);
    expect(result.points.find((point) => point.label === "M:7")).toMatchObject({ sensitivity: "private", excerpt: "", authority: "human_authored" });
    expect(result.projects[0]).toEqual({ id: "global", name: "全局", count: inScope("global").length });
    expect(result.projects).toContainEqual({ id: fixtureProjects.alpha.id, name: "alpha-app", count: inScope("alpha").length });

    // A second dashboard process computes the layout from scratch and gets the same coordinates.
    const other = await startFixtureDashboard(fixture);
    try {
      const second = (await callDashboard(other, "/api/map/semantic")).body.result as SemanticResult;
      const byLabel = new Map(second.points.map((point) => [point.label, point]));
      for (const point of result.points) {
        expect(byLabel.get(point.label)).toMatchObject({ x: point.x, y: point.y });
      }
    } finally {
      await other.close();
    }
  });
});

describe("palace map without a retrieval index", () => {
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

  test("semantic map is empty and says why", async () => {
    const response = await callDashboard(server, "/api/map/semantic");
    expect(response.status).toBe(200);
    expect(response.body.result).toEqual({ indexRevisionId: null, method: null, points: [], projects: [], reason: "no_active_index" });
  });

  test("floor plan does not need the index", async () => {
    const { rooms } = (await callDashboard(server, "/api/map/floorplan")).body.result as { rooms: FloorplanRoom[] };
    expect(rooms.reduce((sum, room) => sum + room.total, 0)).toBe(active.length);
  });
});
