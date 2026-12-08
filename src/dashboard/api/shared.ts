import { knowledgeCategorySchema, memoryCategorySchema } from "../../memories/categories.js";
import type { InjectionStat, MemoryRecord, ProjectRecord } from "../store.js";
import type { DashboardContext } from "../context.js";

/** The five knowledge categories (ADR-0197) in the order the dashboard lists them. */
export const knowledgeCategories: readonly string[] = knowledgeCategorySchema.options;

/** Categories older Memory may still carry; no longer assigned, so listed only where such Memory exists. */
export const legacyCategories: readonly string[] = memoryCategorySchema.options.filter((category) => !knowledgeCategories.includes(category));

const categoryDisplayOrder: readonly string[] = [...knowledgeCategories, ...legacyCategories];

/** Sort position of a category: the five, then the legacy ones, then anything else (tombstone, unknown). */
export function categoryRank(category: string): number {
  const index = categoryDisplayOrder.indexOf(category);
  return index === -1 ? categoryDisplayOrder.length : index;
}

/** The categories a list shows: always the five, then each legacy category that `present` reports. */
export function listedCategories(present: (category: string) => boolean): readonly string[] {
  return [...knowledgeCategories, ...legacyCategories.filter(present)];
}

/** The list-row shape every endpoint uses when it returns Memories. */
export interface MemorySummary {
  readonly id: string;
  readonly ref: number | null;
  readonly label: string;
  readonly scope: { readonly kind: "project" | "global"; readonly projectId: string | null; readonly projectName: string };
  readonly authority: "human_authored" | "agent_derived";
  readonly origin: string | null;
  readonly sensitivity: "normal" | "private";
  readonly lifecycle: "active" | "archived" | "tombstone";
  readonly category: string | null;
  readonly tags: readonly string[];
  readonly importance: readonly string[];
  readonly startup: string | null;
  readonly validity: string | null;
  /** The applicability summary, a short title-like description. */
  readonly title: string;
  /** Compact representation (falls back to the body). */
  readonly text: string;
  readonly createdAt: string | null;
  readonly revisedAt: string;
  readonly archivedAt: string | null;
  readonly archiveReason: string | null;
  readonly injections: { readonly count: number; readonly lastAt: string | null };
  /** Set when the canonical file is missing or invalid. */
  readonly parseError?: string;
}

/**
 * Receipt kinds the dashboard shows. Reading one Memory by its ID (`recall show`, `provenance`,
 * `related`, and the matching MCP tools) also writes an explicit receipt, with scope binding
 * `identity` and the operation where a search keeps its query (retrieval/recall.ts). Those are
 * reads, not searches, so they get their own kind.
 */
export const receiptKinds = ["user_prompt", "session_start", "explicit", "read"] as const;
export type ReceiptKind = (typeof receiptKinds)[number];

/** SQL for a receipt's dashboard kind; `alias` names the `retrieval_receipts` table. */
export function receiptKindSql(alias: string): string {
  return `CASE WHEN ${alias}.caller_kind = 'explicit' AND ${alias}.scope_binding = 'identity' THEN 'read' ELSE ${alias}.caller_kind END`;
}

export interface SummaryLookups {
  readonly projects: ReadonlyMap<string, ProjectRecord>;
  readonly injections: ReadonlyMap<string, InjectionStat>;
}

export async function summaryLookups(context: DashboardContext): Promise<SummaryLookups> {
  const [projects, injections] = await Promise.all([
    context.store.projects(),
    context.store.injectionStats()
  ]);
  return { projects, injections };
}

export function projectName(projects: ReadonlyMap<string, ProjectRecord>, projectId: string | null): string {
  if (projectId === null) return "全局";
  return projects.get(projectId)?.name ?? projectId;
}

export function memorySummary(record: MemoryRecord, lookups: SummaryLookups): MemorySummary {
  const memory = record.memory;
  const injection = lookups.injections.get(record.id);
  const text = memory === undefined
    ? ""
    : memory.representations.compact.text.trim() === "" ? memory.body : memory.representations.compact.text;
  return {
    id: record.id,
    ref: record.ref,
    label: record.label,
    scope: {
      kind: record.scope.kind,
      projectId: record.scope.projectId,
      projectName: record.scope.kind === "global" ? "全局" : projectName(lookups.projects, record.scope.projectId)
    },
    authority: record.authority,
    origin: memory?.originKind ?? null,
    sensitivity: record.sensitivity,
    lifecycle: record.lifecycle,
    category: memory?.primaryCategory ?? null,
    tags: memory?.categoryTags ?? [],
    importance: memory?.importanceTags ?? [],
    startup: memory?.startup ?? null,
    validity: memory?.validity.state ?? null,
    title: memory?.applicability.summary || memory?.representations.identity?.label || "",
    text,
    createdAt: memory?.createdAt ?? null,
    revisedAt: record.revisedAt,
    // A restored Memory can keep its old archive details in the file; they only describe archived ones.
    archivedAt: record.lifecycle === "active" ? null : memory?.lifecycleDetails.archivedAt ?? null,
    archiveReason: record.lifecycle === "active" ? null : memory?.lifecycleDetails.reason ?? null,
    injections: { count: injection?.count ?? 0, lastAt: injection?.lastAt ?? null },
    ...(record.parseError === undefined ? {} : { parseError: record.parseError })
  };
}

/** Summaries for every catalogued Memory. */
export async function allSummaries(context: DashboardContext): Promise<readonly MemorySummary[]> {
  const [records, lookups] = await Promise.all([context.store.all(), summaryLookups(context)]);
  return records.map((record) => memorySummary(record, lookups));
}

/** ISO day (UTC+8 local calendar day of this machine) for grouping time series. */
export function localDay(iso: string): string {
  const date = new Date(iso);
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** Inclusive list of local calendar days from `days - 1` days ago through today. */
export function recentDays(now: string, days: number): string[] {
  const end = new Date(now);
  const result: string[] = [];
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const day = new Date(end.getFullYear(), end.getMonth(), end.getDate() - offset);
    result.push(localDay(day.toISOString()));
  }
  return result;
}

/** Start of the local day `days - 1` days ago, as an ISO instant, for SQL range filters. */
export function sinceDays(now: string, days: number): string {
  const end = new Date(now);
  return new Date(end.getFullYear(), end.getMonth(), end.getDate() - (days - 1)).toISOString();
}
