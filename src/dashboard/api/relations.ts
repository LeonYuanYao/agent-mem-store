import type { DashboardContext } from "../context.js";
import type { Route } from "../http.js";
import { memorySummary, summaryLookups, type MemorySummary } from "./shared.js";
import { readActiveIndex, readVectors, vectorSetKey } from "./vectors.js";

/**
 * Relationships between active Memories for the 3D palace (`GET /api/map/relations`),
 * all derived from data MemStore already keeps; nothing is written and no model is called:
 *
 * - duplicates: near-identical embeddings that are each other's nearest neighbors;
 * - echoes: the same knowledge in two halls (a Project and Global, or two Projects);
 * - themes: groups of mutual semantic neighbors;
 * - together: Memories automatic retrieval injected into the same user prompt;
 * - hubs: the Memories injected together with the most others;
 * - dormant: Memories never injected since they were written, a while ago.
 *
 * Similarity thresholds are cosine similarities of the retrieval embeddings (multilingual E5,
 * where unrelated texts still score about 0.85), so every semantic rule also asks for mutual
 * nearest-neighbor rank: an absolute threshold alone links texts that share only their form.
 */

export const relationRules = {
  /** Duplicates: at least this similar and within each other's top `duplicateRank` neighbors. */
  duplicateSimilarity: 0.95,
  duplicateRank: 3,
  /** Echoes: different halls, at least this similar, mutual top `echoRank`; not both Human-authored. */
  echoSimilarity: 0.92,
  echoRank: 3,
  /** Themes: connected components of mutual top-`themeRank` neighbors at least this similar. */
  themeSimilarity: 0.925,
  themeRank: 5,
  themeMinimumSize: 3,
  /** Together: injected into the same user prompt at least this many times. */
  togetherMinimum: 2,
  /** Dormant: never injected and written at least this many days ago. */
  dormantDays: 30,
  /** Nearest neighbors returned per Memory, for the selected Memory's links. */
  neighborCount: 5
} as const;

/** Above this many Memories the pairwise pass (n² dot products) is skipped. */
const maximumSemanticMemories = 3_000;
const keptNeighbors = 10;
const themeLimit = 40;
const hubLimit = 8;
const cacheTtlMilliseconds = 12 * 60 * 60 * 1000;

export interface SemanticNode {
  readonly label: string;
  /** `global` or the Project ID. */
  readonly hall: string;
  readonly human: boolean;
}

export interface SimilarPair {
  readonly a: string;
  readonly b: string;
  readonly similarity: number;
}

export interface Theme {
  /** The member most similar to the others, which names the theme. */
  readonly center: string;
  readonly members: readonly string[];
  /** How many halls the members live in. */
  readonly halls: number;
  /** Mean similarity of the members to the center. */
  readonly cohesion: number;
}

export interface SemanticRelations {
  readonly duplicates: readonly SimilarPair[];
  readonly echoes: readonly SimilarPair[];
  readonly themes: readonly Theme[];
  readonly neighbors: Readonly<Record<string, readonly { readonly label: string; readonly similarity: number }[]>>;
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
  readonly dormant: { readonly total: number; readonly labels: readonly string[] };
  readonly neighbors: SemanticRelations["neighbors"];
}

const round = (value: number): number => Math.round(value * 1000) / 1000;
const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

/**
 * The semantic relations of `nodes`, whose vectors are rows of `vectors` (unit length, as the
 * retrieval index stores them). Deterministic; yields to the event loop while it works.
 */
export async function semanticRelations(
  vectors: Float64Array,
  dimensions: number,
  nodes: readonly SemanticNode[]
): Promise<SemanticRelations> {
  const count = nodes.length;
  // Each row keeps its `keptNeighbors` most similar others, most similar first.
  const top: { index: number; similarity: number }[][] = nodes.map(() => []);
  const offer = (row: number, index: number, similarity: number): void => {
    const list = top[row] ?? [];
    if (list.length === keptNeighbors && similarity <= (list.at(-1)?.similarity ?? -Infinity)) return;
    let position = list.length;
    while (position > 0 && (list[position - 1]?.similarity ?? -Infinity) < similarity) position -= 1;
    list.splice(position, 0, { index, similarity });
    if (list.length > keptNeighbors) list.pop();
  };
  const dot = (left: number, right: number): number => {
    let sum = 0;
    const leftBase = left * dimensions;
    const rightBase = right * dimensions;
    for (let column = 0; column < dimensions; column += 1) sum += (vectors[leftBase + column] ?? 0) * (vectors[rightBase + column] ?? 0);
    return sum;
  };
  for (let left = 0; left < count; left += 1) {
    for (let right = left + 1; right < count; right += 1) {
      const similarity = dot(left, right);
      offer(left, right, similarity);
      offer(right, left, similarity);
    }
    if (left % 64 === 63) await yieldToEventLoop();
  }
  const rank = (row: number, index: number): number => (top[row] ?? []).findIndex((entry) => entry.index === index);
  const mutual = (left: number, right: number, within: number): boolean => {
    const leftRank = rank(left, right);
    const rightRank = rank(right, left);
    return leftRank >= 0 && leftRank < within && rightRank >= 0 && rightRank < within;
  };
  const label = (index: number): string => nodes[index]?.label ?? "";

  const duplicates: SimilarPair[] = [];
  const echoes: SimilarPair[] = [];
  const seen = new Set<string>();
  for (let row = 0; row < count; row += 1) {
    for (const { index, similarity } of top[row] ?? []) {
      const key = row < index ? `${String(row)}:${String(index)}` : `${String(index)}:${String(row)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const [a, b] = row < index ? [row, index] : [index, row];
      const pair = { a: label(a), b: label(b), similarity: round(similarity) };
      if (similarity >= relationRules.duplicateSimilarity && mutual(a, b, relationRules.duplicateRank)) {
        duplicates.push(pair);
      } else if (
        similarity >= relationRules.echoSimilarity && nodes[a]?.hall !== nodes[b]?.hall &&
        !(nodes[a]?.human === true && nodes[b]?.human === true) && mutual(a, b, relationRules.echoRank)
      ) {
        echoes.push(pair);
      }
    }
  }
  const bySimilarity = (left: SimilarPair, right: SimilarPair): number =>
    right.similarity - left.similarity || left.a.localeCompare(right.a) || left.b.localeCompare(right.b);
  duplicates.sort(bySimilarity);
  echoes.sort(bySimilarity);

  const parent = nodes.map((_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (parent[root] !== root) root = parent[root] ?? root;
    while (parent[index] !== root) {
      const next = parent[index] ?? root;
      parent[index] = root;
      index = next;
    }
    return root;
  };
  for (let row = 0; row < count; row += 1) {
    for (const { index, similarity } of (top[row] ?? []).slice(0, relationRules.themeRank)) {
      if (similarity < relationRules.themeSimilarity || !mutual(row, index, relationRules.themeRank)) continue;
      const rootRow = find(row);
      const rootIndex = find(index);
      if (rootRow !== rootIndex) parent[Math.max(rootRow, rootIndex)] = Math.min(rootRow, rootIndex);
    }
  }
  const components = new Map<number, number[]>();
  for (let row = 0; row < count; row += 1) {
    const root = find(row);
    const members = components.get(root) ?? [];
    members.push(row);
    components.set(root, members);
  }
  const themes: Theme[] = [];
  for (const members of components.values()) {
    if (members.length < relationRules.themeMinimumSize) continue;
    let center = members[0] ?? 0;
    let best = -Infinity;
    for (const candidate of members) {
      let total = 0;
      for (const other of members) if (other !== candidate) total += dot(candidate, other);
      if (total > best) {
        best = total;
        center = candidate;
      }
    }
    themes.push({
      center: label(center),
      members: [center, ...members.filter((member) => member !== center)].map(label),
      halls: new Set(members.map((member) => nodes[member]?.hall)).size,
      cohesion: round(best / (members.length - 1))
    });
  }
  themes.sort((left, right) => right.members.length - left.members.length || right.cohesion - left.cohesion || left.center.localeCompare(right.center));

  const neighbors: Record<string, { label: string; similarity: number }[]> = {};
  for (let row = 0; row < count; row += 1) {
    neighbors[label(row)] = (top[row] ?? []).slice(0, relationRules.neighborCount)
      .map((entry) => ({ label: label(entry.index), similarity: round(entry.similarity) }));
  }
  return { duplicates, echoes, themes: themes.slice(0, themeLimit), neighbors };
}

const emptySemantic: SemanticRelations = { duplicates: [], echoes: [], themes: [], neighbors: {} };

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
  if (index === undefined) return { indexRevisionId: null, unavailable: "no_active_index", relations: emptySemantic };
  const documents = index.documents.filter((document) => active.has(document.memoryId));
  if (documents.length === 0) return { indexRevisionId: index.indexRevisionId, unavailable: "no_indexed_memories", relations: emptySemantic };
  if (documents.length > maximumSemanticMemories) {
    return { indexRevisionId: index.indexRevisionId, unavailable: "too_many_memories", relations: emptySemantic };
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
    return { indexRevisionId: index.indexRevisionId, unavailable: "index_files_unreadable", relations: emptySemantic };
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

/** Memories never injected and written at least `dormantDays` ago, oldest first. */
export function dormantOf(
  active: ReadonlyMap<string, Pick<MemorySummary, "label" | "createdAt" | "ref" | "injections">>,
  now: string
): RelationsResult["dormant"] {
  const cutoff = Date.parse(now) - relationRules.dormantDays * 86_400_000;
  const labels = [...active.values()]
    .filter((memory) => memory.injections.count === 0 && memory.createdAt !== null && Date.parse(memory.createdAt) <= cutoff)
    .sort((left, right) => (left.createdAt ?? "").localeCompare(right.createdAt ?? "") || (left.ref ?? 0) - (right.ref ?? 0))
    .map((memory) => memory.label);
  return { total: labels.length, labels };
}

async function relations(context: DashboardContext): Promise<RelationsResult> {
  const [records, lookups] = await Promise.all([context.store.all(), summaryLookups(context)]);
  const active = new Map<string, MemorySummary>();
  for (const record of records) if (record.lifecycle === "active") active.set(record.id, memorySummary(record, lookups));
  const [semantic, together] = await Promise.all([semanticPart(context, active), injectedTogether(context, active)]);
  return {
    rules: relationRules,
    indexRevisionId: semantic.indexRevisionId,
    semanticUnavailable: semantic.unavailable,
    duplicates: semantic.relations.duplicates,
    echoes: semantic.relations.echoes,
    themes: semantic.relations.themes,
    together,
    hubs: hubsOf(together),
    dormant: dormantOf(active, context.now()),
    neighbors: semantic.relations.neighbors
  };
}

export const routes: readonly Route[] = [
  {
    method: "GET",
    pattern: "/api/map/relations",
    name: "map.relations",
    handler: (_request, context) => context.cached("map.relations", 30_000, () => relations(context))
  }
];
