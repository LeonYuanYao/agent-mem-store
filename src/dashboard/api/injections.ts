import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import { z } from "zod";

import type { DashboardContext } from "../context.js";
import { HttpError, queryInteger, queryString, type Route } from "../http.js";
import type { MemoryRecord } from "../store.js";
import {
  localDay,
  memorySummary,
  projectName,
  receiptKindSql,
  receiptKinds,
  recentDays,
  sinceDays,
  summaryLookups,
  type MemorySummary,
  type ReceiptKind,
  type SummaryLookups
} from "./shared.js";

/**
 * Injection history: how retrieval receipts (one per user prompt, session start,
 * explicit search or read of one Memory by ID) selected or omitted Memories. Read-only over
 * `retrieval_receipts` and `retrieval_receipt_items`; every query filters
 * receipts by `created_at` or `receipt_id` and reaches items through the
 * `(receipt_id, outcome, …)` index.
 */

type CallerKind = ReceiptKind;
const bandOrder = ["high", "probable", "weak", "startup"] as const;
const queryClip = 160;

type Row = Record<string, unknown>;

function text(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" || typeof value === "bigint" ? String(value) : "";
}

function optionalText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function count(value: unknown): number {
  return typeof value === "number" ? value : typeof value === "bigint" ? Number(value) : 0;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" ? value : typeof value === "bigint" ? Number(value) : null;
}

function parseObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "string" || value === "") return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function parseStrings(value: unknown): string[] {
  if (typeof value !== "string" || value === "") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map((entry) => typeof entry === "string" ? entry : JSON.stringify(entry)) : [];
  } catch {
    return [];
  }
}

/** Clips by code point so a surrogate pair is never cut in half. */
function clip(value: string, max: number): { readonly text: string; readonly truncated: boolean } {
  const characters = Array.from(value);
  if (characters.length <= max) return { text: value, truncated: false };
  return { text: `${characters.slice(0, max - 1).join("")}…`, truncated: true };
}

function percentile(sorted: readonly number[], fraction: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index] ?? null;
}

const niceSteps = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1_000, 2_000, 2_500, 5_000, 10_000, 20_000, 50_000];

/** Even buckets up to about p99 and one overflow bucket, so a long tail does not flatten the chart. */
function latencyHistogram(sorted: readonly number[]): { readonly bucketMs: number; readonly buckets: { from: number; to: number | null; count: number }[] } {
  if (sorted.length === 0) return { bucketMs: 0, buckets: [] };
  const top = Math.max(1, percentile(sorted, 0.99) ?? 1);
  const width = niceSteps.find((step) => top / step <= 16) ?? 100_000;
  const bucketCount = Math.max(1, Math.ceil(top / width));
  const buckets: { from: number; to: number | null; count: number }[] = Array.from({ length: bucketCount }, (_, index) => ({
    from: index * width, to: (index + 1) * width, count: 0
  }));
  const overflow = { from: bucketCount * width, to: null, count: 0 };
  for (const value of sorted) {
    const bucket = buckets[Math.floor(value / width)];
    if (bucket === undefined) overflow.count += 1;
    else bucket.count += 1;
  }
  if (overflow.count > 0) buckets.push(overflow);
  return { bucketMs: width, buckets };
}

/** Reasons by descending count, ties by name. */
function rankedReasons(counts: ReadonlyMap<string, number>): { reason: string; count: number }[] {
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([reason, value]) => ({ reason, count: value }));
}

function increment(map: Map<string, number>, key: string, by = 1): void {
  map.set(key, (map.get(key) ?? 0) + by);
}

const jevStateSql = "CASE WHEN json_valid(r.timing_json) THEN json_extract(r.timing_json, '$.jev.state') END";
const jevReasonSql = "CASE WHEN json_valid(r.timing_json) THEN json_extract(r.timing_json, '$.jev.reason') END";
const selectedCountSql = "(SELECT COUNT(*) FROM retrieval_receipt_items AS i WHERE i.receipt_id = r.receipt_id AND i.outcome = 'selected')";
const omittedCountSql = "(SELECT COUNT(*) FROM retrieval_receipt_items AS i WHERE i.receipt_id = r.receipt_id AND i.outcome = 'omitted')";

interface WindowReceipt {
  readonly kind: CallerKind;
  readonly projectId: string | null;
  readonly createdAt: string;
  readonly latencyMs: number;
  readonly emptyReason: string | null;
  readonly jevState: string | null;
  readonly jevReason: string | null;
  readonly selected: number;
  readonly tokens: number;
}

function readWindow(database: DatabaseSync, since: string): {
  readonly receipts: WindowReceipt[];
  readonly bands: Map<string, number>;
  readonly selectedByMemory: Map<string, number>;
} {
  const receipts = database.prepare(
    `SELECT ${receiptKindSql("r")} AS caller_kind, r.project_id, r.created_at, r.latency_ms, r.empty_reason, r.rendered_token_count,
            ${jevStateSql} AS jev_state, ${jevReasonSql} AS jev_reason, ${selectedCountSql} AS selected
     FROM retrieval_receipts AS r
     WHERE r.created_at >= ?`
  ).all(since).map((row: Row): WindowReceipt => ({
    kind: text(row.caller_kind) as CallerKind,
    projectId: optionalText(row.project_id),
    createdAt: text(row.created_at),
    latencyMs: count(row.latency_ms),
    emptyReason: optionalText(row.empty_reason),
    jevState: optionalText(row.jev_state),
    jevReason: optionalText(row.jev_reason),
    selected: count(row.selected),
    tokens: count(row.rendered_token_count)
  }));
  // Automatic injections only (user prompts and session starts), like the catalog's injection counts.
  const bands = new Map<string, number>();
  for (const row of database.prepare(
    `SELECT i.relevance_band AS band, COUNT(*) AS count
     FROM retrieval_receipts AS r
     JOIN retrieval_receipt_items AS i ON i.receipt_id = r.receipt_id AND i.outcome = 'selected'
     WHERE r.created_at >= ? AND r.caller_kind IN ('user_prompt', 'session_start')
     GROUP BY i.relevance_band`
  ).all(since)) {
    bands.set(text(row.band), count(row.count));
  }
  const selectedByMemory = new Map<string, number>();
  for (const row of database.prepare(
    `SELECT i.memory_id AS memory_id, COUNT(*) AS count
     FROM retrieval_receipts AS r
     JOIN retrieval_receipt_items AS i ON i.receipt_id = r.receipt_id AND i.outcome = 'selected'
     WHERE r.created_at >= ? AND r.caller_kind IN ('user_prompt', 'session_start')
     GROUP BY i.memory_id`
  ).all(since)) {
    selectedByMemory.set(text(row.memory_id), count(row.count));
  }
  return { receipts, bands, selectedByMemory };
}

function summaryOrNull(
  memoryId: string,
  records: ReadonlyMap<string, MemoryRecord>,
  lookups: SummaryLookups
): MemorySummary | null {
  const record = records.get(memoryId);
  return record === undefined ? null : memorySummary(record, lookups);
}

async function recordsById(context: DashboardContext): Promise<ReadonlyMap<string, MemoryRecord>> {
  return new Map((await context.store.all()).map((record) => [record.id, record]));
}

async function computeStats(context: DashboardContext, days: number): Promise<unknown> {
  const now = context.now();
  const since = sinceDays(now, days);
  const [window, records, lookups] = await Promise.all([
    context.read((database) => readWindow(database, since)),
    recordsById(context),
    summaryLookups(context)
  ]);
  const dayKeys = recentDays(now, days);
  const byDay = new Map(dayKeys.map((day) => [day, { day, prompts: 0, withInjection: 0, sessionStarts: 0, sessionStartsWithInjection: 0, explicit: 0, reads: 0 }]));
  const totals = {
    prompts: 0, withInjection: 0, sessionStarts: 0, sessionStartsWithInjection: 0, explicit: 0, reads: 0,
    selectedItems: 0, injectedTokens: 0
  };
  const jevStates = new Map<string, { count: number; reasons: Map<string, number> }>();
  const emptyReasons = new Map<string, number>();
  const latencies: number[] = [];
  const projects = new Map<string, { prompts: number; withInjection: number }>();
  for (const receipt of window.receipts) {
    const bucket = byDay.get(localDay(receipt.createdAt));
    const injected = receipt.selected > 0;
    if (receipt.kind === "user_prompt") {
      totals.prompts += 1;
      if (injected) totals.withInjection += 1;
      if (bucket !== undefined) {
        bucket.prompts += 1;
        if (injected) bucket.withInjection += 1;
      }
      const state = receipt.jevState ?? "none";
      const entry = jevStates.get(state) ?? { count: 0, reasons: new Map<string, number>() };
      entry.count += 1;
      if (receipt.jevReason !== null) increment(entry.reasons, receipt.jevReason);
      jevStates.set(state, entry);
      if (!injected) increment(emptyReasons, receipt.emptyReason ?? "none");
      latencies.push(receipt.latencyMs);
      const projectKey = receipt.projectId ?? "";
      const project = projects.get(projectKey) ?? { prompts: 0, withInjection: 0 };
      project.prompts += 1;
      if (injected) project.withInjection += 1;
      projects.set(projectKey, project);
    } else if (receipt.kind === "session_start") {
      totals.sessionStarts += 1;
      if (injected) totals.sessionStartsWithInjection += 1;
      if (bucket !== undefined) {
        bucket.sessionStarts += 1;
        if (injected) bucket.sessionStartsWithInjection += 1;
      }
    } else if (receipt.kind === "read") {
      totals.reads += 1;
      if (bucket !== undefined) bucket.reads += 1;
    } else {
      totals.explicit += 1;
      if (bucket !== undefined) bucket.explicit += 1;
    }
    if (receipt.kind === "user_prompt" || receipt.kind === "session_start") {
      totals.selectedItems += receipt.selected;
      totals.injectedTokens += receipt.tokens;
    }
  }
  latencies.sort((left, right) => left - right);
  const activeIds = [...records.values()].filter((record) => record.lifecycle === "active").map((record) => record.id);
  const topMemories = [...window.selectedByMemory.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, 10)
    .map(([memoryId, selections]) => ({ memoryId, memory: summaryOrNull(memoryId, records, lookups), count: selections }));
  return {
    window: { days, since, until: now },
    days: [...byDay.values()],
    totals: { ...totals, injectionRate: totals.prompts === 0 ? null : totals.withInjection / totals.prompts },
    jevStates: [...jevStates.entries()]
      .sort((left, right) => right[1].count - left[1].count || left[0].localeCompare(right[0]))
      .map(([state, entry]) => ({ state, count: entry.count, reasons: rankedReasons(entry.reasons) })),
    emptyReasons: rankedReasons(emptyReasons),
    latency: {
      count: latencies.length,
      p50: percentile(latencies, 0.5),
      p90: percentile(latencies, 0.9),
      p99: percentile(latencies, 0.99),
      max: latencies.at(-1) ?? null,
      ...latencyHistogram(latencies)
    },
    bands: [
      ...bandOrder.filter((band) => window.bands.has(band)),
      ...[...window.bands.keys()].filter((band) => !(bandOrder as readonly string[]).includes(band))
    ].map((band) => ({ band, count: window.bands.get(band) ?? 0 })),
    topMemories,
    projects: [...projects.entries()]
      .sort((left, right) => right[1].prompts - left[1].prompts || left[0].localeCompare(right[0]))
      .map(([projectId, entry]) => ({
        projectId: projectId === "" ? null : projectId,
        projectName: projectId === "" ? "未关联项目" : projectName(lookups.projects, projectId),
        prompts: entry.prompts,
        withInjection: entry.withInjection
      })),
    activeMemories: activeIds.length,
    neverInjected: activeIds.filter((id) => !window.selectedByMemory.has(id)).length
  };
}

const kindSchema = z.enum(["all", ...receiptKinds]);
const injectedSchema = z.enum(["all", "yes", "no"]);
const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, "day must be YYYY-MM-DD");

/** ISO bounds of one local calendar day, matching `localDay`. */
function dayBounds(day: string): { readonly start: string; readonly end: string } {
  const [year, month, date] = day.split("-").map((part) => Number.parseInt(part, 10));
  const start = new Date(year ?? 1970, (month ?? 1) - 1, date ?? 1);
  const end = new Date(year ?? 1970, (month ?? 1) - 1, (date ?? 1) + 1);
  return { start: start.toISOString(), end: end.toISOString() };
}

async function listReceipts(request: Parameters<Route["handler"]>[0], context: DashboardContext): Promise<unknown> {
  const kind = kindSchema.parse(queryString(request.query, "kind") ?? "all");
  const injected = injectedSchema.parse(queryString(request.query, "injected") ?? "all");
  const project = queryString(request.query, "project");
  const search = queryString(request.query, "q");
  const rawDay = queryString(request.query, "day");
  const day = rawDay === undefined ? undefined : daySchema.parse(rawDay);
  const days = queryString(request.query, "days") === undefined ? undefined : queryInteger(request.query, "days", { min: 1, max: 3650, fallback: 30 });
  const page = queryInteger(request.query, "page", { min: 1, max: 1_000_000, fallback: 1 });
  const pageSize = queryInteger(request.query, "pageSize", { min: 1, max: 200, fallback: 50 });

  const conditions: string[] = [];
  const parameters: SQLInputValue[] = [];
  if (kind !== "all") {
    conditions.push(`${receiptKindSql("r")} = ?`);
    parameters.push(kind);
  }
  if (injected !== "all") {
    conditions.push(`${injected === "yes" ? "" : "NOT "}EXISTS (SELECT 1 FROM retrieval_receipt_items AS i WHERE i.receipt_id = r.receipt_id AND i.outcome = 'selected')`);
  }
  if (project !== undefined) {
    conditions.push("r.project_id = ?");
    parameters.push(project);
  }
  if (search !== undefined) {
    conditions.push("(instr(lower(r.normalized_query), lower(?)) > 0 OR r.receipt_id = ?)");
    parameters.push(search, search);
  }
  if (days !== undefined) {
    conditions.push("r.created_at >= ?");
    parameters.push(sinceDays(context.now(), days));
  }
  if (day !== undefined) {
    const bounds = dayBounds(day);
    conditions.push("r.created_at >= ? AND r.created_at < ?");
    parameters.push(bounds.start, bounds.end);
  }
  const where = conditions.length === 0 ? "" : `WHERE ${conditions.join(" AND ")}`;
  const [result, projects] = await Promise.all([
    context.read((database) => {
      const total = count(database.prepare(`SELECT COUNT(*) AS total FROM retrieval_receipts AS r ${where}`).get(...parameters)?.total);
      const rows = database.prepare(
        `SELECT r.receipt_id, r.created_at, ${receiptKindSql("r")} AS caller_kind, substr(r.normalized_query, 1, ${String(queryClip * 2)}) AS query,
                (SELECT i.memory_id FROM retrieval_receipt_items AS i
                 WHERE i.receipt_id = r.receipt_id AND i.outcome = 'selected'
                 ORDER BY i.rank_ordinal LIMIT 1) AS first_memory_id,
                r.project_id, r.latency_ms, r.empty_reason, r.rendered_token_count,
                ${jevStateSql} AS jev_state, ${selectedCountSql} AS selected, ${omittedCountSql} AS omitted
         FROM retrieval_receipts AS r ${where}
         ORDER BY r.created_at DESC, r.receipt_id DESC
         LIMIT ? OFFSET ?`
      ).all(...parameters, pageSize, (page - 1) * pageSize);
      return { total, rows };
    }),
    context.store.projects()
  ]);
  // A read names the Memory it read; the catalog is loaded only when the page has one.
  const records = result.rows.some((row: Row) => row.caller_kind === "read") ? await recordsById(context) : undefined;
  return {
    total: result.total,
    page,
    pageSize,
    pageCount: Math.max(1, Math.ceil(result.total / pageSize)),
    items: result.rows.map((row: Row) => {
      const projectId = optionalText(row.project_id);
      const query = clip(text(row.query), queryClip);
      const readMemoryId = row.caller_kind === "read" ? optionalText(row.first_memory_id) : null;
      return {
        receiptId: text(row.receipt_id),
        createdAt: text(row.created_at),
        callerKind: text(row.caller_kind),
        query: query.text,
        queryTruncated: query.truncated,
        readMemory: readMemoryId === null ? null : readMemorySummary(readMemoryId, records?.get(readMemoryId)),
        projectId,
        projectName: projectId === null ? null : projectName(projects, projectId),
        selected: count(row.selected),
        omitted: count(row.omitted),
        latencyMs: count(row.latency_ms),
        jevState: optionalText(row.jev_state),
        emptyReason: optionalText(row.empty_reason),
        tokens: count(row.rendered_token_count)
      };
    })
  };
}

/**
 * The Memory a read receipt names, for its list row: the label and the body on one line, clipped.
 * A private Memory's text stays out of the list, as it is blurred everywhere else.
 */
function readMemorySummary(memoryId: string, record: MemoryRecord | undefined): {
  readonly id: string;
  readonly label: string;
  readonly text: string | null;
  readonly private: boolean;
} {
  const isPrivate = record?.sensitivity === "private";
  const body = record?.memory?.body.replace(/\s+/gu, " ").trim();
  return {
    id: memoryId,
    label: record?.label ?? memoryId,
    text: body === undefined || body === "" || isPrivate ? null : clip(body, queryClip).text,
    private: isPrivate
  };
}

async function receiptDetail(receiptId: string, context: DashboardContext): Promise<unknown> {
  const found = await context.read((database) => {
    const receipt = database.prepare("SELECT * FROM retrieval_receipts WHERE receipt_id = ?").get(receiptId);
    if (receipt === undefined) return undefined;
    const items = database.prepare(
      `SELECT memory_id, revision_id, rank_ordinal, relevance_band, representation_kind, rendered_token_count,
              score, reasons_json, outcome, omission_reason
       FROM retrieval_receipt_items WHERE receipt_id = ?
       ORDER BY CASE outcome WHEN 'selected' THEN 0 ELSE 1 END, rank_ordinal, memory_id`
    ).all(receiptId);
    return { receipt, items };
  });
  if (found === undefined) {
    throw new HttpError(404, "receipt_not_found", `Receipt ${receiptId} is not in the Runtime; it may have expired under receipt retention.`);
  }
  const [records, lookups] = await Promise.all([recordsById(context), summaryLookups(context)]);
  const row: Row = found.receipt;
  const timing = parseObject(row.timing_json);
  const jev = typeof timing.jev === "object" && timing.jev !== null ? timing.jev as Record<string, unknown> : undefined;
  const projectId = optionalText(row.project_id);
  const items = found.items.map((item: Row) => {
    const memoryId = text(item.memory_id);
    return {
      memoryId,
      memory: summaryOrNull(memoryId, records, lookups),
      revisionId: text(item.revision_id),
      rank: count(item.rank_ordinal),
      band: text(item.relevance_band),
      score: count(item.score),
      outcome: text(item.outcome),
      omissionReason: optionalText(item.omission_reason),
      reasons: parseStrings(item.reasons_json),
      representation: text(item.representation_kind),
      tokens: count(item.rendered_token_count)
    };
  });
  const scopeBinding = text(row.scope_binding);
  return {
    receiptId: text(row.receipt_id),
    createdAt: text(row.created_at),
    // Same rule as receiptKindSql(): a read of one Memory by ID, not a search.
    callerKind: text(row.caller_kind) === "explicit" && scopeBinding === "identity" ? "read" : text(row.caller_kind),
    callerIdentity: text(row.caller_identity),
    query: text(row.normalized_query),
    projectId,
    projectName: projectId === null ? null : projectName(lookups.projects, projectId),
    scopeBinding,
    latencyMs: count(row.latency_ms),
    emptyReason: optionalText(row.empty_reason),
    tokens: count(row.rendered_token_count),
    automaticEpochTotal: optionalNumber(row.automatic_epoch_total),
    budgetTier: text(row.budget_tier),
    semanticStage: text(row.semantic_stage),
    softTargetRestricted: count(row.soft_target_restricted) === 1,
    hardLimitBlocked: count(row.hard_limit_blocked) === 1,
    terminalStopReason: optionalText(row.terminal_stop_reason),
    omissionDetailsTruncated: count(row.omission_details_truncated) === 1,
    jevState: typeof jev?.state === "string" ? jev.state : null,
    timing,
    selected: items.filter((item) => item.outcome === "selected").length,
    omitted: items.filter((item) => item.outcome !== "selected").length,
    items
  };
}

export const routes: readonly Route[] = [
  {
    method: "GET",
    pattern: "/api/injections/stats",
    name: "injections.stats",
    handler: (request, context) => {
      const days = queryInteger(request.query, "days", { min: 7, max: 90, fallback: 30 });
      return context.cached(`injections.stats:${String(days)}`, 60_000, () => computeStats(context, days));
    }
  },
  {
    method: "GET",
    pattern: "/api/injections",
    name: "injections.list",
    handler: (request, context) => listReceipts(request, context)
  },
  {
    method: "GET",
    pattern: "/api/injections/:id",
    name: "injections.get",
    handler: (request, context) => receiptDetail(request.params.id ?? "", context)
  }
];
