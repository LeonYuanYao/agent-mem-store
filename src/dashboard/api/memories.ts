import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";

import { z } from "zod";

import { knowledgeCategorySchema, memoryCategorySchema } from "../../memories/categories.js";
import { applyMemoryCategoryChange, previewMemoryCategoryChange } from "../../operations/memory-category.js";
import { applyMemoryLifecycleChange, previewMemoryLifecycleChange } from "../../operations/memory-lifecycle.js";
import { applyMemoryScopeChange, previewMemoryScopeChange } from "../../operations/memory-scope.js";
import { rememberAssert } from "../../operations/remember.js";
import {
  centeredCosine,
  centeredStats,
  minimumCenteredNorm,
  roundScore,
  vectorCentering
} from "../../quality/relations.js";
import { inspectStandaloneCanonicalFile, SecretContentError, VaultRevisionConflictError } from "../../vault/index.js";
import type { DashboardContext } from "../context.js";
import { HttpError, queryInteger, queryString, type Route } from "../http.js";
import type { MemoryRecord } from "../store.js";
import {
  localDay,
  memorySummary,
  receiptKindSql,
  receiptKinds,
  recentDays,
  sinceDays,
  summaryLookups,
  type MemorySummary,
  type ReceiptKind,
  type SummaryLookups
} from "./shared.js";

// ---------- List ----------

const listQuerySchema = z.object({
  q: z.string().max(500).optional(),
  scope: z.enum(["all", "global", "project"]).default("all"),
  project: z.string().max(200).optional(),
  authority: z.enum(["human_authored", "agent_derived"]).optional(),
  lifecycle: z.enum(["active", "archived", "all"]).default("active"),
  category: memoryCategorySchema.or(z.literal("tombstone")).optional(),
  startup: z.enum(["auto", "always", "never"]).optional(),
  validity: z.enum(["valid", "review_due", "invalid"]).optional(),
  sensitivity: z.enum(["normal", "private"]).optional(),
  sort: z.enum(["revised", "created", "injections", "ref"]).default("revised"),
  order: z.enum(["asc", "desc"]).default("desc")
});

type ListQuery = z.infer<typeof listQuerySchema>;

/** A summary plus the body, so the text filter can match inside it. */
interface SearchableSummary extends MemorySummary {
  readonly body: string;
}
type FacetDimension = "q" | "scope" | "authority" | "lifecycle" | "category" | "startup" | "validity" | "sensitivity";

function parseListQuery(query: URLSearchParams): ListQuery {
  const names = ["q", "scope", "project", "authority", "lifecycle", "category", "startup", "validity", "sensitivity", "sort", "order"] as const;
  return listQuerySchema.parse(Object.fromEntries(names.flatMap((name) => {
    const value = queryString(query, name);
    return value === undefined ? [] : [[name, value]];
  })));
}

/** One test per filter dimension, so each facet can count over every filter except its own. */
function filterPredicates(filters: ListQuery): readonly { readonly dimension: FacetDimension; readonly test: (memory: SearchableSummary) => boolean }[] {
  const predicates: { dimension: FacetDimension; test: (memory: SearchableSummary) => boolean }[] = [];
  const needle = filters.q?.trim().toLocaleLowerCase("zh-CN");
  if (needle !== undefined && needle !== "") {
    predicates.push({
      dimension: "q",
      test: (memory) => [memory.label, memory.id, memory.title, memory.text, memory.body]
        .some((value) => value.toLocaleLowerCase("zh-CN").includes(needle))
    });
  }
  const project = filters.project;
  if (project !== undefined) {
    predicates.push({ dimension: "scope", test: (memory) => memory.scope.kind === "project" && memory.scope.projectId === project });
  } else if (filters.scope !== "all") {
    const kind = filters.scope;
    predicates.push({ dimension: "scope", test: (memory) => memory.scope.kind === kind });
  }
  const { authority, category, startup, validity, sensitivity } = filters;
  if (authority !== undefined) predicates.push({ dimension: "authority", test: (memory) => memory.authority === authority });
  if (filters.lifecycle !== "all") {
    const lifecycle = filters.lifecycle;
    predicates.push({ dimension: "lifecycle", test: (memory) => memory.lifecycle === lifecycle });
  }
  if (category !== undefined) predicates.push({ dimension: "category", test: (memory) => memory.category === category });
  if (startup !== undefined) predicates.push({ dimension: "startup", test: (memory) => memory.startup === startup });
  if (validity !== undefined) predicates.push({ dimension: "validity", test: (memory) => memory.validity === validity });
  if (sensitivity !== undefined) predicates.push({ dimension: "sensitivity", test: (memory) => memory.sensitivity === sensitivity });
  return predicates;
}

function countBy(memories: readonly MemorySummary[], key: (memory: MemorySummary) => string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const memory of memories) {
    const value = key(memory);
    counts[value] = (counts[value] ?? 0) + 1;
  }
  return counts;
}

function compareMemories(sort: ListQuery["sort"], order: ListQuery["order"]) {
  const direction = order === "asc" ? 1 : -1;
  const key = (memory: MemorySummary): number | string | null => {
    switch (sort) {
      case "created": return memory.createdAt;
      case "injections": return memory.injections.count;
      case "ref": return memory.ref;
      case "revised": return memory.revisedAt;
    }
  };
  return (left: MemorySummary, right: MemorySummary): number => {
    const a = key(left);
    const b = key(right);
    if (a !== b) {
      if (a === null) return 1;
      if (b === null) return -1;
      return (a < b ? -1 : 1) * direction;
    }
    return (right.ref ?? 0) - (left.ref ?? 0) || left.id.localeCompare(right.id);
  };
}

async function listMemories(query: URLSearchParams, context: DashboardContext) {
  const filters = parseListQuery(query);
  const page = queryInteger(query, "page", { min: 1, max: 100_000, fallback: 1 });
  const pageSize = queryInteger(query, "pageSize", { min: 1, max: 100, fallback: 30 });
  const [records, lookups] = await Promise.all([context.store.all(), summaryLookups(context)]);
  const summaries = new Map<string, MemorySummary>();
  const all: SearchableSummary[] = records.map((record) => {
    const summary = memorySummary(record, lookups);
    summaries.set(record.id, summary);
    return { ...summary, body: record.memory?.body ?? "" };
  });
  const predicates = filterPredicates(filters);
  const passes = (memory: SearchableSummary, except?: FacetDimension) =>
    predicates.every((predicate) => predicate.dimension === except || predicate.test(memory));
  const matched = all.filter((memory) => passes(memory)).sort(compareMemories(filters.sort, filters.order));
  const start = (page - 1) * pageSize;
  return {
    total: matched.length,
    page,
    pageSize,
    pageCount: Math.max(1, Math.ceil(matched.length / pageSize)),
    items: matched.slice(start, start + pageSize).flatMap((memory) => summaries.get(memory.id) ?? []),
    /** Each facet counts over every active filter except its own dimension. */
    facets: {
      category: countBy(all.filter((memory) => passes(memory, "category")), (memory) => memory.category ?? "unknown"),
      authority: countBy(all.filter((memory) => passes(memory, "authority")), (memory) => memory.authority),
      scope: countBy(all.filter((memory) => passes(memory, "scope")), (memory) => memory.scope.kind),
      lifecycle: countBy(all.filter((memory) => passes(memory, "lifecycle")), (memory) => memory.lifecycle)
    }
  };
}

// ---------- Detail helpers ----------

interface MemoryLink {
  readonly id: string;
  readonly label: string;
  readonly title: string | null;
  readonly lifecycle: MemoryRecord["lifecycle"] | null;
  readonly catalogued: boolean;
}

function memoryLink(byId: ReadonlyMap<string, MemoryRecord>, id: string): MemoryLink {
  const record = byId.get(id);
  if (record === undefined) return { id, label: id, title: null, lifecycle: null, catalogued: false };
  return { id, label: record.label, title: record.memory?.applicability.summary ?? null, lifecycle: record.lifecycle, catalogued: true };
}

type ProvenanceEntry =
  | { readonly kind: "session"; readonly raw: string; readonly sessionId: string }
  | { readonly kind: "dream"; readonly raw: string; readonly runId: string; readonly itemId: string | null }
  | { readonly kind: "moved_from"; readonly raw: string; readonly memory: MemoryLink }
  | { readonly kind: "merged_from"; readonly raw: string; readonly memory: MemoryLink }
  | { readonly kind: "evidence"; readonly raw: string; readonly source: string; readonly text: string }
  | { readonly kind: "other"; readonly raw: string };

function parseProvenance(raw: string, byId: ReadonlyMap<string, MemoryRecord>): ProvenanceEntry {
  if (raw.startsWith("session:")) return { kind: "session", raw, sessionId: raw.slice("session:".length) };
  if (raw.startsWith("dream:")) {
    const rest = raw.slice("dream:".length);
    const colon = rest.indexOf(":");
    return colon === -1
      ? { kind: "dream", raw, runId: rest, itemId: null }
      : { kind: "dream", raw, runId: rest.slice(0, colon), itemId: rest.slice(colon + 1) };
  }
  if (raw.startsWith("scope:moved-from:")) {
    return { kind: "moved_from", raw, memory: memoryLink(byId, raw.slice("scope:moved-from:".length)) };
  }
  if (raw.startsWith("merged-from:")) {
    return { kind: "merged_from", raw, memory: memoryLink(byId, raw.slice("merged-from:".length)) };
  }
  if (raw.startsWith("evidence:")) {
    const rest = raw.slice("evidence:".length);
    const space = rest.indexOf(" ");
    return space === -1
      ? { kind: "evidence", raw, source: rest, text: "" }
      : { kind: "evidence", raw, source: rest.slice(0, space), text: rest.slice(space + 1) };
  }
  return { kind: "other", raw };
}

function obsidianUrl(context: DashboardContext, path: string): string | null {
  const inside = relative(context.vaultRoot, path);
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) return null;
  const vault = context.vaultRoot.split("/").filter(Boolean).at(-1) ?? "";
  const file = inside.replace(/\.md$/u, "");
  return `obsidian://open?vault=${encodeURIComponent(vault)}&file=${encodeURIComponent(file)}`;
}

const revisionRowSchema = z.object({
  revision_id: z.string(),
  created_at: z.string(),
  predecessor_revision_id: z.string().nullable(),
  revision_path: z.string()
});

function revisionRows(context: DashboardContext, memoryId: string) {
  return context.read((database) => database.prepare(
    `SELECT revision_id, created_at, predecessor_revision_id, revision_path
     FROM memory_revisions WHERE memory_id = ? ORDER BY created_at DESC, revision_id`
  ).all(memoryId).map((row) => revisionRowSchema.parse(row)));
}

/**
 * Newest first by following the predecessor chain from the current revision, since
 * revisions written within the same instant share a timestamp; rows off the chain follow by time.
 */
function chainOrder(rows: readonly z.infer<typeof revisionRowSchema>[], currentRevisionId: string) {
  const byId = new Map(rows.map((row) => [row.revision_id, row]));
  const ordered: z.infer<typeof revisionRowSchema>[] = [];
  const seen = new Set<string>();
  let cursor = byId.get(currentRevisionId);
  while (cursor !== undefined && !seen.has(cursor.revision_id)) {
    ordered.push(cursor);
    seen.add(cursor.revision_id);
    cursor = cursor.predecessor_revision_id === null ? undefined : byId.get(cursor.predecessor_revision_id);
  }
  return [...ordered, ...rows.filter((row) => !seen.has(row.revision_id))];
}

const callerKinds = receiptKinds;
type CallerKind = ReceiptKind;

const injectionTotalsRowSchema = z.object({ caller_kind: z.string(), outcome: z.string(), count: z.number() });
const injectionDayRowSchema = z.object({ caller_kind: z.string(), created_at: z.string() });
const injectionItemRowSchema = z.object({
  receipt_id: z.string(),
  created_at: z.string(),
  caller_kind: z.string(),
  query: z.string().nullable(),
  relevance_band: z.string(),
  outcome: z.string(),
  score: z.number(),
  rank_ordinal: z.number(),
  omission_reason: z.string().nullable()
});

/**
 * This Memory's receipt items. Every query drives from `retrieval_receipts`
 * (created_at index or primary key) and seeks items by receipt, so it stays
 * fast on a Runtime with hundreds of thousands of receipt items.
 */
function injectionHistory(context: DashboardContext, memoryId: string) {
  return context.cached(`memories.injections:${memoryId}`, 30_000, async () => {
    const now = context.now();
    const days = recentDays(now, 30);
    const since = sinceDays(now, 30);
    const { totals, dayRows, items } = await context.read((database) => ({
      totals: database.prepare(
        `SELECT ${receiptKindSql("receipt")} AS caller_kind, item.outcome AS outcome, COUNT(*) AS count
         FROM retrieval_receipts AS receipt
         CROSS JOIN retrieval_receipt_items AS item
           ON item.receipt_id = receipt.receipt_id AND item.memory_id = ?
         GROUP BY 1, item.outcome`
      ).all(memoryId).map((row) => injectionTotalsRowSchema.parse(row)),
      dayRows: database.prepare(
        `SELECT ${receiptKindSql("receipt")} AS caller_kind, receipt.created_at AS created_at
         FROM retrieval_receipts AS receipt
         CROSS JOIN retrieval_receipt_items AS item
           ON item.receipt_id = receipt.receipt_id AND item.memory_id = ?
         WHERE receipt.created_at >= ? AND item.outcome = 'selected'`
      ).all(memoryId, since).map((row) => injectionDayRowSchema.parse(row)),
      items: database.prepare(
        `SELECT receipt.receipt_id AS receipt_id, receipt.created_at AS created_at,
                ${receiptKindSql("receipt")} AS caller_kind, substr(receipt.normalized_query, 1, 201) AS query,
                item.relevance_band AS relevance_band, item.outcome AS outcome, item.score AS score,
                item.rank_ordinal AS rank_ordinal, item.omission_reason AS omission_reason
         FROM retrieval_receipts AS receipt
         CROSS JOIN retrieval_receipt_items AS item
           ON item.receipt_id = receipt.receipt_id AND item.memory_id = ?
         ORDER BY receipt.created_at DESC
         LIMIT 50`
      ).all(memoryId).map((row) => injectionItemRowSchema.parse(row))
    }));
    const byCaller: Record<string, { selected: number; omitted: number }> = {};
    let selected = 0;
    let omitted = 0;
    for (const row of totals) {
      const entry = byCaller[row.caller_kind] ?? { selected: 0, omitted: 0 };
      if (row.outcome === "selected") {
        entry.selected += row.count;
        selected += row.count;
      } else {
        entry.omitted += row.count;
        omitted += row.count;
      }
      byCaller[row.caller_kind] = entry;
    }
    const emptyBucket = (): Record<CallerKind, number> => ({ user_prompt: 0, session_start: 0, explicit: 0, read: 0 });
    const perDay = new Map(days.map((day) => [day, emptyBucket()]));
    for (const row of dayRows) {
      const bucket = perDay.get(localDay(row.created_at));
      const kind = callerKinds.find((candidate) => candidate === row.caller_kind);
      if (bucket !== undefined && kind !== undefined) bucket[kind] += 1;
    }
    return {
      selected,
      omitted,
      byCaller,
      daily: days.map((day) => {
        const bucket = perDay.get(day) ?? emptyBucket();
        return { day, selected: bucket.user_prompt + bucket.session_start + bucket.explicit + bucket.read, byCaller: bucket };
      }),
      recent: items.map((row) => ({
        receiptId: row.receipt_id,
        createdAt: row.created_at,
        callerKind: row.caller_kind,
        query: row.query === null ? "" : row.query.length > 200 ? `${row.query.slice(0, 199)}…` : row.query,
        band: row.relevance_band,
        outcome: row.outcome,
        score: row.score,
        rank: row.rank_ordinal,
        omissionReason: row.omission_reason
      }))
    };
  });
}

const dreamRowSchema = z.object({
  created_run_id: z.string(),
  updated_run_id: z.string(),
  observation_count: z.number(),
  created_at: z.string(),
  updated_at: z.string()
});

function dreamingInfo(context: DashboardContext, memoryId: string) {
  return context.read((database) => {
    const row = database.prepare(
      `SELECT created_run_id, updated_run_id, observation_count, created_at, updated_at
       FROM dream_memories WHERE memory_id = ?`
    ).get(memoryId);
    if (row === undefined) return null;
    const parsed = dreamRowSchema.parse(row);
    return {
      createdRunId: parsed.created_run_id,
      updatedRunId: parsed.updated_run_id,
      observationCount: parsed.observation_count,
      createdAt: parsed.created_at,
      updatedAt: parsed.updated_at
    };
  });
}

// ---------- Neighbors over the active retrieval index ----------

interface IndexVectors {
  readonly indexRevisionId: string;
  readonly dimensions: number;
  readonly values: Float32Array;
  readonly ordinals: ReadonlyMap<string, number>;
}

const activeIndexSchema = z.object({
  index_revision_id: z.string(),
  directory_path: z.string(),
  dimensions: z.number().int().positive()
});

/** Loaded vectors per Runtime, keyed by index revision: revisions are immutable, so the cache only turns over on a rebuild. */
const vectorCache = new Map<string, { readonly indexRevisionId: string; readonly value: Promise<IndexVectors> }>();

async function activeIndexVectors(context: DashboardContext): Promise<IndexVectors | { readonly reason: "no_index" | "index_unreadable" }> {
  const active = await context.read((database) => database.prepare(
    `SELECT revision.index_revision_id AS index_revision_id, revision.directory_path AS directory_path,
            revision.dimensions AS dimensions
     FROM active_retrieval_index AS active
     JOIN retrieval_index_revisions AS revision ON revision.index_revision_id = active.index_revision_id
     WHERE active.singleton = 1 AND revision.state = 'complete'`
  ).get());
  if (active === undefined) return { reason: "no_index" };
  const index = activeIndexSchema.parse(active);
  let cached = vectorCache.get(context.runtimeRoot);
  if (cached?.indexRevisionId !== index.index_revision_id) {
    const value = (async (): Promise<IndexVectors> => {
      const ordinals = await context.read((database) => new Map(database.prepare(
        "SELECT memory_id, vector_ordinal FROM retrieval_documents WHERE index_revision_id = ?"
      ).all(index.index_revision_id).map((row) => [String(row.memory_id), Number(row.vector_ordinal)] as const)));
      const bytes = await readFile(join(index.directory_path, "vectors.f32"));
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const values = new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / Float32Array.BYTES_PER_ELEMENT));
      return { indexRevisionId: index.index_revision_id, dimensions: index.dimensions, values, ordinals };
    })();
    cached = { indexRevisionId: index.index_revision_id, value };
    vectorCache.set(context.runtimeRoot, cached);
    value.catch(() => {
      if (vectorCache.get(context.runtimeRoot) === cached) vectorCache.delete(context.runtimeRoot);
    });
  }
  try {
    return await cached.value;
  } catch {
    return { reason: "index_unreadable" };
  }
}

async function neighbors(
  context: DashboardContext,
  record: MemoryRecord,
  byId: ReadonlyMap<string, MemoryRecord>,
  lookups: SummaryLookups
): Promise<{ readonly items: readonly (MemorySummary & { readonly score: number; readonly similarity: number })[]; readonly reason: string | null }> {
  const index = await activeIndexVectors(context);
  if (!("values" in index)) return { items: [], reason: index.reason };
  const ordinal = index.ordinals.get(record.id);
  const dimensions = index.dimensions;
  if (ordinal === undefined || (ordinal + 1) * dimensions > index.values.length) {
    return { items: [], reason: record.lifecycle === "active" ? "not_indexed" : "not_active" };
  }
  // Mean vector is computed fresh over the current active indexed set so archiving never drifts
  // this page's scores from `GET /api/map/relations` (ADR-0208).
  const activeEntries: { readonly id: string; readonly ordinal: number }[] = [];
  for (const [id, other] of index.ordinals) {
    if ((other + 1) * dimensions > index.values.length) continue;
    if (byId.get(id)?.lifecycle !== "active") continue;
    activeEntries.push({ id, ordinal: other });
  }
  if (activeEntries.length === 0) return { items: [], reason: "no_active_memories" };
  const centering = vectorCentering(index.values, dimensions, activeEntries.map((entry) => entry.ordinal));
  const targetStats = centeredStats(index.values, ordinal, centering);
  if (targetStats.residualNorm < minimumCenteredNorm) {
    return { items: [], reason: "zero_residual" };
  }
  const vector = index.values.subarray(ordinal * dimensions, (ordinal + 1) * dimensions);
  const norm = Math.hypot(...vector) || 1;
  const scored: { id: string; rawScore: number; score: number; similarity: number }[] = [];
  for (const { id, ordinal: other } of activeEntries) {
    if (id === record.id) continue;
    let dot = 0;
    let otherNorm = 0;
    const offset = other * dimensions;
    for (let position = 0; position < dimensions; position += 1) {
      const value = index.values[offset + position] ?? 0;
      dot += (vector[position] ?? 0) * value;
      otherNorm += value * value;
    }
    const otherStats = centeredStats(index.values, other, centering);
    const rawScore = centeredCosine(dot, targetStats, otherStats, centering);
    if (rawScore === null) continue;
    scored.push({
      id,
      rawScore,
      score: roundScore(rawScore),
      similarity: roundScore(dot / (norm * (Math.sqrt(otherNorm) || 1)))
    });
  }
  scored.sort((left, right) => right.rawScore - left.rawScore || right.similarity - left.similarity || left.id.localeCompare(right.id));
  const items = scored.slice(0, 8).flatMap((entry) => {
    const neighbor = byId.get(entry.id);
    return neighbor === undefined ? [] : [{ ...memorySummary(neighbor, lookups), score: entry.score, similarity: entry.similarity }];
  });
  return { items, reason: null };
}

// ---------- Detail ----------

async function memoryDetail(reference: string, context: DashboardContext) {
  const record = await context.store.get(reference);
  const [records, lookups] = await Promise.all([context.store.all(), summaryLookups(context)]);
  const byId = new Map(records.map((entry) => [entry.id, entry]));
  const summary = memorySummary(record, lookups);
  const memory = record.memory;
  const [revisions, injections, dreaming, similar] = await Promise.all([
    revisionRows(context, record.id),
    injectionHistory(context, record.id),
    dreamingInfo(context, record.id),
    neighbors(context, record, byId, lookups)
  ]);
  const representation = (value: { readonly text: string; readonly renderedTokenCount: number; readonly validated: boolean }) =>
    ({ text: value.text, tokens: value.renderedTokenCount, validated: value.validated });
  return {
    ...summary,
    injections: { ...summary.injections, ...injections },
    revisionId: record.revisionId,
    path: record.path,
    obsidianUrl: obsidianUrl(context, record.path),
    body: memory?.body ?? null,
    categories: memory?.categoryTags ?? [],
    semanticContract: memory === undefined ? null : {
      claims: memory.semanticContract.claims,
      conditions: memory.semanticContract.conditions,
      exclusions: memory.semanticContract.exclusions,
      preservedNegations: memory.semanticContract.preservedNegations
    },
    representations: memory === undefined ? null : {
      compact: representation(memory.representations.compact),
      standard: representation(memory.representations.standard),
      identity: memory.representations.identity === undefined ? null : {
        text: memory.representations.identity.label,
        tokens: memory.representations.identity.renderedTokenCount,
        validated: memory.representations.identity.validated
      }
    },
    applicabilityConditions: memory?.applicability.conditions ?? [],
    validityDetails: memory === undefined ? null : {
      state: memory.validity.state,
      validFrom: memory.validity.validFrom ?? null,
      validUntil: memory.validity.validUntil ?? null
    },
    lifecycleDetails: memory?.lifecycleDetails ?? {},
    policyVersion: memory?.policyVersion ?? null,
    provenance: (memory?.provenance ?? []).map((entry) => parseProvenance(entry, byId)),
    relationships: (memory?.relationships ?? []).map((relationship) => ({
      type: relationship.type,
      target: memoryLink(byId, relationship.targetMemoryId)
    })),
    predecessor: memory?.predecessorMemoryId === undefined ? null : memoryLink(byId, memory.predecessorMemoryId),
    successor: memory?.successorMemoryId === undefined ? null : memoryLink(byId, memory.successorMemoryId),
    revisions: chainOrder(revisions, record.revisionId).map((row) => ({
      revisionId: row.revision_id,
      createdAt: row.created_at,
      predecessorRevisionId: row.predecessor_revision_id,
      current: row.revision_id === record.revisionId
    })),
    dreaming,
    neighbors: similar
  };
}

async function revisionDetail(reference: string, revisionId: string, context: DashboardContext) {
  const record = await context.store.get(reference);
  const row = (await revisionRows(context, record.id)).find((entry) => entry.revision_id === revisionId);
  if (row === undefined) {
    throw new HttpError(404, "revision_not_found", `${record.label} 没有修订 ${revisionId}。`);
  }
  let parsed;
  try {
    parsed = await inspectStandaloneCanonicalFile(row.revision_path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new HttpError(404, "revision_body_missing", "这个修订的文件已不在 Vault 中，可能已按保留期清除。");
    }
    throw new HttpError(422, "revision_unreadable", `这个修订的文件无法解析：${error instanceof Error ? error.message.slice(0, 200) : "未知错误"}`);
  }
  const memory = parsed.memory;
  if (memory.memoryId !== record.id || memory.revisionId !== revisionId) {
    throw new HttpError(409, "revision_mismatch", "修订文件记录的身份与目录不一致。");
  }
  return {
    memoryId: record.id,
    label: record.label,
    revisionId,
    createdAt: row.created_at,
    predecessorRevisionId: row.predecessor_revision_id,
    current: revisionId === record.revisionId,
    path: row.revision_path,
    body: memory.body,
    title: memory.applicability.summary,
    scope: memory.scope,
    authority: memory.authority,
    sensitivity: memory.sensitivity,
    lifecycle: memory.lifecycle,
    lifecycleDetails: memory.lifecycleDetails,
    category: memory.primaryCategory,
    categories: memory.categoryTags,
    startup: memory.startup,
    validity: memory.validity.state,
    revisedAt: memory.revisedAt,
    compact: memory.representations.compact.text
  };
}

// ---------- Writes ----------

/** Maps the Vault's own refusal errors to statuses the page can explain. */
async function guardedWrite<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof VaultRevisionConflictError) {
      throw new HttpError(409, "vault_conflict", "记忆文件在保存前被改过（可能刚在 Obsidian 里编辑）。刷新页面后再试。");
    }
    if (error instanceof SecretContentError) {
      throw new HttpError(422, "secret_content", "内容像是密钥或密码，不能写入记忆。");
    }
    throw error;
  }
}

async function requireProject(context: DashboardContext, projectId: string): Promise<void> {
  if (!(await context.store.projects()).has(projectId)) {
    throw new HttpError(400, "unknown_project", `没有登记 ID 为 ${projectId} 的项目。`);
  }
}

async function labelFor(context: DashboardContext, memoryId: string): Promise<string> {
  const ref = await context.read((database) => database.prepare(
    "SELECT memory_ref FROM memory_catalog WHERE memory_id = ?"
  ).get(memoryId)?.memory_ref);
  return typeof ref === "number" ? `M:${String(ref)}` : memoryId;
}

const lifecycleBodySchema = z.object({
  action: z.enum(["archive", "restore"]),
  reason: z.string().trim().min(1).max(200).optional(),
  apply: z.boolean()
});

const scopeBodySchema = z.object({
  scope: z.enum(["global", "project"]),
  projectId: z.string().trim().min(1).optional(),
  reason: z.string().trim().min(1).max(200).optional(),
  apply: z.boolean()
});

/** Files a Memory under one of the five knowledge categories (ADR-0197); `safety` sets or clears the safety mark. */
const categoryBodySchema = z.object({
  category: knowledgeCategorySchema,
  safety: z.boolean().optional(),
  apply: z.boolean()
});

const rememberBodySchema = z.object({
  text: z.string().trim().min(1, "text must not be empty").max(20_000),
  scope: z.enum(["global", "project"]),
  projectId: z.string().trim().min(1).optional(),
  startup: z.enum(["auto", "always", "never"]).default("auto"),
  /** Omitted: the operation's default (durable_reference). */
  category: knowledgeCategorySchema.optional(),
  apply: z.boolean()
});

const rememberOutcomeSchema = z.looseObject({
  state: z.string().optional(),
  memoryId: z.string().optional(),
  existing_memory_id: z.string().optional()
});

async function changeLifecycle(reference: string, body: unknown, context: DashboardContext) {
  const input = lifecycleBodySchema.parse(body);
  const record = await context.store.get(reference);
  if (record.lifecycle === "tombstone") {
    throw new HttpError(409, "memory_tombstoned", `${record.label} 已清除正文，不能归档或恢复。`);
  }
  const request = {
    runtimeRoot: context.runtimeRoot,
    vaultRoot: context.vaultRoot,
    memory: record.id,
    action: input.action,
    changedAt: context.now(),
    ...(input.reason === undefined ? {} : { reason: input.reason })
  };
  const result = input.apply
    ? await guardedWrite(() => applyMemoryLifecycleChange(request))
    : await previewMemoryLifecycleChange(request);
  return { ...result, label: record.label };
}

async function changeScope(reference: string, body: unknown, context: DashboardContext) {
  const input = scopeBodySchema.parse(body);
  if (input.scope === "project" && input.projectId === undefined) {
    throw new HttpError(400, "project_required", "移到项目时必须选择项目（projectId）。");
  }
  const record = await context.store.get(reference);
  if (record.lifecycle !== "active") {
    throw new HttpError(409, "memory_not_active", `${record.label} 已归档；先恢复它，再改作用域。`);
  }
  if (input.scope === "project" && input.projectId !== undefined) await requireProject(context, input.projectId);
  const scope = input.scope === "project" && input.projectId !== undefined
    ? { kind: "project" as const, projectId: input.projectId }
    : { kind: "global" as const };
  const request = {
    runtimeRoot: context.runtimeRoot,
    vaultRoot: context.vaultRoot,
    memory: record.id,
    scope,
    changedAt: context.now(),
    ...(input.reason === undefined ? {} : { reason: input.reason })
  };
  const result = input.apply
    ? await guardedWrite(() => applyMemoryScopeChange(request))
    : await previewMemoryScopeChange(request);
  const [fromName, toName] = await Promise.all([
    context.store.scopeName({ kind: result.from.kind, projectId: result.from.kind === "project" ? result.from.projectId : null }),
    context.store.scopeName({ kind: result.to.kind, projectId: result.to.kind === "project" ? result.to.projectId : null })
  ]);
  return { ...result, label: record.label, fromName, toName, successorLabel: result.successor?.memoryRef ?? null };
}

async function changeCategory(reference: string, body: unknown, context: DashboardContext) {
  const input = categoryBodySchema.parse(body);
  const record = await context.store.get(reference);
  if (record.lifecycle === "tombstone") {
    throw new HttpError(409, "memory_tombstoned", `${record.label} 已清除正文，不能改类别。`);
  }
  if (record.lifecycle !== "active") {
    throw new HttpError(409, "memory_not_active", `${record.label} 已归档；先恢复它，再改类别。`);
  }
  const request = {
    runtimeRoot: context.runtimeRoot,
    vaultRoot: context.vaultRoot,
    memory: record.id,
    category: input.category,
    changedAt: context.now(),
    ...(input.safety === undefined ? {} : { safety: input.safety })
  };
  const result = input.apply
    ? await guardedWrite(() => applyMemoryCategoryChange(request))
    : await previewMemoryCategoryChange(request);
  return { ...result, label: record.label };
}

async function remember(body: unknown, context: DashboardContext) {
  const input = rememberBodySchema.parse(body);
  if (input.scope === "project" && input.projectId === undefined) {
    throw new HttpError(400, "project_required", "项目作用域必须选择项目（projectId）。");
  }
  if (input.scope === "project" && input.projectId !== undefined) await requireProject(context, input.projectId);
  const raw = await guardedWrite(() => rememberAssert({
    runtimeRoot: context.runtimeRoot,
    vaultRoot: context.vaultRoot,
    path: context.vaultRoot,
    ...(input.scope === "project" && input.projectId !== undefined ? { projectId: input.projectId } : {}),
    body: input.text,
    scope: input.scope,
    startup: input.startup,
    ...(input.category === undefined ? {} : { category: input.category }),
    preview: !input.apply,
    assertedAt: context.now()
  }));
  const outcome = rememberOutcomeSchema.parse(raw);
  const existingId = outcome.existing_memory_id;
  const createdId = outcome.memoryId;
  return {
    ...outcome,
    ...(existingId === undefined ? {} : { existingLabel: await labelFor(context, existingId) }),
    ...(createdId === undefined ? {} : { label: await labelFor(context, createdId) })
  };
}

export const routes: readonly Route[] = [
  {
    method: "GET",
    pattern: "/api/memories",
    name: "memories.list",
    handler: (request, context) => listMemories(request.query, context)
  },
  {
    method: "POST",
    pattern: "/api/memories",
    name: "memories.remember",
    handler: (request, context) => remember(request.body, context)
  },
  {
    method: "GET",
    pattern: "/api/memories/:ref",
    name: "memories.detail",
    handler: (request, context) => memoryDetail(request.params.ref ?? "", context)
  },
  {
    method: "GET",
    pattern: "/api/memories/:ref/revisions/:revisionId",
    name: "memories.revision",
    handler: (request, context) => revisionDetail(request.params.ref ?? "", request.params.revisionId ?? "", context)
  },
  {
    method: "POST",
    pattern: "/api/memories/:ref/lifecycle",
    name: "memories.lifecycle",
    handler: (request, context) => changeLifecycle(request.params.ref ?? "", request.body, context)
  },
  {
    method: "POST",
    pattern: "/api/memories/:ref/scope",
    name: "memories.scope",
    handler: (request, context) => changeScope(request.params.ref ?? "", request.body, context)
  },
  {
    method: "POST",
    pattern: "/api/memories/:ref/category",
    name: "memories.category",
    handler: (request, context) => changeCategory(request.params.ref ?? "", request.body, context)
  }
];
