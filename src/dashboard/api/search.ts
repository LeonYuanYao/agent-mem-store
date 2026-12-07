import { z } from "zod";

import { executeRecall } from "../../operations/recall.js";
import type { DashboardContext } from "../context.js";
import { HttpError, queryInteger, queryString, type Route } from "../http.js";
import { memorySummary, summaryLookups, type MemorySummary } from "./shared.js";

const searchQuerySchema = z.object({
  q: z.string().trim().min(1, "q must not be empty").max(2_000),
  scope: z.enum(["all_projects", "global", "project"]).default("all_projects"),
  project: z.string().trim().min(1).optional()
});

const recallItemSchema = z.object({
  memoryId: z.string(),
  reference: z.string(),
  revisionId: z.string(),
  description: z.string(),
  relevanceReasons: z.array(z.string()),
  warnings: z.array(z.string()).optional()
});

const recallResultSchema = z.object({
  items: z.array(recallItemSchema),
  receiptId: z.string(),
  semanticStage: z.enum(["complete", "lexical_only"]),
  judgmentStage: z.enum(["complete", "not_configured", "not_needed"]),
  nextCursor: z.string().optional(),
  warning: z.string().optional()
});

export interface SearchResultItem extends MemorySummary {
  /** Recall's own view of the hit: its rank and why it matched. */
  readonly recall: {
    readonly rank: number;
    readonly revisionId: string;
    readonly description: string;
    readonly relevanceReasons: readonly string[];
    readonly warnings: readonly string[];
  };
}

async function search(query: URLSearchParams, context: DashboardContext) {
  const input = searchQuerySchema.parse({
    q: query.get("q") ?? "",
    ...(queryString(query, "scope") === undefined ? {} : { scope: queryString(query, "scope") }),
    ...(queryString(query, "project") === undefined ? {} : { project: queryString(query, "project") })
  });
  const limit = queryInteger(query, "limit", { min: 1, max: 50, fallback: 20 });
  if (input.scope === "project") {
    if (input.project === undefined) throw new HttpError(400, "project_required", "按项目搜索时必须选择项目（project）。");
    if (!(await context.store.projects()).has(input.project)) {
      throw new HttpError(400, "unknown_project", `没有登记 ID 为 ${input.project} 的项目。`);
    }
  }
  const started = performance.now();
  const embeddingAdapter = await context.embedding();
  const embeddingMs = Math.round(performance.now() - started);
  let raw: unknown;
  try {
    raw = await executeRecall("search", {
      query: input.q,
      scope: input.scope,
      ...(input.scope === "project" && input.project !== undefined ? { project_id: input.project } : {}),
      limit
    }, {
      runtimeRoot: context.runtimeRoot,
      vaultRoot: context.vaultRoot,
      path: process.cwd(),
      callerIdentity: "dashboard",
      requestedAt: context.now(),
      ...(embeddingAdapter === undefined ? {} : { embeddingAdapter })
    });
  } catch (error) {
    if (error instanceof Error && error.message === "No completed retrieval index is active.") {
      throw new HttpError(409, "no_retrieval_index", "检索索引还没有建好。MemStore 的后台进程写入记忆后会自动构建；稍后再试，或先到记忆库按关键词筛选。");
    }
    throw error;
  }
  const result = recallResultSchema.parse(raw);
  const [records, lookups] = await Promise.all([context.store.all(), summaryLookups(context)]);
  const byId = new Map(records.map((record) => [record.id, record]));
  const items: SearchResultItem[] = result.items.flatMap((item, index) => {
    const record = byId.get(item.memoryId);
    if (record === undefined) return [];
    return [{
      ...memorySummary(record, lookups),
      recall: {
        rank: index + 1,
        revisionId: item.revisionId,
        description: item.description,
        relevanceReasons: item.relevanceReasons,
        warnings: item.warnings ?? []
      }
    }];
  });
  return {
    query: input.q,
    scope: input.scope,
    projectId: input.scope === "project" ? input.project ?? null : null,
    items,
    total: items.length,
    hasMore: result.nextCursor !== undefined,
    receiptId: result.receiptId,
    semanticStage: result.semanticStage,
    judgmentStage: result.judgmentStage,
    embeddingAvailable: embeddingAdapter !== undefined,
    /** Time spent waiting for the embedding model (long only on the first semantic search). */
    embeddingLoadMs: embeddingMs,
    elapsedMs: Math.round(performance.now() - started),
    ...(result.warning === undefined ? {} : { warning: result.warning })
  };
}

export const routes: readonly Route[] = [
  {
    method: "GET",
    pattern: "/api/search",
    name: "search",
    handler: (request, context) => search(request.query, context)
  }
];
