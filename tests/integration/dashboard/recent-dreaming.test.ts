import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { defaultRecentHours } from "../../../src/dashboard/api/dreams.js";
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

interface RecentResult {
  readonly hours: number;
  readonly defaultHours: number;
  readonly since: string;
  readonly until: string;
  readonly counts: { readonly written: number; readonly revised: number; readonly reviewDue: number; readonly observed: number };
  readonly memories: Record<"written" | "revised" | "reviewDue", readonly { readonly label: string; readonly lifecycle: string }[]>;
  readonly missing: readonly string[];
  readonly runs: readonly { readonly runId: string; readonly projectName: string; readonly stage: string; readonly error: string | null }[];
}

let fixture: DashboardFixture;
let server: DashboardServer;
/** The fixture's alpha run, completed 4 hours before the fixture clock. */
const recentRun = "msdream_fixture-completed";
/** The fixture's beta run, failed 28 hours before the fixture clock. */
const failedRun = "msdream_fixture-failed";
const weekendRun = "msdream_recent-weekend";
const oldRun = "msdream_recent-old";
const stuckRun = "msdream_recent-stuck";
const purgedMemory = "msmem_123e4567-e89b-42d3-a456-426614179999";

function hoursBefore(hours: number): string {
  return new Date(Date.parse(fixtureNow) - hours * 3_600_000).toISOString();
}

async function recent(query = ""): Promise<RecentResult> {
  const response = await callDashboard(server, `/api/dreams/recent${query}`);
  expect(response.status, JSON.stringify(response.body.error)).toBe(200);
  return response.body.result as RecentResult;
}

const labels = (memories: readonly { readonly label: string }[]): string[] => memories.map((memory) => memory.label);

beforeAll(async () => {
  fixture = await createDashboardFixture();
  const memory = (index: number): string => fixture.memoryIds[index] ?? "";
  const database = await openRuntimeDatabase(fixture.runtimeRoot);
  try {
    const insertRun = database.prepare(
      `INSERT INTO dream_runs(run_id, project_id, scheduled_for, mode, stage, window_end, attempt_count, stats_json,
         created_at, updated_at, completed_at)
       VALUES (?, ?, ?, 'apply', ?, ?, 1, '{}', ?, ?, ?)`
    );
    insertRun.run(weekendRun, fixtureProjects.beta.id, "2026-12-05", "completed", hoursBefore(51), hoursBefore(51), hoursBefore(50), hoursBefore(50));
    insertRun.run(oldRun, fixtureProjects.alpha.id, "2026-11-27", "completed", hoursBefore(241), hoursBefore(241), hoursBefore(240), hoursBefore(240));
    insertRun.run(stuckRun, fixtureProjects.alpha.id, "2026-11-17", "extract", hoursBefore(480), hoursBefore(480), hoursBefore(479), null);
    const insertItem = database.prepare(
      `INSERT INTO dream_items(item_id, run_id, statement, claim_type, scope, member_ids_json, session_ids_json, explicit_user,
         first_seen_at, check_hints_json, source_paths_json, tier, apply_state, apply_memory_id)
       VALUES (?, ?, 'a statement', 'fact', 'project', '[]', '[]', 0, ?, '[]', '[]', 'inject', ?, ?)`
    );
    // The recent run: one of each state, and an item with nothing applied.
    insertItem.run("recent-written", recentRun, hoursBefore(5), "written", memory(2));
    insertItem.run("recent-revised", recentRun, hoursBefore(5), "revised", memory(1));
    insertItem.run("recent-observed", recentRun, hoursBefore(5), "observed", memory(3));
    insertItem.run("recent-skipped", recentRun, hoursBefore(5), "skipped", null);
    // The weekend run: writes what the recent run only observed, revises what the recent run wrote,
    // flags another Memory and wrote one that has since been purged.
    insertItem.run("weekend-written", weekendRun, hoursBefore(51), "written", memory(3));
    insertItem.run("weekend-revised", weekendRun, hoursBefore(51), "revised", memory(2));
    insertItem.run("weekend-review", weekendRun, hoursBefore(51), "review_due", memory(7));
    insertItem.run("weekend-purged", weekendRun, hoursBefore(51), "written", purgedMemory);
    // Outside every window the endpoint accepts.
    insertItem.run("old-written", oldRun, hoursBefore(241), "written", memory(0));
  } finally {
    database.close();
  }
  server = await startFixtureDashboard(fixture);
});

afterAll(async () => {
  await server.close();
  await fixture.cleanup();
});

describe("dashboard recent dreaming", () => {
  test("lists what the runs completed in the window changed, each Memory once", async () => {
    const day = await recent("?hours=24");
    expect(day).toMatchObject({ hours: 24, since: hoursBefore(24), until: fixtureNow });
    expect(labels(day.memories.written)).toEqual(["M:3"]);
    expect(labels(day.memories.revised)).toEqual(["M:2"]);
    expect(labels(day.memories.reviewDue)).toEqual([]);
    expect(day.counts).toEqual({ written: 1, revised: 1, reviewDue: 0, observed: 1 });
    expect(day.missing).toEqual([]);

    const weekend = await recent("?hours=72");
    // Newest run first; written beats revised and observed for the same Memory.
    expect(labels(weekend.memories.written)).toEqual(["M:3", "M:4"]);
    expect(labels(weekend.memories.revised)).toEqual(["M:2"]);
    expect(labels(weekend.memories.reviewDue)).toEqual(["M:8"]);
    expect(weekend.counts).toEqual({ written: 2, revised: 1, reviewDue: 1, observed: 0 });
    expect(weekend.missing).toEqual([purgedMemory]);

    const week = await recent("?hours=168");
    expect(labels(week.memories.written)).not.toContain("M:1");
  });

  test("lists the window's runs and every unfinished run, newest first", async () => {
    const day = await recent("?hours=24");
    expect(day.runs.map((run) => run.runId)).toEqual([recentRun, stuckRun]);
    expect(day.runs[0]).toMatchObject({ projectName: fixtureProjects.alpha.name, stage: "completed" });
    expect(day.runs[1]).toMatchObject({ stage: "extract" });

    const weekend = await recent("?hours=72");
    expect(weekend.runs.map((run) => run.runId)).toEqual([recentRun, failedRun, weekendRun, stuckRun]);
    expect(weekend.runs[1]).toMatchObject({ projectName: fixtureProjects.beta.name, stage: "failed", error: "model_timeout" });
  });

  test("covers the weekend by default on a local Monday, a day otherwise", async () => {
    const expected = new Date(fixtureNow).getDay() === 1 ? 72 : 24;
    expect(defaultRecentHours(fixtureNow)).toBe(expected);
    const result = await recent();
    expect(result).toMatchObject({ hours: expected, defaultHours: expected, since: hoursBefore(expected) });

    const tuesday = new Date(2026, 11, 8, 9).toISOString();
    const monday = new Date(2026, 11, 7, 9).toISOString();
    expect(defaultRecentHours(tuesday)).toBe(24);
    expect(defaultRecentHours(monday)).toBe(72);
  });

  test("rejects a window outside 1 to 168 hours", async () => {
    for (const hours of ["0", "169", "1.5", "day"]) {
      const response = await callDashboard(server, `/api/dreams/recent?hours=${hours}`);
      expect(response.status).toBe(400);
      expect(response.body.error?.code).toBe("invalid_request");
    }
  });

  test("leaves run details at /api/dreams/:id", async () => {
    const response = await callDashboard(server, `/api/dreams/${recentRun}`);
    expect(response.status).toBe(200);
    expect(response.body.result).toMatchObject({ runId: recentRun });
  });
});
