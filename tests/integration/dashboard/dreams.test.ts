import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { localDay } from "../../../src/dashboard/api/shared.js";
import type { DashboardServer } from "../../../src/dashboard/server.js";
import { openRuntimeDatabase } from "../../../src/runtime/database.js";
import {
  callDashboard,
  createDashboardFixture,
  fixtureNow,
  fixtureProjects,
  startFixtureDashboard,
  type DashboardFixture
} from "../../helpers/dashboard-fixture.js";

interface RunResult {
  readonly runId: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly night: string;
  readonly mode: string;
  readonly requested: boolean;
  readonly stage: string;
  readonly attempts: number;
  readonly error: string | null;
  readonly stats: Record<string, number>;
  readonly durationMs: number | null;
  readonly hasReport: boolean;
  readonly created: number;
  readonly updated: number;
  readonly sessions: unknown;
}

interface ListResult {
  readonly runs: readonly RunResult[];
  readonly nights: readonly { readonly day: string; readonly completed: number; readonly failed: number; readonly running: number; readonly created: number; readonly updated: number }[];
  readonly summary: { readonly runs: number; readonly completed: number; readonly failed: number; readonly running: number; readonly created: number; readonly updated: number; readonly projects: number };
  readonly projects: readonly { readonly projectId: string; readonly runs: number }[];
}

interface DetailResult extends RunResult {
  readonly request: unknown;
  readonly report: string | null;
  readonly reportReason: string | null;
  readonly memories: { readonly created: readonly { readonly label: string }[]; readonly updated: readonly { readonly label: string }[]; readonly missing: readonly string[] };
  readonly sessions: { readonly total: number; readonly list: readonly { readonly sessionId: string; readonly chunks: number; readonly branches: readonly { readonly repo: string; readonly merged: boolean }[] }[] };
  readonly chunks: { readonly pending: number; readonly completed: number; readonly failed: number };
  readonly items: { readonly total: number; readonly byTier: readonly { readonly tier: string; readonly count: number }[]; readonly byApplyState: readonly { readonly state: string; readonly count: number }[] };
  readonly rollbackTargets: number;
  readonly rollbackCommand: string;
}

let fixture: DashboardFixture;
let server: DashboardServer;
const completedRun = "msdream_fixture-completed";
const failedRun = "msdream_fixture-failed";
/** Runs added by this test, scheduled long before the fixture clock so the 30-day list never shows them. */
const guardRuns = {
  outside: "msdream_guard-outside",
  symlink: "msdream_guard-symlink",
  missing: "msdream_guard-missing",
  requested: "msdream_guard-requested"
};

function hoursBefore(hours: number): string {
  return new Date(Date.parse(fixtureNow) - hours * 3_600_000).toISOString();
}

async function get<T>(path: string): Promise<T> {
  const response = await callDashboard(server, path);
  expect(response.status, JSON.stringify(response.body.error)).toBe(200);
  return response.body.result as T;
}

beforeAll(async () => {
  fixture = await createDashboardFixture();
  const outsidePath = join(fixture.root, "outside.md");
  await writeFile(outsidePath, "# not a vault file\n");
  const dreams = join(fixture.vaultRoot, "_MemStore", "Dreams");
  await mkdir(dreams, { recursive: true });
  const linkPath = join(dreams, "linked.md");
  await symlink(outsidePath, linkPath);
  const database = await openRuntimeDatabase(fixture.runtimeRoot);
  try {
    const insertRun = database.prepare(
      `INSERT INTO dream_runs(run_id, project_id, scheduled_for, mode, stage, window_end, attempt_count, stats_json,
         report_path, created_at, updated_at, completed_at, request_json)
       VALUES (?, ?, ?, 'shadow', 'completed', ?, 0, '{}', ?, ?, ?, ?, ?)`
    );
    const old = "2026-01-10T03:00:00.000Z";
    insertRun.run(guardRuns.outside, fixtureProjects.alpha.id, "2026-01-10", old, outsidePath, old, old, old, null);
    insertRun.run(guardRuns.symlink, fixtureProjects.alpha.id, "2026-01-11", old, linkPath, old, old, old, null);
    insertRun.run(guardRuns.missing, fixtureProjects.alpha.id, "2026-01-12", old, join(dreams, "gone.md"), old, old, old, null);
    insertRun.run(guardRuns.requested, fixtureProjects.beta.id, `requested:${old}:abcd1234`, old, null, old, old, old,
      JSON.stringify({ eventIds: ["msevent_1"], selector: "current-session", scope: "project", apply: true }));
    // Detail for the completed run: one Session, its chunks and three tiered items.
    database.prepare(
      `INSERT INTO dream_sessions(session_id, project_id, run_id, first_event_at, last_event_at, chunk_count, branch_json)
       VALUES ('fixture-session-1', ?, ?, ?, ?, 2, ?)`
    ).run(fixtureProjects.alpha.id, completedRun, hoursBefore(30), hoursBefore(26),
      JSON.stringify([{ repo: ".", branch: "main", mergedIntoBaseline: true }]));
    const insertChunk = database.prepare("INSERT INTO dream_chunks(run_id, session_id, chunk_index, state) VALUES (?, 'fixture-session-1', ?, ?)");
    insertChunk.run(completedRun, 0, "completed");
    insertChunk.run(completedRun, 1, "failed");
    const insertItem = database.prepare(
      `INSERT INTO dream_items(item_id, run_id, statement, claim_type, scope, member_ids_json, session_ids_json, explicit_user,
         first_seen_at, check_hints_json, source_paths_json, tier, apply_state, apply_memory_id)
       VALUES (?, ?, ?, 'fact', 'project', '[]', '["fixture-session-1"]', 0, ?, '[]', '[]', ?, ?, ?)`
    );
    insertItem.run("item-written", completedRun, "worker needs a lease", hoursBefore(5), "inject", "written", fixture.memoryIds[2] ?? "");
    insertItem.run("item-revised", completedRun, "run typecheck first", hoursBefore(5), "inject", "revised", fixture.memoryIds[1] ?? "");
    insertItem.run("item-pool", completedRun, "a one-off detail", hoursBefore(5), "pool", null, null);
  } finally {
    database.close();
  }
  server = await startFixtureDashboard(fixture);
});

afterAll(async () => {
  await server.close();
  await fixture.cleanup();
});

describe("dreams list", () => {
  test("lists runs in the window with nights and a summary", async () => {
    const list = await get<ListResult>("/api/dreams?days=30");
    expect(list.runs.map((run) => run.runId)).toEqual([completedRun, failedRun]);
    expect(list.runs[0]).toMatchObject({
      projectId: fixtureProjects.alpha.id,
      projectName: "alpha-app",
      night: localDay(hoursBefore(5)),
      mode: "apply",
      requested: false,
      stage: "completed",
      attempts: 1,
      error: null,
      stats: { sessions: 3, created: 1, updated: 1 },
      durationMs: 3_600_000,
      hasReport: true,
      created: 1,
      updated: 1,
      sessions: 3
    });
    expect(list.runs[1]).toMatchObject({ projectName: "beta-service", stage: "failed", error: "model_timeout", durationMs: null, hasReport: false, created: 0 });
    expect(list.summary).toMatchObject({ runs: 2, completed: 1, failed: 1, running: 0, created: 1, updated: 1, projects: 2 });
    expect(list.nights).toHaveLength(30);
    expect(list.nights.at(-1)?.day).toBe(localDay(fixtureNow));
    const completedNight = list.nights.find((night) => night.day === localDay(hoursBefore(5)));
    const failedNight = list.nights.find((night) => night.day === localDay(hoursBefore(29)));
    expect(completedNight).toMatchObject({ completed: 1, created: 1, updated: 1 });
    expect(failedNight).toMatchObject({ failed: 1 });
    expect(list.nights.reduce((sum, night) => sum + night.completed + night.failed + night.running, 0)).toBe(2);
    // The Project filter options cover every run, also those outside the window.
    expect(list.projects).toEqual([
      { projectId: fixtureProjects.alpha.id, projectName: "alpha-app", runs: 4 },
      { projectId: fixtureProjects.beta.id, projectName: "beta-service", runs: 2 }
    ]);
  });

  test("filters by project, stage and night", async () => {
    const ids = async (query: string): Promise<string[]> => (await get<ListResult>(`/api/dreams?${query}`)).runs.map((run) => run.runId);
    expect(await ids(`project=${fixtureProjects.beta.id}`)).toEqual([failedRun]);
    expect(await ids("stage=failed")).toEqual([failedRun]);
    expect(await ids("stage=completed")).toEqual([completedRun]);
    expect(await ids("stage=running")).toEqual([]);
    expect(await ids(`day=${localDay(hoursBefore(5))}`)).toEqual([completedRun]);
    const beta = await get<ListResult>(`/api/dreams?project=${fixtureProjects.beta.id}`);
    expect(beta.summary).toMatchObject({ runs: 1, failed: 1 });
    // A stage filter narrows the table only; the timeline keeps every run of the scope.
    const failed = await get<ListResult>("/api/dreams?stage=failed");
    expect(failed.summary.runs).toBe(2);
  });

  test("widens the window to older and requested runs", async () => {
    const list = await get<ListResult>("/api/dreams?days=365");
    expect(list.runs).toHaveLength(6);
    const requested = list.runs.find((run) => run.runId === guardRuns.requested);
    expect(requested).toMatchObject({ requested: true, night: localDay("2026-01-10T03:00:00.000Z"), mode: "shadow" });
  });

  test("rejects unknown filters", async () => {
    expect((await callDashboard(server, "/api/dreams?stage=dreaming")).status).toBe(400);
    expect((await callDashboard(server, "/api/dreams?days=0")).status).toBe(400);
    expect((await callDashboard(server, "/api/dreams?day=12-07")).status).toBe(400);
  });
});

describe("dream detail", () => {
  test("returns the report, written memories, sessions, items and the rollback command", async () => {
    const detail = await get<DetailResult>(`/api/dreams/${completedRun}`);
    expect(detail).toMatchObject({
      runId: completedRun,
      projectName: "alpha-app",
      stage: "completed",
      reportReason: null,
      request: null,
      chunks: { pending: 0, completed: 1, failed: 1 },
      candidates: 0,
      rollbackTargets: 1,
      rollbackCommand: `memstore dream rollback ${completedRun} --apply`
    });
    expect(detail.report).toContain("# alpha-app 的夜间整理");
    // Created from dream_memories and the written item (deduplicated); updated from the revised item.
    expect(detail.memories.created.map((memory) => memory.label)).toEqual(["M:3"]);
    expect(detail.memories.updated.map((memory) => memory.label)).toEqual(["M:2"]);
    expect(detail.memories.missing).toEqual([]);
    expect(detail.sessions).toEqual({
      total: 1,
      list: [{
        sessionId: "fixture-session-1", firstEventAt: hoursBefore(30), lastEventAt: hoursBefore(26), chunks: 2, segmentAfter: null,
        branches: [{ repo: ".", branch: "main", merged: true }]
      }]
    });
    expect(detail.items).toEqual({
      total: 3,
      byTier: [{ tier: "inject", count: 2 }, { tier: "pool", count: 1 }],
      byApplyState: [{ state: "revised", count: 1 }, { state: "written", count: 1 }]
    });
  });

  test("explains a run without a report and parses a request", async () => {
    const failed = await get<DetailResult>(`/api/dreams/${failedRun}`);
    expect(failed).toMatchObject({ stage: "failed", error: "model_timeout", report: null, reportReason: "no_report", rollbackTargets: 0 });
    expect(failed.memories).toEqual({ created: [], updated: [], missing: [] });
    const requested = await get<DetailResult>(`/api/dreams/${guardRuns.requested}`);
    expect(requested.request).toEqual({ eventIds: ["msevent_1"], selector: "current-session", scope: "project", apply: true });
  });

  test("reads reports only from inside the Vault", async () => {
    const outside = await get<DetailResult>(`/api/dreams/${guardRuns.outside}`);
    expect(outside).toMatchObject({ report: null, reportReason: "outside_vault" });
    const linked = await get<DetailResult>(`/api/dreams/${guardRuns.symlink}`);
    expect(linked).toMatchObject({ report: null, reportReason: "outside_vault" });
    const missing = await get<DetailResult>(`/api/dreams/${guardRuns.missing}`);
    expect(missing).toMatchObject({ report: null, reportReason: "missing" });
  });

  test("answers 404 for an unknown run", async () => {
    const response = await callDashboard(server, "/api/dreams/msdream_missing");
    expect(response.status).toBe(404);
    expect(response.body.error?.code).toBe("dream_run_not_found");
  });
});
