import { z } from "zod";

import { readDreamingConfiguration } from "../../dreaming/config.js";
import { readMergeSuggestions } from "../../dreaming/merges.js";
import {
  emptySemanticRelations,
  maximumSemanticMemories,
  semanticRelations,
  semanticRules,
  type SemanticRelations,
  type SimilarPair,
  type Theme
} from "../../quality/relations.js";
import type { DashboardContext } from "../context.js";
import { HttpError, type Route } from "../http.js";
import {
  clearRelationDismissals,
  dismissibleKinds,
  dismissRelation,
  pairKey,
  readRelationDismissals
} from "../relation-dismissals.js";
import { isAutomaticMergeEnabled, resolveOpenMerges, type MergeAutoState } from "./inbox.js";
import { memorySummary, summaryLookups, type MemorySummary } from "./shared.js";
import { readActiveIndex, readVectors, vectorSetKey } from "./vectors.js";

/**
 * Relationships between active Memories for the 3D palace (`GET /api/map/relations`), all
 * derived from data MemStore already keeps; no model is called (ADR-0199):
 *
 * - the semantic ones (similar pairs, echoes, themes, neighbors) from the retrieval index's
 *   vectors, computed in [quality/relations.ts](../../quality/relations.ts);
 * - together: Memories automatic retrieval injected into the same user prompt;
 * - hubs: the Memories injected together with the most others;
 * - dormant: Memories never injected since they were written, a while ago, split by whether
 *   retrieval ever offered them (ADR-0200).
 *
 * Pairs the user marked as not the same knowledge are left out (ADR-0200).
 */

export const relationRules = {
  ...semanticRules,
  /** Together: injected into the same user prompt at least this many times. */
  togetherMinimum: 2,
  /** Dormant: never injected and written at least this many days ago. */
  dormantDays: 30
} as const;

export { semanticRelations, type SemanticNode } from "../../quality/relations.js";

const hubLimit = 8;
const cacheTtlMilliseconds = 12 * 60 * 60 * 1000;

/** How often user-prompt retrieval offered a Memory and left it out. */
export interface Omissions {
  /** Jev scored it below its threshold. */
  readonly jevRejected: number;
  /** Local ranking or the budget left it out before or besides Jev. */
  readonly otherOmitted: number;
}

export interface Dormant {
  readonly total: number;
  /** Never among the candidates of any user prompt, oldest first. */
  readonly unseen: readonly string[];
  /** Among the candidates but never selected, most often offered first. */
  readonly passedOver: readonly ({ readonly label: string } & Omissions)[];
}

export interface MergeMembership {
  readonly id: string;
  readonly title: string;
  readonly auto: MergeAutoState;
}

export interface RelationsResult {
  readonly rules: typeof relationRules;
  readonly indexRevisionId: string | null;
  /** Why the semantic relations are missing, when they are. */
  readonly semanticUnavailable: "no_active_index" | "index_files_unreadable" | "no_indexed_memories" | "too_many_memories" | null;
  readonly duplicates: readonly SimilarPair[];
  readonly echoes: readonly SimilarPair[];
  readonly themes: readonly Theme[];
  readonly together: readonly { readonly a: string; readonly b: string; readonly count: number; readonly crossHall: boolean }[];
  readonly hubs: readonly { readonly label: string; readonly partners: number; readonly count: number }[];
  readonly dormant: Dormant;
  readonly neighbors: SemanticRelations["neighbors"];
  /** Pairs filtered out of each current bucket by dismissals (counted under current bucketing, ADR-0208). */
  readonly hidden: { readonly duplicates: number; readonly echoes: number };
  /** Total entries stored in the dismissals file (matches what restore clears). */
  readonly dismissedPairs: number;
  /** Active Memories that are `members` (not `others`) of an open merge suggestion (ADR-0208). */
  readonly mergeMembership: Readonly<Record<string, MergeMembership>>;
}

/** Semantic relations depend only on the index revision and the Memories in it; they survive the cache clear after writes. */
const semanticCache = new WeakMap<DashboardContext, { readonly key: string; readonly expiresAt: number; readonly value: Promise<SemanticRelations> }>();

function hallOf(memory: MemorySummary): string {
  return memory.scope.kind === "global" || memory.scope.projectId === null ? "global" : memory.scope.projectId;
}

async function semanticPart(
  context: DashboardContext,
  active: ReadonlyMap<string, MemorySummary>
): Promise<{ readonly indexRevisionId: string | null; readonly unavailable: RelationsResult["semanticUnavailable"]; readonly relations: SemanticRelations }> {
  const index = await readActiveIndex(context);
  if (index === undefined) return { indexRevisionId: null, unavailable: "no_active_index", relations: emptySemanticRelations };
  const documents = index.documents.filter((document) => active.has(document.memoryId));
  if (documents.length === 0) return { indexRevisionId: index.indexRevisionId, unavailable: "no_indexed_memories", relations: emptySemanticRelations };
  if (documents.length > maximumSemanticMemories) {
    return { indexRevisionId: index.indexRevisionId, unavailable: "too_many_memories", relations: emptySemanticRelations };
  }
  const nodes = documents.map((document) => {
    const memory = active.get(document.memoryId);
    return { label: memory?.label ?? document.memoryId, hall: memory === undefined ? "global" : hallOf(memory), human: memory?.authority === "human_authored" };
  });
  // Labels and halls are part of the result, so they are part of the key.
  const key = vectorSetKey(index.indexRevisionId, documents.map((document, row) =>
    `${document.memoryId}\t${nodes[row]?.label ?? ""}\t${nodes[row]?.hall ?? ""}\t${String(nodes[row]?.human)}`));
  const hit = semanticCache.get(context);
  let value: Promise<SemanticRelations>;
  if (hit !== undefined && hit.key === key && hit.expiresAt > Date.now()) {
    value = hit.value;
  } else {
    value = readVectors(index, documents).then((vectors) => semanticRelations(vectors, index.dimensions, nodes));
    semanticCache.set(context, { key, expiresAt: Date.now() + cacheTtlMilliseconds, value });
    value.catch(() => { if (semanticCache.get(context)?.value === value) semanticCache.delete(context); });
  }
  try {
    return { indexRevisionId: index.indexRevisionId, unavailable: null, relations: await value };
  } catch {
    return { indexRevisionId: index.indexRevisionId, unavailable: "index_files_unreadable", relations: emptySemanticRelations };
  }
}

/** Pairs of active Memories injected into the same user prompt, with how often. */
async function injectedTogether(
  context: DashboardContext,
  active: ReadonlyMap<string, MemorySummary>
): Promise<RelationsResult["together"]> {
  const rows = await context.read((database) => database.prepare(
    `SELECT left_item.memory_id AS a, right_item.memory_id AS b, COUNT(*) AS count
     FROM retrieval_receipts AS receipt
     JOIN retrieval_receipt_items AS left_item ON left_item.receipt_id = receipt.receipt_id AND left_item.outcome = 'selected'
     JOIN retrieval_receipt_items AS right_item ON right_item.receipt_id = receipt.receipt_id AND right_item.outcome = 'selected'
       AND left_item.memory_id < right_item.memory_id
     WHERE receipt.caller_kind = 'user_prompt'
     GROUP BY left_item.memory_id, right_item.memory_id
     HAVING COUNT(*) >= ?`
  ).all(relationRules.togetherMinimum));
  const pairs: { a: string; b: string; count: number; crossHall: boolean }[] = [];
  for (const row of rows) {
    const left = active.get(String(row.a));
    const right = active.get(String(row.b));
    if (left === undefined || right === undefined) continue;
    pairs.push({ a: left.label, b: right.label, count: Number(row.count), crossHall: hallOf(left) !== hallOf(right) });
  }
  return pairs.sort((left, right) => right.count - left.count || left.a.localeCompare(right.a) || left.b.localeCompare(right.b));
}

/** Memories injected together with at least two others, most partners first. */
export function hubsOf(together: RelationsResult["together"]): RelationsResult["hubs"] {
  const degree = new Map<string, { label: string; partners: number; count: number }>();
  for (const pair of together) {
    for (const label of [pair.a, pair.b]) {
      const entry = degree.get(label) ?? { label, partners: 0, count: 0 };
      entry.partners += 1;
      entry.count += pair.count;
      degree.set(label, entry);
    }
  }
  return [...degree.values()]
    .filter((entry) => entry.partners >= 2)
    .sort((left, right) => right.partners - left.partners || right.count - left.count || left.label.localeCompare(right.label))
    .slice(0, hubLimit);
}

type DormantCandidate = Pick<MemorySummary, "label" | "createdAt" | "ref" | "injections">;

/** Memories never injected and written at least `dormantDays` ago, keyed like `active`, oldest first. */
export function dormantIds(active: ReadonlyMap<string, DormantCandidate>, now: string): string[] {
  const cutoff = Date.parse(now) - relationRules.dormantDays * 86_400_000;
  return [...active.entries()]
    .filter(([, memory]) => memory.injections.count === 0 && memory.createdAt !== null && Date.parse(memory.createdAt) <= cutoff)
    .sort(([, left], [, right]) => (left.createdAt ?? "").localeCompare(right.createdAt ?? "") || (left.ref ?? 0) - (right.ref ?? 0))
    .map(([id]) => id);
}

/**
 * Dormant Memories split by whether user-prompt retrieval ever offered them: one never offered
 * may be worded so that no prompt finds it; one offered and always left out was judged
 * irrelevant every time, which says more about its value (or about Jev) than about its wording.
 */
export function dormantOf(
  active: ReadonlyMap<string, DormantCandidate>,
  now: string,
  omissions: ReadonlyMap<string, Omissions>
): Dormant {
  const ids = dormantIds(active, now);
  const unseen: string[] = [];
  const passedOver: ({ label: string } & Omissions)[] = [];
  for (const id of ids) {
    const label = active.get(id)?.label ?? id;
    const omitted = omissions.get(id);
    if (omitted === undefined || omitted.jevRejected + omitted.otherOmitted === 0) unseen.push(label);
    else passedOver.push({ label, ...omitted });
  }
  passedOver.sort((left, right) => right.jevRejected + right.otherOmitted - (left.jevRejected + left.otherOmitted) || left.label.localeCompare(right.label));
  return { total: ids.length, unseen, passedOver };
}

/** How often user-prompt retrieval offered each of `memoryIds` and left it out. */
async function omissionsOf(context: DashboardContext, memoryIds: readonly string[]): Promise<Map<string, Omissions>> {
  if (memoryIds.length === 0) return new Map();
  const rows = await context.read((database) => database.prepare(
    `SELECT item.memory_id AS memory_id,
            SUM(CASE WHEN item.omission_reason = 'jev_below_threshold' THEN 1 ELSE 0 END) AS jev,
            SUM(CASE WHEN item.omission_reason = 'jev_below_threshold' THEN 0 ELSE 1 END) AS other
     FROM retrieval_receipt_items AS item
     JOIN retrieval_receipts AS receipt ON receipt.receipt_id = item.receipt_id
     WHERE receipt.caller_kind = 'user_prompt' AND item.outcome = 'omitted'
       AND item.memory_id IN (SELECT value FROM json_each(?))
     GROUP BY item.memory_id`
  ).all(JSON.stringify(memoryIds)));
  return new Map(rows.map((row) => [String(row.memory_id), { jevRejected: Number(row.jev), otherOmitted: Number(row.other) }]));
}

async function relations(context: DashboardContext): Promise<RelationsResult> {
  const [records, lookups, dismissals, mergeState, dreaming] = await Promise.all([
    context.store.all(),
    summaryLookups(context),
    readRelationDismissals(context.runtimeRoot),
    readMergeSuggestions(context.runtimeRoot),
    readDreamingConfiguration(context.runtimeRoot).catch(() => undefined)
  ]);
  const active = new Map<string, MemorySummary>();
  for (const record of records) if (record.lifecycle === "active") active.set(record.id, memorySummary(record, lookups));
  const idOf = new Map([...active.entries()].map(([id, memory]) => [memory.label, id]));
  const kept = (pair: SimilarPair): boolean =>
    dismissals.pairs[pairKey(idOf.get(pair.a) ?? pair.a, idOf.get(pair.b) ?? pair.b)] === undefined;
  const [semantic, together, omissions] = await Promise.all([
    semanticPart(context, active),
    injectedTogether(context, active),
    omissionsOf(context, dormantIds(active, context.now()))
  ]);
  const duplicates = semantic.relations.duplicates.filter(kept);
  const echoes = semantic.relations.echoes.filter(kept);
  const hidden = {
    duplicates: semantic.relations.duplicates.length - duplicates.length,
    echoes: semantic.relations.echoes.length - echoes.length
  };
  const mergeMembership: Record<string, MergeMembership> = {};
  for (const entry of resolveOpenMerges(mergeState, records, isAutomaticMergeEnabled(dreaming))) {
    for (const member of entry.members) {
      if (member.lifecycle !== "active" || mergeMembership[member.label] !== undefined) continue;
      mergeMembership[member.label] = { id: entry.suggestion.id, title: entry.suggestion.title, auto: entry.auto };
    }
  }
  return {
    rules: relationRules,
    indexRevisionId: semantic.indexRevisionId,
    semanticUnavailable: semantic.unavailable,
    duplicates,
    echoes,
    themes: semantic.relations.themes,
    together,
    hubs: hubsOf(together),
    dormant: dormantOf(active, context.now(), omissions),
    neighbors: semantic.relations.neighbors,
    hidden,
    dismissedPairs: Object.keys(dismissals.pairs).length,
    mergeMembership
  };
}

const dismissBodySchema = z.object({
  a: z.string().min(1).max(64),
  b: z.string().min(1).max(64),
  kind: z.enum(dismissibleKinds),
  apply: z.boolean()
}).strict();

const applyBodySchema = z.object({ apply: z.boolean() }).strict();

export const routes: readonly Route[] = [
  {
    method: "GET",
    pattern: "/api/map/relations",
    name: "map.relations",
    handler: (_request, context) => context.cached("map.relations", 30_000, () => relations(context))
  },
  {
    method: "POST",
    pattern: "/api/map/relations/dismiss",
    name: "map.relations.dismiss",
    handler: async (request, context) => {
      const body = dismissBodySchema.parse(request.body);
      const [left, right] = await Promise.all([context.store.get(body.a), context.store.get(body.b)]);
      if (left.id === right.id) throw new HttpError(400, "invalid_request", "A pair needs two different Memories.");
      if (body.apply) {
        const dismissed = await dismissRelation({ runtimeRoot: context.runtimeRoot, left: left.id, right: right.id, kind: body.kind, now: context.now() });
        return { dryRun: false, a: left.label, b: right.label, kind: body.kind, dismissed };
      }
      const state = await readRelationDismissals(context.runtimeRoot);
      const already = state.pairs[pairKey(left.id, right.id)] !== undefined;
      return {
        dryRun: true, a: left.label, b: right.label, kind: body.kind, alreadyDismissed: already,
        effect: already ? "This pair is already hidden; nothing changes."
          : "The pair is no longer shown as similar or as an echo. Neither Memory changes."
      };
    }
  },
  {
    method: "POST",
    pattern: "/api/map/relations/restore",
    name: "map.relations.restore",
    handler: async (request, context) => {
      const body = applyBodySchema.parse(request.body);
      if (body.apply) return { dryRun: false, restored: await clearRelationDismissals(context.runtimeRoot) };
      return { dryRun: true, hidden: Object.keys((await readRelationDismissals(context.runtimeRoot)).pairs).length };
    }
  }
];
