import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { memoryCategoryPrecedence } from "../../memories/categories.js";
import type { DashboardContext } from "../context.js";
import type { Route } from "../http.js";
import { memorySummary, summaryLookups, type MemorySummary } from "./shared.js";

// ---------- Floor plan ----------

interface FloorplanMemory {
  readonly label: string;
  readonly category: string;
  readonly authority: MemorySummary["authority"];
  readonly title: string;
  /** Compact text clipped to 120 characters; empty for private Memories. */
  readonly text: string;
  readonly injections: number;
  readonly sensitivity: MemorySummary["sensitivity"];
}

export interface FloorplanRoom {
  /** `global`, or the Project ID. */
  readonly id: string;
  readonly name: string;
  readonly kind: "global" | "project";
  readonly total: number;
  readonly human: number;
  readonly categories: Readonly<Record<string, number>>;
  readonly memories: readonly FloorplanMemory[];
}

const textLimit = 120;
const categoryOrder = new Map<string, number>(memoryCategoryPrecedence.map((category, index) => [category, index]));

function clip(text: string): string {
  const compact = text.replace(/\s+/gu, " ").trim();
  return compact.length > textLimit ? `${compact.slice(0, textLimit - 1)}…` : compact;
}

/** The first non-empty line without Markdown markers, shortened to 60 characters. */
function excerptOf(text: string): string {
  const first = text.split("\n").map((line) => line.replace(/^[#>*\-\s]+/u, "").trim()).find((line) => line !== "") ?? "";
  return first.length > 60 ? `${first.slice(0, 59)}…` : first;
}

/** Tiles read as floor paving: grouped by category, Human-authored first within each, oldest first. */
function tileOrder(left: MemorySummary, right: MemorySummary): number {
  const leftCategory = categoryOrder.get(left.category ?? "") ?? categoryOrder.size;
  const rightCategory = categoryOrder.get(right.category ?? "") ?? categoryOrder.size;
  if (leftCategory !== rightCategory) return leftCategory - rightCategory;
  if (left.authority !== right.authority) return left.authority === "human_authored" ? -1 : 1;
  return (left.ref ?? Number.MAX_SAFE_INTEGER) - (right.ref ?? Number.MAX_SAFE_INTEGER);
}

async function floorplan(context: DashboardContext): Promise<{ readonly rooms: readonly FloorplanRoom[] }> {
  const [records, lookups] = await Promise.all([context.store.all(), summaryLookups(context)]);
  const groups = new Map<string, MemorySummary[]>();
  for (const record of records) {
    if (record.lifecycle !== "active") continue;
    const key = record.scope.kind === "global" || record.scope.projectId === null ? "global" : record.scope.projectId;
    const list = groups.get(key) ?? [];
    list.push(memorySummary(record, lookups));
    groups.set(key, list);
  }
  const rooms: FloorplanRoom[] = [...groups.entries()].map(([id, memories]) => {
    const categories: Record<string, number> = {};
    for (const memory of memories) {
      const category = memory.category ?? "unknown";
      categories[category] = (categories[category] ?? 0) + 1;
    }
    const global = id === "global";
    return {
      id,
      name: global ? "全局" : memories[0]?.scope.projectName ?? id,
      kind: global ? "global" : "project",
      total: memories.length,
      human: memories.filter((memory) => memory.authority === "human_authored").length,
      categories,
      memories: [...memories].sort(tileOrder).map((memory) => ({
        label: memory.label,
        category: memory.category ?? "unknown",
        authority: memory.authority,
        title: memory.title,
        text: memory.sensitivity === "private" ? "" : clip(memory.text),
        injections: memory.injections.count,
        sensitivity: memory.sensitivity
      }))
    };
  });
  rooms.sort((left, right) => {
    if (left.kind !== right.kind) return left.kind === "global" ? -1 : 1;
    return right.total - left.total || left.name.localeCompare(right.name);
  });
  return { rooms };
}

// ---------- Semantic star map ----------

interface SemanticPoint {
  readonly label: string;
  readonly x: number;
  readonly y: number;
  readonly category: string;
  readonly scopeKind: "global" | "project";
  readonly projectId: string | null;
  readonly projectName: string;
  readonly authority: MemorySummary["authority"];
  readonly title: string;
  /** First line of the compact text, for Memories without a title; empty for private ones. */
  readonly excerpt: string;
  readonly sensitivity: MemorySummary["sensitivity"];
  readonly injections: number;
}

export interface SemanticResult {
  readonly indexRevisionId: string | null;
  readonly method: "tsne" | "pca" | null;
  readonly points: readonly SemanticPoint[];
  readonly projects: readonly { readonly id: string; readonly name: string; readonly count: number }[];
  readonly reason?: "no_active_index" | "index_files_unreadable" | "no_indexed_memories";
  /** How long the layout took when it was computed (it is cached per index revision). */
  readonly elapsedMs?: number;
}

interface Layout {
  readonly method: "tsne" | "pca";
  /** Memory ID → normalized coordinates in 0..1. */
  readonly coordinates: ReadonlyMap<string, readonly [number, number]>;
  readonly elapsedMs: number;
}

const activeIndexSchema = z.object({
  index_revision_id: z.string(),
  directory_path: z.string(),
  dimensions: z.number().int().positive()
});

const documentRowSchema = z.object({
  memory_id: z.string(),
  vector_ordinal: z.number().int().nonnegative()
});

/** t-SNE cost grows with n²; beyond this the map falls back to PCA. */
// Exact t-SNE is quadratic and runs on the server's event loop: about 0.8 s for 613 points, so
// about 3 s at this cap; larger corpora fall back to PCA.
const maximumTsnePoints = 1_200;
const layoutTtlMilliseconds = 12 * 60 * 60 * 1000;
/**
 * Layouts depend only on the immutable vectors of one index revision and the set of
 * Memories shown, so they survive the cache clear that follows every write.
 */
const layoutCache = new WeakMap<DashboardContext, Map<string, { readonly expiresAt: number; readonly value: Promise<Layout> }>>();

function cachedLayout(context: DashboardContext, key: string, compute: () => Promise<Layout>): Promise<Layout> {
  let entries = layoutCache.get(context);
  if (entries === undefined) {
    entries = new Map();
    layoutCache.set(context, entries);
  }
  const hit = entries.get(key);
  if (hit !== undefined && hit.expiresAt > Date.now()) return hit.value;
  entries.clear();
  const value = compute();
  entries.set(key, { expiresAt: Date.now() + layoutTtlMilliseconds, value });
  value.catch(() => entries.delete(key));
  return value;
}

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

/** Top two principal components by power iteration on the centered data (deterministic start). */
function principalComponents(data: Float64Array, count: number, dimensions: number): Float64Array {
  const mean = new Float64Array(dimensions);
  for (let row = 0; row < count; row += 1) {
    for (let column = 0; column < dimensions; column += 1) mean[column] = (mean[column] ?? 0) + (data[row * dimensions + column] ?? 0) / count;
  }
  const centered = new Float64Array(count * dimensions);
  for (let row = 0; row < count; row += 1) {
    for (let column = 0; column < dimensions; column += 1) {
      centered[row * dimensions + column] = (data[row * dimensions + column] ?? 0) - (mean[column] ?? 0);
    }
  }
  const components: Float64Array[] = [];
  const projection = new Float64Array(count);
  for (let component = 0; component < 2; component += 1) {
    let vector = new Float64Array(dimensions).map((_, index) => 1 + ((index * 7 + component * 3) % 11) / 10);
    for (let iteration = 0; iteration < 120; iteration += 1) {
      for (const previous of components) {
        let overlap = 0;
        for (let index = 0; index < dimensions; index += 1) overlap += (vector[index] ?? 0) * (previous[index] ?? 0);
        for (let index = 0; index < dimensions; index += 1) vector[index] = (vector[index] ?? 0) - overlap * (previous[index] ?? 0);
      }
      let norm = Math.hypot(...vector);
      if (norm === 0) break;
      for (let index = 0; index < dimensions; index += 1) vector[index] = (vector[index] ?? 0) / norm;
      for (let row = 0; row < count; row += 1) {
        let sum = 0;
        for (let column = 0; column < dimensions; column += 1) sum += (centered[row * dimensions + column] ?? 0) * (vector[column] ?? 0);
        projection[row] = sum;
      }
      const next = new Float64Array(dimensions);
      for (let row = 0; row < count; row += 1) {
        const weight = projection[row] ?? 0;
        for (let column = 0; column < dimensions; column += 1) next[column] = (next[column] ?? 0) + weight * (centered[row * dimensions + column] ?? 0);
      }
      norm = Math.hypot(...next);
      if (norm === 0) break;
      vector = next.map((value) => value / norm);
    }
    // Fix the sign so the layout does not flip between runs on equal data.
    let largest = 0;
    for (const value of vector) if (Math.abs(value) > Math.abs(largest)) largest = value;
    if (largest < 0) vector = vector.map((value) => -value);
    components.push(vector);
  }
  const output = new Float64Array(count * 2);
  for (let row = 0; row < count; row += 1) {
    for (let component = 0; component < 2; component += 1) {
      let sum = 0;
      const vector = components[component] ?? new Float64Array(dimensions);
      for (let column = 0; column < dimensions; column += 1) sum += (centered[row * dimensions + column] ?? 0) * (vector[column] ?? 0);
      output[row * 2 + component] = sum;
    }
  }
  return output;
}

/** Joint probabilities P (symmetric, row-major n×n) calibrated to `perplexity`. */
function affinities(data: Float64Array, count: number, dimensions: number, perplexity: number): Float64Array {
  const distances = new Float64Array(count * count);
  const norms = new Float64Array(count);
  for (let row = 0; row < count; row += 1) {
    let sum = 0;
    for (let column = 0; column < dimensions; column += 1) sum += (data[row * dimensions + column] ?? 0) ** 2;
    norms[row] = sum;
  }
  for (let left = 0; left < count; left += 1) {
    for (let right = left + 1; right < count; right += 1) {
      let dot = 0;
      const leftBase = left * dimensions;
      const rightBase = right * dimensions;
      for (let column = 0; column < dimensions; column += 1) dot += (data[leftBase + column] ?? 0) * (data[rightBase + column] ?? 0);
      const distance = Math.max(0, (norms[left] ?? 0) + (norms[right] ?? 0) - 2 * dot);
      distances[left * count + right] = distance;
      distances[right * count + left] = distance;
    }
  }
  const conditional = new Float64Array(count * count);
  const target = Math.log(perplexity);
  for (let row = 0; row < count; row += 1) {
    let beta = 1;
    let low = -Infinity;
    let high = Infinity;
    const base = row * count;
    let minimum = Infinity;
    for (let column = 0; column < count; column += 1) {
      if (column !== row) minimum = Math.min(minimum, distances[base + column] ?? 0);
    }
    for (let attempt = 0; attempt < 64; attempt += 1) {
      let sum = 0;
      let weighted = 0;
      for (let column = 0; column < count; column += 1) {
        if (column === row) continue;
        const shifted = (distances[base + column] ?? 0) - minimum;
        const value = Math.exp(-shifted * beta);
        conditional[base + column] = value;
        sum += value;
        weighted += shifted * value;
      }
      const entropy = Math.log(sum) + (beta * weighted) / sum;
      for (let column = 0; column < count; column += 1) conditional[base + column] = (conditional[base + column] ?? 0) / sum;
      const difference = entropy - target;
      if (Math.abs(difference) < 1e-5) break;
      if (difference > 0) {
        low = beta;
        beta = high === Infinity ? beta * 2 : (beta + high) / 2;
      } else {
        high = beta;
        beta = low === -Infinity ? beta / 2 : (beta + low) / 2;
      }
    }
    conditional[base + row] = 0;
  }
  const joint = new Float64Array(count * count);
  for (let left = 0; left < count; left += 1) {
    for (let right = left + 1; right < count; right += 1) {
      const value = Math.max(1e-12, ((conditional[left * count + right] ?? 0) + (conditional[right * count + left] ?? 0)) / (2 * count));
      joint[left * count + right] = value;
      joint[right * count + left] = value;
    }
  }
  return joint;
}

/**
 * Exact t-SNE (van der Maaten 2008) with PCA initialization, early exaggeration,
 * momentum and adaptive gains. Deterministic: no random numbers are drawn.
 */
async function tsne(data: Float64Array, count: number, dimensions: number): Promise<Float64Array> {
  const perplexity = Math.max(2, Math.min(25, Math.floor((count - 1) / 3)));
  const joint = affinities(data, count, dimensions, perplexity);
  const embedding = principalComponents(data, count, dimensions);
  let spread = 0;
  for (let row = 0; row < count; row += 1) spread += (embedding[row * 2] ?? 0) ** 2;
  spread = Math.sqrt(spread / count) || 1;
  for (let index = 0; index < embedding.length; index += 1) embedding[index] = ((embedding[index] ?? 0) / spread) * 1e-4;

  const iterations = 500;
  const exaggerationIterations = 125;
  const learningRate = Math.max(200, count / 12);
  const update = new Float64Array(count * 2);
  const gains = new Float64Array(count * 2).fill(1);
  const gradient = new Float64Array(count * 2);
  const kernel = new Float64Array(count * count);
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const exaggeration = iteration < exaggerationIterations ? 12 : 1;
    const momentum = iteration < exaggerationIterations ? 0.5 : 0.8;
    let normalizer = 0;
    for (let left = 0; left < count; left += 1) {
      const leftX = embedding[left * 2] ?? 0;
      const leftY = embedding[left * 2 + 1] ?? 0;
      for (let right = left + 1; right < count; right += 1) {
        const dx = leftX - (embedding[right * 2] ?? 0);
        const dy = leftY - (embedding[right * 2 + 1] ?? 0);
        const value = 1 / (1 + dx * dx + dy * dy);
        kernel[left * count + right] = value;
        normalizer += 2 * value;
      }
    }
    gradient.fill(0);
    for (let left = 0; left < count; left += 1) {
      const leftX = embedding[left * 2] ?? 0;
      const leftY = embedding[left * 2 + 1] ?? 0;
      for (let right = left + 1; right < count; right += 1) {
        const value = kernel[left * count + right] ?? 0;
        const force = (exaggeration * (joint[left * count + right] ?? 0) - value / normalizer) * value;
        const dx = leftX - (embedding[right * 2] ?? 0);
        const dy = leftY - (embedding[right * 2 + 1] ?? 0);
        gradient[left * 2] = (gradient[left * 2] ?? 0) + 4 * force * dx;
        gradient[left * 2 + 1] = (gradient[left * 2 + 1] ?? 0) + 4 * force * dy;
        gradient[right * 2] = (gradient[right * 2] ?? 0) - 4 * force * dx;
        gradient[right * 2 + 1] = (gradient[right * 2 + 1] ?? 0) - 4 * force * dy;
      }
    }
    let meanX = 0;
    let meanY = 0;
    for (let index = 0; index < count * 2; index += 1) {
      const step = gradient[index] ?? 0;
      const previous = update[index] ?? 0;
      const gain = Math.sign(step) !== Math.sign(previous) ? (gains[index] ?? 1) + 0.2 : (gains[index] ?? 1) * 0.8;
      gains[index] = Math.max(0.01, gain);
      const next = momentum * previous - learningRate * (gains[index] ?? 1) * step;
      update[index] = next;
      embedding[index] = (embedding[index] ?? 0) + next;
      if (index % 2 === 0) meanX += embedding[index] ?? 0;
      else meanY += embedding[index] ?? 0;
    }
    meanX /= count;
    meanY /= count;
    for (let row = 0; row < count; row += 1) {
      embedding[row * 2] = (embedding[row * 2] ?? 0) - meanX;
      embedding[row * 2 + 1] = (embedding[row * 2 + 1] ?? 0) - meanY;
    }
    if (iteration % 50 === 49) await yieldToEventLoop();
  }
  return embedding;
}

/** Scales coordinates uniformly into 0..1 (aspect ratio kept, the shorter axis centered). */
function normalize(embedding: Float64Array, count: number): [number, number][] {
  let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity;
  for (let row = 0; row < count; row += 1) {
    const x = embedding[row * 2] ?? 0;
    const y = embedding[row * 2 + 1] ?? 0;
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  const range = Math.max(maxX - minX, maxY - minY) || 1;
  const offsetX = (1 - (maxX - minX) / range) / 2;
  const offsetY = (1 - (maxY - minY) / range) / 2;
  const round = (value: number): number => Math.min(1, Math.max(0, Math.round(value * 1e6) / 1e6));
  return Array.from({ length: count }, (_, row) => [
    round(offsetX + ((embedding[row * 2] ?? 0) - minX) / range),
    round(offsetY + ((embedding[row * 2 + 1] ?? 0) - minY) / range)
  ]);
}

async function computeLayout(vectors: Float64Array, memoryIds: readonly string[], dimensions: number): Promise<Layout> {
  const started = performance.now();
  const count = memoryIds.length;
  let method: Layout["method"] = "tsne";
  let embedding: Float64Array | undefined;
  if (count >= 5 && count <= maximumTsnePoints) {
    const result = await tsne(vectors, count, dimensions);
    if (result.every((value) => Number.isFinite(value))) embedding = result;
  }
  if (embedding === undefined) {
    method = "pca";
    embedding = count === 1 ? new Float64Array([0, 0]) : principalComponents(vectors, count, dimensions);
  }
  const normalized = normalize(embedding, count);
  const coordinates = new Map<string, readonly [number, number]>();
  memoryIds.forEach((memoryId, index) => coordinates.set(memoryId, normalized[index] ?? [0.5, 0.5]));
  return { method, coordinates, elapsedMs: Math.round(performance.now() - started) };
}

async function semantic(context: DashboardContext): Promise<SemanticResult> {
  const index = await context.read((database) => {
    const active = database.prepare(
      `SELECT revision.index_revision_id, revision.directory_path, revision.dimensions
       FROM active_retrieval_index AS active
       JOIN retrieval_index_revisions AS revision ON revision.index_revision_id = active.index_revision_id
       WHERE active.singleton = 1 AND revision.state = 'complete'`
    ).get();
    if (active === undefined) return undefined;
    const parsed = activeIndexSchema.parse(active);
    const documents = database.prepare(
      "SELECT memory_id, vector_ordinal FROM retrieval_documents WHERE index_revision_id = ? ORDER BY vector_ordinal"
    ).all(parsed.index_revision_id).map((row) => documentRowSchema.parse(row));
    return { ...parsed, documents };
  });
  if (index === undefined) return { indexRevisionId: null, method: null, points: [], projects: [], reason: "no_active_index" };

  const [records, lookups] = await Promise.all([context.store.all(), summaryLookups(context)]);
  const activeRecords = new Map(records.filter((record) => record.lifecycle === "active").map((record) => [record.id, record]));
  const documents = index.documents.filter((document) => activeRecords.has(document.memory_id));
  if (documents.length === 0) {
    return { indexRevisionId: index.index_revision_id, method: null, points: [], projects: [], reason: "no_indexed_memories" };
  }
  const memoryIds = documents.map((document) => document.memory_id);
  const key = `${index.index_revision_id}:${createHash("sha256").update(memoryIds.join("\n")).digest("hex")}`;
  let layout: Layout;
  try {
    layout = await cachedLayout(context, key, async () => {
      const bytes = await readFile(join(index.directory_path, "vectors.f32"));
      const dimensions = index.dimensions;
      const vectors = new Float64Array(documents.length * dimensions);
      documents.forEach((document, row) => {
        const offset = document.vector_ordinal * dimensions * 4;
        if (offset + dimensions * 4 > bytes.byteLength) throw new Error("Vector file is shorter than the index documents.");
        for (let column = 0; column < dimensions; column += 1) {
          vectors[row * dimensions + column] = bytes.readFloatLE(offset + column * 4);
        }
      });
      return computeLayout(vectors, memoryIds, dimensions);
    });
  } catch {
    return { indexRevisionId: index.index_revision_id, method: null, points: [], projects: [], reason: "index_files_unreadable" };
  }

  const projectCounts = new Map<string, { id: string; name: string; count: number }>();
  const points: SemanticPoint[] = [];
  for (const memoryId of memoryIds) {
    const record = activeRecords.get(memoryId);
    const coordinates = layout.coordinates.get(memoryId);
    if (record === undefined || coordinates === undefined) continue;
    const summary = memorySummary(record, lookups);
    const projectKey = summary.scope.kind === "global" ? "global" : summary.scope.projectId ?? "global";
    const project = projectCounts.get(projectKey) ?? { id: projectKey, name: summary.scope.projectName, count: 0 };
    project.count += 1;
    projectCounts.set(projectKey, project);
    points.push({
      label: summary.label,
      x: coordinates[0],
      y: coordinates[1],
      category: summary.category ?? "unknown",
      scopeKind: summary.scope.kind,
      projectId: summary.scope.projectId,
      projectName: summary.scope.projectName,
      authority: summary.authority,
      title: summary.title,
      excerpt: summary.sensitivity === "private" ? "" : excerptOf(summary.text),
      sensitivity: summary.sensitivity,
      injections: summary.injections.count
    });
  }
  const projects = [...projectCounts.values()].sort((left, right) => {
    if ((left.id === "global") !== (right.id === "global")) return left.id === "global" ? -1 : 1;
    return right.count - left.count || left.name.localeCompare(right.name);
  });
  return { indexRevisionId: index.index_revision_id, method: layout.method, points, projects, elapsedMs: layout.elapsedMs };
}

export const routes: readonly Route[] = [
  {
    method: "GET",
    pattern: "/api/map/floorplan",
    name: "map.floorplan",
    handler: (_request, context) => context.cached("map.floorplan", 30_000, () => floorplan(context))
  },
  {
    method: "GET",
    pattern: "/api/map/semantic",
    name: "map.semantic",
    handler: (_request, context) => context.cached("map.semantic", 30_000, () => semantic(context))
  }
];
