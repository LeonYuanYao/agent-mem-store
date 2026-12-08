import { afterAll, beforeAll, describe, expect, test } from "vitest";

import type { DashboardServer } from "../../../src/dashboard/server.js";
import { openRuntimeDatabase } from "../../../src/runtime/database.js";
import {
  callDashboard,
  createDashboardFixture,
  fixtureNow,
  startFixtureDashboard,
  type DashboardFixture
} from "../../helpers/dashboard-fixture.js";

// Reading a Memory by ID (`recall show`) writes an explicit receipt with scope binding `identity`
// and the operation as its query. The dashboard shows it as a read, apart from searches.

let fixture: DashboardFixture;
let server: DashboardServer;
const readReceiptId = "msreceipt_fixture-read";

async function get<T>(path: string): Promise<T> {
  const response = await callDashboard(server, path);
  expect(response.status, JSON.stringify(response.body.error)).toBe(200);
  return response.body.result as T;
}

beforeAll(async () => {
  fixture = await createDashboardFixture();
  const database = await openRuntimeDatabase(fixture.runtimeRoot);
  try {
    database.prepare(
      `INSERT INTO retrieval_receipts(receipt_id, caller_kind, caller_identity, query_identity, normalized_query, scope_binding,
         project_id, rendered_token_count, budget_tier, semantic_stage, latency_ms, created_at)
       VALUES (?, 'explicit', 'cli:/tmp/fixture', 'read-identity', 'show', 'identity', NULL, 89, 'explicit_page', 'not_applicable', 0, ?)`
    ).run(readReceiptId, new Date(Date.parse(fixtureNow) - 3_600_000).toISOString());
    database.prepare(
      `INSERT INTO retrieval_receipt_items(receipt_id, memory_id, revision_id, rank_ordinal, relevance_band, representation_kind,
         rendered_token_count, score, reasons_json, outcome, omission_reason)
       VALUES (?, ?, 'msrev_fixture-read', 0, 'weak', 'full', 89, 0, '["show_read"]', 'selected', NULL)`
    ).run(readReceiptId, fixture.memoryIds[0] ?? "");
    // A read of a private Memory (M:7), whose text must stay out of the list.
    database.prepare(
      `INSERT INTO retrieval_receipts(receipt_id, caller_kind, caller_identity, query_identity, normalized_query, scope_binding,
         project_id, rendered_token_count, budget_tier, semantic_stage, latency_ms, created_at)
       VALUES ('msreceipt_fixture-read-private', 'explicit', 'cli:/tmp/fixture', 'read-private', 'provenance', 'identity', NULL, 40, 'explicit_page', 'not_applicable', 0, ?)`
    ).run(new Date(Date.parse(fixtureNow) - 7_200_000).toISOString());
    database.prepare(
      `INSERT INTO retrieval_receipt_items(receipt_id, memory_id, revision_id, rank_ordinal, relevance_band, representation_kind,
         rendered_token_count, score, reasons_json, outcome, omission_reason)
       VALUES ('msreceipt_fixture-read-private', ?, 'msrev_fixture-read', 0, 'weak', 'full', 40, 0, '["provenance_read"]', 'selected', NULL)`
    ).run(fixture.memoryIds[6] ?? "");
  } finally {
    database.close();
  }
  server = await startFixtureDashboard(fixture);
});

afterAll(async () => {
  await server.close();
  await fixture.cleanup();
});

describe("read receipts", () => {
  test("list them as reads naming the Memory, apart from explicit searches", async () => {
    const reads = await get<{
      total: number;
      items: { receiptId: string; callerKind: string; query: string; readMemory: { label: string; text: string | null; private: boolean } | null }[];
    }>("/api/injections?kind=read");
    expect(reads.total).toBe(2);
    expect(reads.items[0]).toMatchObject({ receiptId: readReceiptId, callerKind: "read", query: "show", readMemory: { label: "M:1", private: false } });
    // The row shows the Memory's body on one line; a private Memory's text stays out.
    expect(reads.items[0]?.readMemory?.text).toContain("中文");
    expect(reads.items[0]?.readMemory?.text).not.toMatch(/\n/u);
    expect(reads.items[1]).toMatchObject({ query: "provenance", readMemory: { label: "M:7", text: null, private: true } });

    const searches = await get<{ items: { receiptId: string; callerKind: string; readMemory: unknown }[] }>("/api/injections?kind=explicit");
    expect(searches.items.map((item) => item.receiptId)).not.toContain(readReceiptId);
    expect(searches.items.every((item) => item.callerKind === "explicit" && item.readMemory === null)).toBe(true);
  });

  test("show a read on its receipt page and count it apart in the stats", async () => {
    const detail = await get<{ callerKind: string; scopeBinding: string; items: { memory: { label: string } | null }[] }>(
      `/api/injections/${readReceiptId}`
    );
    expect(detail).toMatchObject({ callerKind: "read", scopeBinding: "identity" });
    expect(detail.items[0]?.memory?.label).toBe("M:1");

    const stats = await get<{ totals: { explicit: number; reads: number; selectedItems: number } }>("/api/injections/stats?days=7");
    // The fixture's one explicit search in the window stays a search; the read is counted on its own.
    expect(stats.totals).toMatchObject({ explicit: 1, reads: 2, selectedItems: 6 });
  });

  test("label a read in the Memory's own history", async () => {
    const memory = await get<{ injections: { byCaller: Record<string, { selected: number }>; recent: { receiptId: string; callerKind: string }[] } }>(
      `/api/memories/${encodeURIComponent(fixture.memoryIds[0] ?? "")}`
    );
    expect(memory.injections.byCaller.read).toEqual({ selected: 1, omitted: 0 });
    expect(memory.injections.byCaller.explicit).toBeUndefined();
    expect(memory.injections.recent.find((item) => item.receiptId === readReceiptId)?.callerKind).toBe("read");
  });
});
