import { afterAll, beforeAll, describe, expect, test } from "vitest";

import type { DashboardServer } from "../../../src/dashboard/server.js";
import { openRuntimeDatabase } from "../../../src/runtime/database.js";
import {
  callDashboard,
  createDashboardFixture,
  fixtureMemories,
  fixtureNow,
  fixtureProjects,
  startFixtureDashboard,
  type DashboardFixture
} from "../../helpers/dashboard-fixture.js";

interface ProjectRow {
  id: string;
  name: string;
  roots: { path: string; kind: string; lastUsedAt: string }[];
  counts: { active: number; archived: number; human: number; agent: number };
  categories: Record<string, number>;
  injections30d: { prompts: number; withInjection: number };
  lastDream: { runId: string; stage: string; scheduledFor: string } | null;
  recentWork: number;
}

const emptyProject = { id: "msproj_123e4567-e89b-42d3-a456-426614174099", name: "eval-workspace", root: "/tmp/eval-workspace" };

let fixture: DashboardFixture;
let server: DashboardServer;

beforeAll(async () => {
  fixture = await createDashboardFixture();
  // A registered Project with no Memories and no receipts, like the many evaluation workspaces.
  const database = await openRuntimeDatabase(fixture.runtimeRoot);
  try {
    database.prepare("INSERT INTO projects(project_id, display_name, created_at, last_used_at) VALUES (?, ?, ?, ?)")
      .run(emptyProject.id, emptyProject.name, fixtureNow, fixtureNow);
    database.prepare("INSERT INTO project_roots(canonical_root, project_id, root_kind, created_at, last_used_at) VALUES (?, ?, 'git', ?, ?)")
      .run(emptyProject.root, emptyProject.id, fixtureNow, fixtureNow);
    // An empty note is not counted or listed.
    database.prepare(
      `INSERT INTO recent_work_notes(session_id, project_id, agent, summary, through_event_at, tokens, created_at, updated_at)
       VALUES ('fixture-session-empty', ?, 'codex', '', ?, 0, ?, ?)`
    ).run(fixtureProjects.alpha.id, fixtureNow, fixtureNow, fixtureNow);
  } finally {
    database.close();
  }
  server = await startFixtureDashboard(fixture);
});

afterAll(async () => {
  await server.close();
  await fixture.cleanup();
});

function expected(scope: "alpha" | "beta") {
  const own = fixtureMemories.filter((memory) => memory.scope === scope);
  const active = own.filter((memory) => memory.lifecycle !== "archived");
  return {
    active: active.length,
    archived: own.length - active.length,
    human: active.filter((memory) => memory.authority === "human_authored").length,
    agent: active.filter((memory) => memory.authority === "agent_derived").length
  };
}

describe("projects API", () => {
  test("lists only Projects with Memories or recent receipts by default, every Project with all=1", async () => {
    const response = await callDashboard(server, "/api/projects");
    expect(response.status).toBe(200);
    const result = response.body.result as { total: number; projects: ProjectRow[] };
    expect(result.total).toBe(3);
    expect(result.projects.map((project) => project.name)).toEqual(["alpha-app", "beta-service"]);

    const alpha = result.projects[0];
    expect(alpha).toMatchObject({
      id: fixtureProjects.alpha.id,
      roots: [{ path: fixtureProjects.alpha.root, kind: "git" }],
      counts: expected("alpha"),
      // Fixture: four user prompts in the window, three with a selected Memory.
      injections30d: { prompts: 4, withInjection: 3 },
      lastDream: { runId: fixture.dreamRunIds[0], stage: "completed" },
      recentWork: 1
    });
    expect(alpha?.categories).toEqual({
      workflow_environment_toolchain: 1, architecture_contract: 1, applicability_limitation: 1
    });
    expect(result.projects[1]).toMatchObject({
      counts: expected("beta"),
      injections30d: { prompts: 0, withInjection: 0 },
      lastDream: { runId: fixture.dreamRunIds[1], stage: "failed" },
      recentWork: 0
    });

    const all = (await callDashboard(server, "/api/projects?all=1")).body.result as { projects: ProjectRow[] };
    expect(all.projects.map((project) => project.name)).toEqual(["alpha-app", "beta-service", "eval-workspace"]);
    expect(all.projects[2]).toMatchObject({
      counts: { active: 0, archived: 0, human: 0, agent: 0 }, categories: {}, lastDream: null, recentWork: 0
    });

    expect((await callDashboard(server, "/api/projects?all=yes")).status).toBe(400);
  });

  test("shows one Project with categories, notes, runs, a daily series and Memory lists", async () => {
    const response = await callDashboard(server, `/api/projects/${fixtureProjects.alpha.id}`);
    expect(response.status).toBe(200);
    const result = response.body.result as ProjectRow & {
      topCategories: { category: string; count: number }[];
      recentWork: { sessionId: string; agent: string; summary: string; throughEventAt: string; updatedAt: string }[];
      dreams: { runId: string; stage: string; scheduledFor: string; completedAt: string | null; error: string | null }[];
      injections: { day: string; prompts: number; withInjection: number }[];
      topMemories: { label: string; injections: { count: number }; lifecycle: string }[];
      newestMemories: { label: string; lifecycle: string; scope: { projectId: string | null } }[];
    };
    expect(result).toMatchObject({ id: fixtureProjects.alpha.id, name: "alpha-app", counts: expected("alpha") });
    expect(result.topCategories).toHaveLength(3);
    expect(result.topCategories.every((entry) => entry.count === 1)).toBe(true);

    // Only notes with a summary, newest first.
    expect(result.recentWork).toEqual([expect.objectContaining({
      sessionId: "fixture-session-recent", agent: "claude", summary: expect.stringContaining("lease") as unknown
    })]);
    expect(result.dreams).toEqual([expect.objectContaining({
      runId: fixture.dreamRunIds[0], stage: "completed", error: null, completedAt: expect.any(String) as unknown
    })]);

    expect(result.injections).toHaveLength(30);
    expect(result.injections.reduce((sum, day) => sum + day.prompts, 0)).toBe(4);
    expect(result.injections.reduce((sum, day) => sum + day.withInjection, 0)).toBe(3);
    expect(result.injections.at(-1)?.day).toMatch(/^\d{4}-\d{2}-\d{2}$/u);

    // Fixture: M:2 and M:3 (alpha) were selected by user prompts; the archived M:6 never appears.
    expect(result.topMemories.map((memory) => memory.label).sort()).toEqual(["M:2", "M:3"]);
    expect(result.topMemories.every((memory) => memory.injections.count > 0 && memory.lifecycle === "active")).toBe(true);
    expect(result.newestMemories.map((memory) => memory.label)).toEqual(["M:8", "M:3", "M:2"]);
    expect(result.newestMemories.every((memory) => memory.scope.projectId === fixtureProjects.alpha.id)).toBe(true);
  });

  test("returns 404 for an unknown Project", async () => {
    const response = await callDashboard(server, "/api/projects/msproj_unknown");
    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ ok: false, error: { code: "project_not_found" } });
  });
});
