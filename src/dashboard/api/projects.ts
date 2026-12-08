import type { DatabaseSync } from "node:sqlite";

import type { DashboardContext } from "../context.js";
import { HttpError, queryString, type Route } from "../http.js";
import type { MemoryRecord, ProjectRecord } from "../store.js";
import {
  categoryRank,
  localDay,
  memorySummary,
  recentDays,
  sinceDays,
  summaryLookups,
  type MemorySummary
} from "./shared.js";

/** Window for the injection rate and the "recently used" filter. */
const windowDays = 30;

export interface ProjectCounts {
  readonly active: number;
  readonly archived: number;
  /** Active Human-authored Memories. */
  readonly human: number;
  /** Active Agent-derived Memories. */
  readonly agent: number;
}

export interface LastDream {
  readonly runId: string;
  readonly stage: string;
  readonly scheduledFor: string;
}

/** One Project row of `/api/projects`. */
export interface ProjectSummary {
  readonly id: string;
  readonly name: string;
  readonly roots: ProjectRecord["roots"];
  readonly createdAt: string;
  readonly lastUsedAt: string;
  readonly counts: ProjectCounts;
  /** Active Memories per primary category (`unknown` when the canonical file is unreadable). */
  readonly categories: Readonly<Record<string, number>>;
  /** User prompts in the last 30 days, and how many of them got at least one Memory injected. */
  readonly injections30d: { readonly prompts: number; readonly withInjection: number };
  readonly lastDream: LastDream | null;
  /** Recent-work notes with a summary. */
  readonly recentWork: number;
}

interface ReceiptActivity {
  /** Receipts of any caller in the window. */
  readonly total: number;
  readonly prompts: number;
  readonly withInjection: number;
}

interface ProjectActivity {
  readonly receipts: ReadonlyMap<string, ReceiptActivity>;
  readonly lastDreams: ReadonlyMap<string, LastDream>;
  readonly recentWork: ReadonlyMap<string, number>;
}

/** Selected-item check for one receipt; uses the (receipt_id, outcome, …) index. */
const injectedSql = `EXISTS (SELECT 1 FROM retrieval_receipt_items AS item
  WHERE item.receipt_id = receipt.receipt_id AND item.outcome = 'selected')`;

function readActivity(database: DatabaseSync, since: string): ProjectActivity {
  const receipts = new Map<string, ReceiptActivity>();
  for (const row of database.prepare(
    `SELECT receipt.project_id AS project_id,
            COUNT(*) AS total,
            SUM(CASE WHEN receipt.caller_kind = 'user_prompt' THEN 1 ELSE 0 END) AS prompts,
            SUM(CASE WHEN receipt.caller_kind = 'user_prompt' AND ${injectedSql} THEN 1 ELSE 0 END) AS with_injection
     FROM retrieval_receipts AS receipt
     WHERE receipt.created_at >= ? AND receipt.project_id IS NOT NULL
     GROUP BY receipt.project_id`
  ).all(since)) {
    receipts.set(String(row.project_id), {
      total: Number(row.total ?? 0),
      prompts: Number(row.prompts ?? 0),
      withInjection: Number(row.with_injection ?? 0)
    });
  }
  const lastDreams = new Map<string, LastDream>();
  for (const row of database.prepare(
    "SELECT run_id, project_id, stage, scheduled_for FROM dream_runs ORDER BY created_at DESC, run_id DESC"
  ).all()) {
    const projectId = String(row.project_id);
    if (lastDreams.has(projectId)) continue;
    lastDreams.set(projectId, { runId: String(row.run_id), stage: String(row.stage), scheduledFor: String(row.scheduled_for) });
  }
  const recentWork = new Map<string, number>();
  for (const row of database.prepare(
    "SELECT project_id, COUNT(*) AS count FROM recent_work_notes WHERE summary != '' GROUP BY project_id"
  ).all()) {
    recentWork.set(String(row.project_id), Number(row.count ?? 0));
  }
  return { receipts, lastDreams, recentWork };
}

function activity(context: DashboardContext): Promise<ProjectActivity> {
  const since = sinceDays(context.now(), windowDays);
  return context.cached(`projects.activity:${since}`, 30_000, () => context.read((database) => readActivity(database, since)));
}

interface MemoryTally {
  counts: { active: number; archived: number; human: number; agent: number };
  categories: Record<string, number>;
}

function tallyMemories(records: readonly MemoryRecord[]): Map<string, MemoryTally> {
  const tallies = new Map<string, MemoryTally>();
  for (const record of records) {
    const projectId = record.scope.projectId;
    if (record.scope.kind !== "project" || projectId === null) continue;
    let tally = tallies.get(projectId);
    if (tally === undefined) {
      tally = { counts: { active: 0, archived: 0, human: 0, agent: 0 }, categories: {} };
      tallies.set(projectId, tally);
    }
    if (record.lifecycle === "archived") tally.counts.archived += 1;
    if (record.lifecycle !== "active") continue;
    tally.counts.active += 1;
    if (record.authority === "human_authored") tally.counts.human += 1;
    else tally.counts.agent += 1;
    const category = record.memory?.primaryCategory ?? "unknown";
    tally.categories[category] = (tally.categories[category] ?? 0) + 1;
  }
  return tallies;
}

function summarize(project: ProjectRecord, tally: MemoryTally | undefined, facts: ProjectActivity): ProjectSummary {
  const receipts = facts.receipts.get(project.id);
  return {
    id: project.id,
    name: project.name,
    roots: project.roots,
    createdAt: project.createdAt,
    lastUsedAt: project.lastUsedAt,
    counts: tally?.counts ?? { active: 0, archived: 0, human: 0, agent: 0 },
    categories: tally?.categories ?? {},
    injections30d: { prompts: receipts?.prompts ?? 0, withInjection: receipts?.withInjection ?? 0 },
    lastDream: facts.lastDreams.get(project.id) ?? null,
    recentWork: facts.recentWork.get(project.id) ?? 0
  };
}

function byActiveThenUse(left: ProjectSummary, right: ProjectSummary): number {
  return right.counts.active - left.counts.active ||
    right.lastUsedAt.localeCompare(left.lastUsedAt) ||
    left.name.localeCompare(right.name);
}

function flag(query: URLSearchParams, name: string): boolean {
  const value = queryString(query, name);
  if (value === undefined || value === "0" || value === "false") return false;
  if (value === "1" || value === "true") return true;
  throw new HttpError(400, "invalid_request", `${name} must be 0 or 1.`);
}

function createdOrRevised(record: MemoryRecord): string {
  return record.memory?.createdAt ?? record.revisedAt;
}

export const routes: readonly Route[] = [
  {
    method: "GET",
    pattern: "/api/projects",
    name: "projects.list",
    handler: async (request, context) => {
      const all = flag(request.query, "all");
      const [projects, records, facts] = await Promise.all([context.store.projects(), context.store.all(), activity(context)]);
      const tallies = tallyMemories(records);
      const rows = [...projects.values()].map((project) => summarize(project, tallies.get(project.id), facts));
      // Most registered Projects are empty evaluation workspaces; by default list only the ones with
      // Memories or with retrieval activity in the window.
      const visible = all ? rows : rows.filter((row) =>
        row.counts.active + row.counts.archived > 0 || (facts.receipts.get(row.id)?.total ?? 0) > 0);
      return { total: rows.length, projects: visible.sort(byActiveThenUse) };
    }
  },
  {
    method: "GET",
    pattern: "/api/projects/:id",
    name: "projects.show",
    handler: async (request, context) => {
      const projectId = request.params.id ?? "";
      const [projects, records, facts, lookups] = await Promise.all([
        context.store.projects(), context.store.all(), activity(context), summaryLookups(context)
      ]);
      const project = projects.get(projectId);
      if (project === undefined) {
        throw new HttpError(404, "project_not_found", `Project ${projectId} is not registered.`);
      }
      const own = records.filter((record) => record.scope.kind === "project" && record.scope.projectId === projectId);
      const summary = summarize(project, tallyMemories(own).get(projectId), facts);
      const now = context.now();
      const days = recentDays(now, windowDays);
      const since = sinceDays(now, windowDays);
      const detail = await context.read((database) => {
        const recentWork = database.prepare(
          `SELECT session_id, agent, summary, through_event_at, updated_at FROM recent_work_notes
           WHERE project_id = ? AND summary != '' ORDER BY through_event_at DESC LIMIT 20`
        ).all(projectId).map((row) => ({
          sessionId: String(row.session_id),
          agent: String(row.agent),
          summary: String(row.summary),
          throughEventAt: String(row.through_event_at),
          updatedAt: String(row.updated_at)
        }));
        const dreams = database.prepare(
          `SELECT run_id, stage, scheduled_for, completed_at, last_error_code FROM dream_runs
           WHERE project_id = ? ORDER BY created_at DESC, run_id DESC LIMIT 14`
        ).all(projectId).map((row) => ({
          runId: String(row.run_id),
          stage: String(row.stage),
          scheduledFor: String(row.scheduled_for),
          completedAt: typeof row.completed_at === "string" ? row.completed_at : null,
          error: typeof row.last_error_code === "string" ? row.last_error_code : null
        }));
        const perDay = new Map(days.map((day) => [day, { prompts: 0, withInjection: 0 }]));
        for (const row of database.prepare(
          `SELECT receipt.created_at AS created_at, ${injectedSql} AS injected
           FROM retrieval_receipts AS receipt
           WHERE receipt.created_at >= ? AND receipt.project_id = ? AND receipt.caller_kind = 'user_prompt'`
        ).all(since, projectId)) {
          const bucket = perDay.get(localDay(String(row.created_at)));
          if (bucket === undefined) continue;
          bucket.prompts += 1;
          if (Number(row.injected) === 1) bucket.withInjection += 1;
        }
        return {
          recentWork,
          dreams,
          injections: days.map((day) => ({ day, ...(perDay.get(day) ?? { prompts: 0, withInjection: 0 }) }))
        };
      });
      const active = own.filter((record) => record.lifecycle === "active");
      const summaries = (list: readonly MemoryRecord[]): MemorySummary[] => list.map((record) => memorySummary(record, lookups));
      const topMemories = summaries(active)
        .filter((memory) => memory.injections.count > 0)
        .sort((left, right) => right.injections.count - left.injections.count || (right.ref ?? 0) - (left.ref ?? 0))
        .slice(0, 8);
      const newestMemories = summaries([...active]
        .sort((left, right) => createdOrRevised(right).localeCompare(createdOrRevised(left)))
        .slice(0, 8));
      const topCategories = Object.entries(summary.categories)
        .map(([category, count]) => ({ category, count }))
        .sort((left, right) => right.count - left.count || categoryRank(left.category) - categoryRank(right.category));
      return { ...summary, topCategories, ...detail, topMemories, newestMemories };
    }
  }
];
