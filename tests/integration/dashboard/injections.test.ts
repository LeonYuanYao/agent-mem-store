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

interface StatsResult {
  readonly window: { readonly days: number };
  readonly days: readonly { readonly day: string; readonly prompts: number; readonly withInjection: number; readonly sessionStarts: number; readonly explicit: number }[];
  readonly totals: {
    readonly prompts: number;
    readonly withInjection: number;
    readonly injectionRate: number | null;
    readonly sessionStarts: number;
    readonly sessionStartsWithInjection: number;
    readonly explicit: number;
    readonly selectedItems: number;
  };
  readonly jevStates: readonly { readonly state: string; readonly count: number }[];
  readonly emptyReasons: readonly { readonly reason: string; readonly count: number }[];
  readonly latency: {
    readonly count: number;
    readonly p50: number | null;
    readonly p90: number | null;
    readonly p99: number | null;
    readonly buckets: readonly { readonly from: number; readonly to: number | null; readonly count: number }[];
  };
  readonly bands: readonly { readonly band: string; readonly count: number }[];
  readonly topMemories: readonly { readonly memoryId: string; readonly memory: { readonly label: string } | null; readonly count: number }[];
  readonly projects: readonly { readonly projectId: string | null; readonly projectName: string; readonly prompts: number; readonly withInjection: number }[];
  readonly activeMemories: number;
  readonly neverInjected: number;
}

interface ListResult {
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly pageCount: number;
  readonly items: readonly {
    readonly receiptId: string;
    readonly createdAt: string;
    readonly callerKind: string;
    readonly query: string;
    readonly queryTruncated: boolean;
    readonly projectId: string | null;
    readonly projectName: string | null;
    readonly selected: number;
    readonly omitted: number;
    readonly latencyMs: number;
    readonly jevState: string | null;
    readonly emptyReason: string | null;
    readonly tokens: number;
  }[];
}

interface DetailResult {
  readonly receiptId: string;
  readonly callerKind: string;
  readonly query: string;
  readonly projectName: string | null;
  readonly jevState: string | null;
  readonly timing: { readonly jev?: { readonly state?: string }; readonly totalMs?: number };
  readonly selected: number;
  readonly omitted: number;
  readonly items: readonly {
    readonly memoryId: string;
    readonly memory: { readonly label: string } | null;
    readonly rank: number;
    readonly band: string;
    readonly score: number;
    readonly outcome: string;
    readonly omissionReason: string | null;
    readonly reasons: readonly string[];
    readonly representation: string;
    readonly tokens: number;
  }[];
}

let fixture: DashboardFixture;
let server: DashboardServer;
const longQuery = `${"很长的提问".repeat(50)}结尾`;

function receipt(index: number): string {
  return fixture.receiptIds[index] ?? "";
}

async function get<T>(path: string): Promise<T> {
  const response = await callDashboard(server, path);
  expect(response.status, JSON.stringify(response.body.error)).toBe(200);
  return response.body.result as T;
}

beforeAll(async () => {
  fixture = await createDashboardFixture();
  // Extra rows in this fixture's own Runtime: an omitted item whose Memory is no longer
  // catalogued, and an old explicit receipt with a long query outside the 7-day window.
  const database = await openRuntimeDatabase(fixture.runtimeRoot);
  try {
    database.prepare(
      `INSERT INTO retrieval_receipt_items(receipt_id, memory_id, revision_id, rank_ordinal, relevance_band, representation_kind,
         rendered_token_count, score, reasons_json, outcome, omission_reason)
       VALUES (?, 'msmem_purged', 'msrev_purged', 9, 'weak', 'compact', 0, 5, '["lexical_match"]', 'omitted', 'item_limit')`
    ).run(receipt(0));
    database.prepare(
      `INSERT INTO retrieval_receipts(receipt_id, caller_kind, caller_identity, query_identity, normalized_query, scope_binding,
         project_id, rendered_token_count, budget_tier, semantic_stage, latency_ms, created_at, timing_json)
       VALUES ('msreceipt_fixture-old', 'explicit', 'fixture', 'query-old', ?, 'project', ?, 0, 'standard', 'complete', 50, ?, '{}')`
    ).run(longQuery, fixtureProjects.beta.id, new Date(Date.parse(fixtureNow) - 20 * 86_400_000).toISOString());
  } finally {
    database.close();
  }
  server = await startFixtureDashboard(fixture);
});

afterAll(async () => {
  await server.close();
  await fixture.cleanup();
});

describe("injection stats", () => {
  test("counts prompts, injection rate, session starts and explicit recalls in the window", async () => {
    const stats = await get<StatsResult>("/api/injections/stats?days=7");
    expect(stats.window.days).toBe(7);
    expect(stats.totals).toMatchObject({
      prompts: 4,
      withInjection: 3,
      injectionRate: 0.75,
      sessionStarts: 1,
      sessionStartsWithInjection: 1,
      explicit: 1,
      // Automatic selections only: 2 + 1 + 1 prompt items and 2 session-start items.
      selectedItems: 6
    });
    expect(stats.days).toHaveLength(7);
    expect(stats.days.at(-1)?.day).toBe(localDay(fixtureNow));
    expect(stats.days.reduce((sum, day) => sum + day.prompts, 0)).toBe(4);
    expect(stats.days.reduce((sum, day) => sum + day.withInjection, 0)).toBe(3);
    expect(stats.days.reduce((sum, day) => sum + day.sessionStarts, 0)).toBe(1);
    expect(stats.days.reduce((sum, day) => sum + day.explicit, 0)).toBe(1);
    expect(stats.days.find((day) => day.day === localDay(fixtureNow))?.prompts).toBe(1);
  });

  test("breaks prompts down by Jev state, empty reason, latency and band", async () => {
    const stats = await get<StatsResult>("/api/injections/stats?days=7");
    expect(stats.jevStates.map(({ state, count }) => ({ state, count }))).toEqual([
      { state: "filtered", count: 3 },
      { state: "timeout", count: 1 }
    ]);
    expect(stats.emptyReasons).toEqual([{ reason: "jev_no_relevant_memory", count: 1 }]);
    // User-prompt latencies are 120, 160, 200 and 280 ms.
    expect(stats.latency).toMatchObject({ count: 4, p50: 160, p90: 280, p99: 280 });
    expect(stats.latency.buckets.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(4);
    expect(stats.bands).toEqual([{ band: "high", count: 6 }]);
  });

  test("ranks top memories, per-project rates and memories never injected", async () => {
    const stats = await get<StatsResult>("/api/injections/stats?days=7");
    expect(stats.topMemories[0]).toMatchObject({ memoryId: fixture.memoryIds[2], memory: { label: "M:3" }, count: 2 });
    expect(stats.topMemories.map((entry) => entry.memory?.label).sort()).toEqual(["M:1", "M:2", "M:3", "M:4", "M:5"]);
    expect(stats.projects).toEqual([
      { projectId: fixtureProjects.alpha.id, projectName: "alpha-app", prompts: 4, withInjection: 3 }
    ]);
    // Seven active memories; M:7 and M:8 were never selected automatically.
    expect(stats.activeMemories).toBe(7);
    expect(stats.neverInjected).toBe(2);
  });

  test("widens with the window and rejects windows outside 7–90 days", async () => {
    const wide = await get<StatsResult>("/api/injections/stats?days=30");
    expect(wide.days).toHaveLength(30);
    expect(wide.totals.explicit).toBe(2);
    expect((await callDashboard(server, "/api/injections/stats?days=3")).status).toBe(400);
    expect((await callDashboard(server, "/api/injections/stats?days=120")).status).toBe(400);
  });
});

describe("injection list", () => {
  test("lists every receipt newest first with counts and names", async () => {
    const list = await get<ListResult>("/api/injections");
    expect(list).toMatchObject({ total: 7, page: 1, pageSize: 50, pageCount: 1 });
    expect(list.items.map((item) => item.receiptId)).toEqual([
      receipt(0), receipt(1), receipt(2), receipt(3), receipt(5), receipt(4), "msreceipt_fixture-old"
    ]);
    expect(list.items[0]).toMatchObject({
      callerKind: "user_prompt",
      query: "how do I commit alpha changes",
      queryTruncated: false,
      projectId: fixtureProjects.alpha.id,
      projectName: "alpha-app",
      selected: 2,
      omitted: 2,
      latencyMs: 120,
      jevState: "filtered",
      emptyReason: null,
      tokens: 40
    });
    const old = list.items.at(-1);
    expect(old?.queryTruncated).toBe(true);
    expect(Array.from(old?.query ?? "")).toHaveLength(160);
    expect(old?.query.endsWith("…")).toBe(true);
  });

  test("filters by kind, injection, project, text, window and day", async () => {
    const ids = async (query: string): Promise<string[]> =>
      (await get<ListResult>(`/api/injections?${query}`)).items.map((item) => item.receiptId);
    expect(await ids("kind=user_prompt")).toEqual([receipt(0), receipt(1), receipt(2), receipt(4)]);
    expect(await ids("kind=session_start")).toEqual([receipt(3)]);
    expect(await ids("kind=user_prompt&injected=no")).toEqual([receipt(2)]);
    expect(await ids("kind=user_prompt&injected=yes")).toEqual([receipt(0), receipt(1), receipt(4)]);
    expect(await ids(`project=${fixtureProjects.beta.id}`)).toEqual(["msreceipt_fixture-old"]);
    expect(await ids("q=ALPHA")).toEqual([receipt(0), receipt(4)]);
    expect(await ids(`q=${encodeURIComponent("写库")}`)).toEqual([receipt(4)]);
    expect(await ids(`q=${receipt(3)}`)).toEqual([receipt(3)]);
    expect(await ids("kind=explicit&days=7")).toEqual([receipt(5)]);
    expect(await ids(`day=${localDay(fixtureNow)}`)).toEqual([receipt(0)]);
  });

  test("pages through results", async () => {
    const second = await get<ListResult>("/api/injections?pageSize=2&page=2");
    expect(second).toMatchObject({ total: 7, page: 2, pageSize: 2, pageCount: 4 });
    expect(second.items.map((item) => item.receiptId)).toEqual([receipt(2), receipt(3)]);
    const past = await get<ListResult>("/api/injections?pageSize=2&page=9");
    expect(past.items).toEqual([]);
  });

  test("rejects unknown filters", async () => {
    expect((await callDashboard(server, "/api/injections?kind=hook")).status).toBe(400);
    expect((await callDashboard(server, "/api/injections?injected=maybe")).status).toBe(400);
    expect((await callDashboard(server, "/api/injections?pageSize=500")).status).toBe(400);
    expect((await callDashboard(server, "/api/injections?day=yesterday")).status).toBe(400);
  });
});

describe("injection detail", () => {
  test("returns the full receipt with selected items first", async () => {
    const detail = await get<DetailResult>(`/api/injections/${receipt(0)}`);
    expect(detail).toMatchObject({
      receiptId: receipt(0),
      callerKind: "user_prompt",
      query: "how do I commit alpha changes",
      projectName: "alpha-app",
      jevState: "filtered",
      timing: { jev: { state: "filtered" }, totalMs: 300 },
      selected: 2,
      omitted: 2
    });
    expect(detail.items.map((item) => [item.outcome, item.memory?.label ?? item.memoryId])).toEqual([
      ["selected", "M:2"],
      ["selected", "M:3"],
      ["omitted", "M:4"],
      ["omitted", "msmem_purged"]
    ]);
    expect(detail.items[0]).toMatchObject({ rank: 0, band: "high", score: 90, omissionReason: null, reasons: [], representation: "compact", tokens: 20 });
    expect(detail.items[2]).toMatchObject({ band: "weak", omissionReason: "weak_relevance" });
    expect(detail.items[3]).toMatchObject({ memory: null, omissionReason: "item_limit", reasons: ["lexical_match"] });
  });

  test("keeps the full query and an empty timing for session starts", async () => {
    const old = await get<DetailResult>("/api/injections/msreceipt_fixture-old");
    expect(old.query).toBe(longQuery);
    const start = await get<DetailResult>(`/api/injections/${receipt(3)}`);
    expect(start).toMatchObject({ callerKind: "session_start", jevState: null, timing: {}, selected: 2, omitted: 0 });
  });

  test("answers 404 for an unknown receipt", async () => {
    const missing = await callDashboard(server, "/api/injections/msreceipt_missing");
    expect(missing.status).toBe(404);
    expect(missing.body.error?.code).toBe("receipt_not_found");
  });
});
