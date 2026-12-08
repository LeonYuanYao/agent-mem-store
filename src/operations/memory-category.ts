import { randomUUID } from "node:crypto";
import { z } from "zod";

import { knowledgeCategorySchema, safetyImportanceTag, type KnowledgeCategory } from "../memories/categories.js";
import { formatMemoryReference, resolveMemoryReference } from "../memories/reference.js";
import { hasMemorySummary, storeMemorySummary } from "../quality/summaries.js";
import { openRuntimeDatabase } from "../runtime/database.js";
import { readCanonicalMemory, writeCanonicalMemory, type CanonicalMemory } from "../vault/index.js";
import { rebound } from "./memory-scope.js";

/**
 * `memstore recategorize` (ADR-0197): files a Memory under one of the five knowledge categories.
 *
 * A change is a new Canonical revision carrying the category (and its single category tag) and,
 * when asked, the `safety` importance tag; the body and every other field stay as they were. As
 * with rescope (ADR-0186), the change is made on the user's request, so a Human-authored Memory
 * is revised with Human authority. Classification by the model produces a plan file first; the
 * plan is applied separately and skips any Memory revised since it was made.
 */
export interface MemoryCategoryChangeRequest {
  readonly runtimeRoot: string;
  readonly vaultRoot: string;
  readonly memory: string;
  readonly category: KnowledgeCategory;
  /** Sets (true) or clears (false) the `safety` importance tag; omitted leaves it as it is. */
  readonly safety?: boolean;
  readonly changedAt: string;
  /** The uncertain-sensitivity match the user already reviewed for this Memory. */
  readonly reviewedSensitiveValue?: string;
}

export interface MemoryCategoryChangeResult {
  readonly schemaVersion: 1;
  readonly dryRun: boolean;
  readonly state: "preview" | "recategorized" | "unchanged";
  readonly memoryId: string;
  readonly memoryRef: string;
  readonly from: string;
  readonly to: KnowledgeCategory;
  readonly safety: { readonly from: boolean; readonly to: boolean };
  readonly revisionId?: string;
}

/** Safety-relevant: the `safety` tag, or the older `safety_data_integrity` category it replaces. */
function hasSafety(memory: CanonicalMemory): boolean {
  return memory.importanceTags.includes(safetyImportanceTag) || memory.primaryCategory === "safety_data_integrity";
}

function hasSafetyTag(memory: CanonicalMemory): boolean {
  return memory.importanceTags.includes(safetyImportanceTag);
}

function changed(memory: CanonicalMemory, category: KnowledgeCategory, safety: boolean): boolean {
  return memory.primaryCategory !== category || memory.categoryTags.length !== 1 || memory.categoryTags[0] !== category ||
    hasSafetyTag(memory) !== safety;
}

async function prepare(request: MemoryCategoryChangeRequest) {
  z.iso.datetime().parse(request.changedAt);
  const category = knowledgeCategorySchema.parse(request.category);
  const resolved = await resolveMemoryReference(request.runtimeRoot, request.memory);
  const current = await readCanonicalMemory({ runtimeRoot: request.runtimeRoot, vaultRoot: request.vaultRoot, memoryId: resolved.memoryId });
  if (current === undefined) throw new Error("Memory is not present in the Canonical Vault.");
  if (current.memory.lifecycle !== "active") throw new Error("Only an active Memory can change category; restore it first.");
  const safety = request.safety ?? hasSafety(current.memory);
  return { current, category, safety, reference: formatMemoryReference(resolved.memoryRef) };
}

function resultOf(prepared: Awaited<ReturnType<typeof prepare>>, state: MemoryCategoryChangeResult["state"], dryRun: boolean,
  revisionId?: string): MemoryCategoryChangeResult {
  const memory = prepared.current.memory;
  return {
    schemaVersion: 1, dryRun, state, memoryId: memory.memoryId, memoryRef: prepared.reference,
    from: memory.primaryCategory, to: prepared.category, safety: { from: hasSafety(memory), to: prepared.safety },
    ...(revisionId === undefined ? {} : { revisionId })
  };
}

export async function previewMemoryCategoryChange(request: MemoryCategoryChangeRequest): Promise<MemoryCategoryChangeResult> {
  const prepared = await prepare(request);
  return resultOf(prepared, changed(prepared.current.memory, prepared.category, prepared.safety) ? "preview" : "unchanged", true);
}

export async function applyMemoryCategoryChange(
  request: MemoryCategoryChangeRequest & { readonly expectedRevisionId?: string }
): Promise<MemoryCategoryChangeResult> {
  const prepared = await prepare(request);
  const memory = prepared.current.memory;
  if (request.expectedRevisionId !== undefined && memory.revisionId !== request.expectedRevisionId) {
    throw new MemoryCategoryStaleError(memory.revisionId);
  }
  if (!changed(memory, prepared.category, prepared.safety)) return resultOf(prepared, "unchanged", false);
  const revisionId = `msrev_${randomUUID()}`;
  const importanceTags = memory.importanceTags.filter((tag) => tag !== safetyImportanceTag);
  // Filing is not new knowledge: the revision keeps the knowledge's revision time, one millisecond
  // later so it still orders after its predecessor, and capacity sees no fresh activity.
  const revisedAt = new Date(Date.parse(memory.revisedAt) + 1).toISOString();
  const written = await writeCanonicalMemory({
    runtimeRoot: request.runtimeRoot, vaultRoot: request.vaultRoot,
    actor: memory.authority === "human_authored" ? "human" : "agent",
    expectedContentIdentity: prepared.current.contentIdentity,
    ...(request.reviewedSensitiveValue === undefined ? {} : { reviewedSensitiveValue: request.reviewedSensitiveValue }),
    memory: {
      ...memory,
      revisionId,
      predecessorRevisionId: memory.revisionId,
      revisedAt,
      primaryCategory: prepared.category,
      categoryTags: [prepared.category],
      importanceTags: prepared.safety ? [...importanceTags, safetyImportanceTag] : importanceTags,
      representations: rebound(memory.representations, revisionId)
    }
  });
  await carrySummaryForward(request.runtimeRoot, memory.memoryId, memory.revisionId, written.revisionId, request.changedAt);
  return resultOf(prepared, "recategorized", false, written.revisionId);
}

/**
 * A Human-authored Memory too long to inject is injected through its validated summary, which is
 * keyed by revision (ADR-0155). The text is unchanged, so the summary still holds for the new one.
 */
async function carrySummaryForward(runtimeRoot: string, memoryId: string, from: string, to: string, now: string): Promise<void> {
  const database = await openRuntimeDatabase(runtimeRoot);
  try {
    const row = database.prepare(
      "SELECT summary, rendered_token_count, generator_identity, validation_reason_code FROM memory_summaries WHERE memory_id = ? AND revision_id = ?"
    ).get(memoryId, from);
    if (row === undefined || hasMemorySummary(database, memoryId, to)) return;
    storeMemorySummary(database, {
      memoryId, revisionId: to, summary: String(row.summary), renderedTokenCount: Number(row.rendered_token_count),
      generatorIdentity: String(row.generator_identity), validationReasonCode: String(row.validation_reason_code), now
    });
  } finally {
    database.close();
  }
}

export class MemoryCategoryStaleError extends Error {
  public readonly currentRevisionId: string;

  public constructor(currentRevisionId: string) {
    super("The Memory was revised after the category plan was made.");
    this.name = "MemoryCategoryStaleError";
    this.currentRevisionId = currentRevisionId;
  }
}

// ------------------------------------------------------------------ classification plans

/** The model's judgment for a batch of Memories; `id` echoes the alias it was given. */
export interface MemoryCategorizer {
  categorize(request: { readonly items: readonly { readonly id: string; readonly author: string; readonly scope: string; readonly text: string }[] }):
    Promise<{ readonly results: readonly { readonly id: string; readonly category: KnowledgeCategory; readonly safety: boolean }[] }>;
}

export const categoryPlanEntrySchema = z.object({
  memoryId: z.string().min(1),
  memoryRef: z.string().min(1),
  revisionId: z.string().min(1),
  authority: z.enum(["human_authored", "agent_derived"]),
  from: z.string().min(1),
  to: knowledgeCategorySchema,
  safety: z.boolean()
});
export type CategoryPlanEntry = z.infer<typeof categoryPlanEntrySchema>;

export const categoryPlanSchema = z.object({
  schemaVersion: z.literal(1),
  createdAt: z.iso.datetime(),
  includeHuman: z.boolean(),
  entries: z.array(categoryPlanEntrySchema),
  /** Memories the model gave no answer for; they keep their category. */
  unanswered: z.array(z.string())
});
export type CategoryPlan = z.infer<typeof categoryPlanSchema>;

/** The text a classifier sees: the validated standard representation, else the body, clipped. */
const classifierTextLimit = 600;

/**
 * Asks the model for the category of every active Memory of normal sensitivity (Agent-derived,
 * plus Human-authored when `includeHuman`). Private Memory never leaves the machine and keeps its
 * category. Nothing is written to the Vault.
 */
export async function classifyMemoryCategories(request: {
  readonly runtimeRoot: string;
  readonly vaultRoot: string;
  readonly categorizer: MemoryCategorizer;
  readonly includeHuman: boolean;
  readonly createdAt: string;
  readonly batchSize?: number;
  readonly limit?: number;
  readonly onBatch?: (done: number, total: number) => void;
}): Promise<CategoryPlan> {
  const database = await openRuntimeDatabase(request.runtimeRoot);
  let rows: { memoryId: string; scopeKind: string; projectName: string }[];
  try {
    rows = database.prepare(
      `SELECT c.memory_id, c.scope_kind, COALESCE(p.display_name, c.project_id, '') AS project_name
       FROM memory_catalog c LEFT JOIN projects p ON p.project_id = c.project_id
       WHERE c.lifecycle = 'active' AND c.sensitivity = 'normal' ${request.includeHuman ? "" : "AND c.authority = 'agent_derived'"}
       ORDER BY c.memory_ref`
    ).all().map((row) => ({ memoryId: String(row.memory_id), scopeKind: String(row.scope_kind), projectName: String(row.project_name) }));
  } finally {
    database.close();
  }
  if (request.limit !== undefined) rows = rows.slice(0, request.limit);
  const memories: { memory: CanonicalMemory; scope: string }[] = [];
  for (const row of rows) {
    const read = await readCanonicalMemory({ runtimeRoot: request.runtimeRoot, vaultRoot: request.vaultRoot, memoryId: row.memoryId });
    if (read === undefined || read.memory.lifecycle !== "active" || read.memory.sensitivity !== "normal") continue;
    memories.push({ memory: read.memory, scope: row.scopeKind === "global" ? "全局" : `项目 ${row.projectName}` });
  }
  const batchSize = request.batchSize ?? 100;
  const entries: CategoryPlanEntry[] = [];
  const unanswered: string[] = [];
  for (let start = 0; start < memories.length; start += batchSize) {
    const batch = memories.slice(start, start + batchSize);
    const aliases = new Map(batch.map((entry, index) => [`C${String(index + 1)}`, entry.memory]));
    const items = batch.map((entry, index) => ({
      id: `C${String(index + 1)}`,
      author: entry.memory.authority === "human_authored" ? "用户手写" : "agent 提炼",
      scope: entry.scope,
      text: classifierText(entry.memory)
    }));
    // A failed call is tried once more; a batch that fails twice is left unanswered, not the whole plan.
    const results = await request.categorizer.categorize({ items }).catch(() => request.categorizer.categorize({ items }))
      .then((answer) => answer.results, () => []);
    const answers = new Map(results.map((result) => [result.id, result]));
    for (const [alias, memory] of aliases) {
      const answer = answers.get(alias);
      const reference = memory.memoryRef === undefined ? memory.memoryId : formatMemoryReference(memory.memoryRef);
      if (answer === undefined) {
        unanswered.push(reference);
        continue;
      }
      entries.push({
        memoryId: memory.memoryId, memoryRef: reference, revisionId: memory.revisionId, authority: memory.authority,
        from: memory.primaryCategory, to: answer.category, safety: answer.safety
      });
    }
    request.onBatch?.(Math.min(start + batchSize, memories.length), memories.length);
  }
  return { schemaVersion: 1, createdAt: z.iso.datetime().parse(request.createdAt), includeHuman: request.includeHuman, entries, unanswered };
}

function classifierText(memory: CanonicalMemory): string {
  const standard = memory.representations.standard;
  const text = standard.validated && standard.text.trim() !== "" ? standard.text : memory.body;
  return text.trim().slice(0, classifierTextLimit);
}

export interface CategoryPlanOutcome {
  readonly memoryRef: string;
  readonly state: "recategorized" | "would_change" | "unchanged" | "stale" | "not_active" | "failed";
  readonly from: string;
  readonly to: KnowledgeCategory;
  readonly reason?: string;
}

export interface CategoryPlanResult {
  readonly schemaVersion: 1;
  readonly dryRun: boolean;
  readonly counts: Readonly<Record<CategoryPlanOutcome["state"], number>>;
  /** Category distribution of the planned Memories after the plan. */
  readonly distribution: Readonly<Record<string, number>>;
  readonly outcomes: readonly CategoryPlanOutcome[];
}

/**
 * Previews or applies a classification plan. The model's `safety: true` adds the `safety` tag;
 * `false` leaves an existing tag alone, so a plan never removes a mark someone set.
 */
export async function applyCategoryPlan(request: {
  readonly runtimeRoot: string;
  readonly vaultRoot: string;
  readonly plan: CategoryPlan;
  readonly apply: boolean;
  readonly changedAt: string;
}): Promise<CategoryPlanResult> {
  const plan = categoryPlanSchema.parse(request.plan);
  const outcomes: CategoryPlanOutcome[] = [];
  const distribution: Record<string, number> = {};
  for (const entry of plan.entries) {
    distribution[entry.to] = (distribution[entry.to] ?? 0) + 1;
    const base = { memoryRef: entry.memoryRef, from: entry.from, to: entry.to };
    const change = {
      runtimeRoot: request.runtimeRoot, vaultRoot: request.vaultRoot, memory: entry.memoryId, category: entry.to,
      changedAt: request.changedAt, ...(entry.safety ? { safety: true } : {})
    };
    try {
      if (!request.apply) {
        const current = await readCanonicalMemory({ runtimeRoot: request.runtimeRoot, vaultRoot: request.vaultRoot, memoryId: entry.memoryId });
        if (current === undefined || current.memory.lifecycle !== "active") {
          outcomes.push({ ...base, state: "not_active" });
        } else if (current.memory.revisionId !== entry.revisionId) {
          outcomes.push({ ...base, state: "stale" });
        } else {
          const preview = await previewMemoryCategoryChange(change);
          outcomes.push({ ...base, state: preview.state === "unchanged" ? "unchanged" : "would_change" });
        }
        continue;
      }
      const result = await applyMemoryCategoryChange({ ...change, expectedRevisionId: entry.revisionId });
      outcomes.push({ ...base, state: result.state === "unchanged" ? "unchanged" : "recategorized" });
    } catch (error) {
      if (error instanceof MemoryCategoryStaleError) outcomes.push({ ...base, state: "stale" });
      else if (error instanceof Error && /Only an active Memory|not present/u.test(error.message)) outcomes.push({ ...base, state: "not_active" });
      else outcomes.push({ ...base, state: "failed", reason: error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 200) : "error" });
    }
  }
  const counts: Record<CategoryPlanOutcome["state"], number> = { recategorized: 0, would_change: 0, unchanged: 0, stale: 0, not_active: 0, failed: 0 };
  for (const outcome of outcomes) counts[outcome.state] += 1;
  return { schemaVersion: 1, dryRun: !request.apply, counts, distribution, outcomes };
}
