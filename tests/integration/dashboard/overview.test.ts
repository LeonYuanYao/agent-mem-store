import { afterAll, beforeAll, describe, expect, test } from "vitest";

import type { OverviewResult } from "../../../src/dashboard/api/overview.js";
import type { DashboardServer } from "../../../src/dashboard/server.js";
import {
  callDashboard,
  createDashboardFixture,
  fixtureMemories,
  fixtureNow,
  startFixtureDashboard,
  type DashboardFixture
} from "../../helpers/dashboard-fixture.js";

let fixture: DashboardFixture;
let server: DashboardServer;
let overview: OverviewResult;

const active = fixtureMemories
  .map((memory, index) => ({ ...memory, label: `M:${String(index + 1)}` }))
  .filter((memory) => memory.lifecycle !== "archived");

function localDay(iso: string): string {
  const date = new Date(iso);
  return `${String(date.getFullYear())}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

beforeAll(async () => {
  fixture = await createDashboardFixture();
  server = await startFixtureDashboard(fixture);
  const response = await callDashboard(server, "/api/overview");
  expect(response.status).toBe(200);
  overview = response.body.result as OverviewResult;
});

afterAll(async () => {
  await server.close();
  await fixture.cleanup();
});

describe("dashboard overview", () => {
  test("counts match the fixture definition", () => {
    expect(overview.counts).toEqual({
      active: active.length,
      archived: fixtureMemories.filter((memory) => memory.lifecycle === "archived").length,
      human: active.filter((memory) => memory.authority === "human_authored").length,
      agent: active.filter((memory) => memory.authority === "agent_derived").length,
      global: active.filter((memory) => memory.scope === "global").length,
      project: active.filter((memory) => memory.scope !== "global").length,
      private: active.filter((memory) => memory.sensitivity === "private").length,
      reviewDue: active.filter((memory) => memory.validity === "review_due").length,
      projects: new Set(active.filter((memory) => memory.scope !== "global").map((memory) => memory.scope)).size
    });
  });

  test("categories list the five knowledge categories, then legacy ones that active memories still carry", () => {
    expect(overview.categories.map((item) => item.category)).toEqual([
      "preference_constraint", "architecture_contract", "workflow_environment_toolchain", "failure_recovery_hazard",
      "durable_reference", "safety_data_integrity", "applicability_limitation"
    ]);
    for (const item of overview.categories) {
      expect(item.active).toBe(active.filter((memory) => memory.category === item.category).length);
    }
  });

  test("injection series totals count prompts, prompts with injection, session starts and injected items", () => {
    const { days, totals } = overview.injections;
    expect(days).toHaveLength(30);
    expect(days.at(-1)?.day).toBe(localDay(fixtureNow));
    // Receipts: four user prompts (three injected something), one session start, one explicit search (not counted).
    expect(totals).toEqual({ prompts: 4, withInjection: 3, rate: 0.75 });
    const sum = (key: "prompts" | "withInjection" | "sessionStarts" | "injectedItems"): number =>
      days.reduce((total, day) => total + day[key], 0);
    expect(sum("prompts")).toBe(4);
    expect(sum("withInjection")).toBe(3);
    expect(sum("sessionStarts")).toBe(1);
    // Selected items: 2 + 1 + 0 + 1 from prompts, 2 from the session start.
    expect(sum("injectedItems")).toBe(6);
    expect(days.every((day) => day.withInjection <= day.prompts)).toBe(true);
  });

  test("growth buckets 26 local weeks by Monday, by creation and archive time", () => {
    const { growth } = overview;
    expect(growth).toHaveLength(26);
    for (const week of growth) expect(new Date(`${week.week}T00:00:00`).getDay()).toBe(1);
    expect(growth.reduce((sum, week) => sum + week.human, 0)).toBe(fixtureMemories.filter((memory) => memory.authority === "human_authored").length);
    expect(growth.reduce((sum, week) => sum + week.agent, 0)).toBe(fixtureMemories.filter((memory) => memory.authority === "agent_derived").length);
    // The archived fixture memory carries archivedAt 2026-08-01, inside the window.
    expect(growth.reduce((sum, week) => sum + week.archived, 0)).toBe(1);
  });

  test("recent and most injected lists use active memory summaries", () => {
    expect(overview.recent.map((memory) => memory.label)).toEqual(
      [...active].sort((left, right) => left.createdDaysAgo - right.createdDaysAgo).map((memory) => memory.label)
    );
    expect(overview.recent.every((memory) => memory.lifecycle === "active")).toBe(true);
    // M:3 was injected by two prompts; the rest at most once; the explicit search does not count.
    expect(overview.topInjected[0]).toMatchObject({ label: "M:3", injections: { count: 2 } });
    expect(overview.topInjected.every((memory) => memory.injections.count > 0)).toBe(true);
    expect(overview.topInjected.map((memory) => memory.label)).not.toContain("M:7");
  });

  test("dreaming summarizes the newest scheduled night", () => {
    expect(overview.dreaming).toEqual({
      lastNight: { day: "2026-12-07", runs: 1, completed: 1, failed: 0, running: 0, sessions: 3, created: 1, updated: 1 },
      lastCompletedAt: "2026-12-07T04:00:00.000Z",
      totalRuns: 2
    });
  });
});
