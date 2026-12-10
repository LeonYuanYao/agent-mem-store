import { readFile, realpath, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { z } from "zod";

import { readMergeSuggestions } from "../../dreaming/merges.js";
import type { DashboardContext } from "../context.js";
import { HttpError, queryInteger, queryString, type Route } from "../http.js";
import type { MemoryRecord, ProjectRecord } from "../store.js";
import { localDay, memorySummary, projectName, recentDays, summaryLookups, type MemorySummary } from "./shared.js";

/**
 * Nightly dreaming runs (`dream_runs`) with their sessions, items and the
 * Memories they wrote (`dream_memories`). Read-only: the rollback command is
 * shown for the user to run in a terminal, never executed here.
 */

const stages = ["select", "extract", "merge", "prepare", "verify", "defend", "tier", "report", "completed", "failed"] as const;
const stageFilterSchema = z.enum(["all", "running", ...stages]);
const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, "day must be YYYY-MM-DD");
/** Reports larger than this are cut; the biggest real report is about 120 KB. */
const maximumReportBytes = 1_048_576;
const sessionListLimit = 200;

type Row = Record<string, unknown>;
type Stats = Record<string, number>;

function text(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" || typeof value === "bigint" ? String(value) : "";
}

function optionalText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function count(value: unknown): number {
  return typeof value === "number" ? value : typeof value === "bigint" ? Number(value) : 0;
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string" || value === "") return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function parseStats(value: unknown): Stats {
  const parsed = parseJson(value);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  const stats: Stats = {};
  for (const [key, entry] of Object.entries(parsed)) {
    if (typeof entry === "number" && Number.isFinite(entry)) stats[key] = entry;
  }
  return stats;
}

interface RunRow {
  readonly runId: string;
  readonly projectId: string;
  readonly scheduledFor: string;
  readonly mode: string;
  readonly stage: string;
  readonly windowEnd: string;
  readonly attempts: number;
  readonly error: string | null;
  readonly stats: Stats;
  readonly reportPath: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly requestJson: string | null;
}

const runColumns = `run_id, project_id, scheduled_for, mode, stage, window_end, attempt_count, last_error_code,
  stats_json, report_path, created_at, updated_at, completed_at, request_json`;

function runRow(row: Row): RunRow {
  return {
    runId: text(row.run_id),
    projectId: text(row.project_id),
    scheduledFor: text(row.scheduled_for),
    mode: text(row.mode),
    stage: text(row.stage),
    windowEnd: text(row.window_end),
    attempts: count(row.attempt_count),
    error: optionalText(row.last_error_code),
    stats: parseStats(row.stats_json),
    reportPath: optionalText(row.report_path),
    createdAt: text(row.created_at),
    updatedAt: text(row.updated_at),
    completedAt: optionalText(row.completed_at),
    requestJson: optionalText(row.request_json)
  };
}

/**
 * The local night a run belongs to: scheduled runs store that day as
 * `scheduled_for`; requested runs (`requested:<instant>:<id>`) use their creation day.
 */
function nightOf(run: RunRow): string {
  if (/^\d{4}-\d{2}-\d{2}$/u.test(run.scheduledFor)) return run.scheduledFor;
  if (!run.scheduledFor.startsWith("requested:") && !Number.isNaN(Date.parse(run.scheduledFor))) return localDay(run.scheduledFor);
  return localDay(run.createdAt);
}

function isRunning(stage: string): boolean {
  return stage !== "completed" && stage !== "failed";
}

interface MemoryCounts {
  readonly created: ReadonlyMap<string, number>;
  readonly updated: ReadonlyMap<string, number>;
}

function memoryCounts(database: DatabaseSync): MemoryCounts {
  const created = new Map<string, number>();
  const updated = new Map<string, number>();
  for (const row of database.prepare("SELECT created_run_id AS run_id, COUNT(*) AS count FROM dream_memories GROUP BY created_run_id").all()) {
    created.set(text(row.run_id), count(row.count));
  }
  for (const row of database.prepare(
    "SELECT updated_run_id AS run_id, COUNT(*) AS count FROM dream_memories WHERE updated_run_id <> created_run_id GROUP BY updated_run_id"
  ).all()) {
    updated.set(text(row.run_id), count(row.count));
  }
  return { created, updated };
}

/** Sum of every `*_tokens` counter: the model tokens the run spent. */
function tokensOf(stats: Stats): number {
  return Object.entries(stats).reduce((sum, [key, value]) => key.endsWith("_tokens") ? sum + value : sum, 0);
}

function durationOf(run: RunRow): number | null {
  if (run.completedAt === null) return null;
  const duration = Date.parse(run.completedAt) - Date.parse(run.createdAt);
  return Number.isFinite(duration) && duration >= 0 ? duration : null;
}

interface RunSummary {
  readonly runId: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly scheduledFor: string;
  /** Local calendar day (YYYY-MM-DD) the run belongs to. */
  readonly night: string;
  readonly mode: string;
  /** Started by `memstore remember extract` rather than the nightly schedule. */
  readonly requested: boolean;
  readonly stage: string;
  readonly attempts: number;
  readonly error: string | null;
  readonly stats: Stats;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly durationMs: number | null;
  readonly hasReport: boolean;
  readonly created: number;
  readonly updated: number;
  readonly sessions: number;
  readonly items: number;
  readonly tokens: number;
}

function runSummary(run: RunRow, counts: MemoryCounts, projects: ReadonlyMap<string, ProjectRecord>): RunSummary {
  // Apply-mode runs count written/revised items in stats; dream_memories is the fallback.
  const created = run.stats.apply_written ?? run.stats.created ?? counts.created.get(run.runId) ?? 0;
  const updated = run.stats.apply_revised ?? run.stats.updated ?? counts.updated.get(run.runId) ?? 0;
  return {
    runId: run.runId,
    projectId: run.projectId,
    projectName: projectName(projects, run.projectId),
    scheduledFor: run.scheduledFor,
    night: nightOf(run),
    mode: run.mode,
    requested: run.requestJson !== null || run.scheduledFor.startsWith("requested:"),
    stage: run.stage,
    attempts: run.attempts,
    error: run.error,
    stats: run.stats,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    completedAt: run.completedAt,
    durationMs: durationOf(run),
    hasReport: run.reportPath !== null,
    created,
    updated,
    sessions: run.stats.sessions ?? 0,
    items: run.stats.items ?? 0,
    tokens: tokensOf(run.stats)
  };
}

async function listRuns(request: Parameters<Route["handler"]>[0], context: DashboardContext): Promise<unknown> {
  const days = queryInteger(request.query, "days", { min: 1, max: 365, fallback: 30 });
  const project = queryString(request.query, "project");
  const stage = stageFilterSchema.parse(queryString(request.query, "stage") ?? "all");
  const rawDay = queryString(request.query, "day");
  const day = rawDay === undefined ? undefined : daySchema.parse(rawDay);
  const [loaded, projects] = await Promise.all([
    context.read((database) => ({
      runs: database.prepare(`SELECT ${runColumns} FROM dream_runs ORDER BY created_at DESC, run_id DESC`).all().map(runRow),
      counts: memoryCounts(database)
    })),
    context.store.projects()
  ]);
  const nightKeys = recentDays(context.now(), days);
  const inWindow = new Set(nightKeys);
  // The window and Project scope the timeline and summary; stage and day only narrow the table.
  const scoped = loaded.runs
    .map((run) => runSummary(run, loaded.counts, projects))
    .filter((run) => inWindow.has(run.night) && (project === undefined || run.projectId === project));
  const nights = new Map(nightKeys.map((key) => [key, {
    day: key, runs: 0, completed: 0, failed: 0, running: 0, created: 0, updated: 0, sessions: 0, items: 0
  }]));
  const summary = {
    runs: 0, completed: 0, failed: 0, running: 0, requested: 0, created: 0, updated: 0, sessions: 0, items: 0, tokens: 0,
    projects: 0, lastCompletedAt: null as string | null
  };
  const projectIds = new Set<string>();
  for (const run of scoped) {
    const night = nights.get(run.night);
    const bucket = run.stage === "completed" ? "completed" : run.stage === "failed" ? "failed" : "running";
    summary.runs += 1;
    summary[bucket] += 1;
    if (run.requested) summary.requested += 1;
    summary.created += run.created;
    summary.updated += run.updated;
    summary.sessions += run.sessions;
    summary.items += run.items;
    summary.tokens += run.tokens;
    projectIds.add(run.projectId);
    if (run.completedAt !== null && (summary.lastCompletedAt === null || run.completedAt > summary.lastCompletedAt)) {
      summary.lastCompletedAt = run.completedAt;
    }
    if (night !== undefined) {
      night.runs += 1;
      night[bucket] += 1;
      night.created += run.created;
      night.updated += run.updated;
      night.sessions += run.sessions;
      night.items += run.items;
    }
  }
  summary.projects = projectIds.size;
  const runProjects = new Map<string, { projectId: string; projectName: string; runs: number }>();
  for (const run of loaded.runs) {
    const entry = runProjects.get(run.projectId) ?? { projectId: run.projectId, projectName: projectName(projects, run.projectId), runs: 0 };
    entry.runs += 1;
    runProjects.set(run.projectId, entry);
  }
  return {
    window: { days, from: nightKeys[0] ?? null, to: nightKeys.at(-1) ?? null },
    runs: scoped.filter((run) =>
      (stage === "all" || (stage === "running" ? isRunning(run.stage) : run.stage === stage)) &&
      (day === undefined || run.night === day)),
    nights: [...nights.values()],
    summary,
    /** Every Project that has dreaming runs, for the filter. */
    projects: [...runProjects.values()].sort((left, right) => right.runs - left.runs || left.projectName.localeCompare(right.projectName))
  };
}

type ReportReason = "no_report" | "outside_vault" | "missing" | "not_markdown" | "unreadable";

function inside(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/** Reads a run's Markdown report only when its real path lies inside the Vault. */
async function readReport(reportPath: string | null, vaultRoot: string): Promise<{
  readonly text: string | null;
  readonly reason: ReportReason | null;
  readonly truncated: boolean;
}> {
  if (reportPath === null) return { text: null, reason: "no_report", truncated: false };
  const lexicalVault = resolve(vaultRoot);
  const realVault = await realpath(lexicalVault).catch(() => lexicalVault);
  const lexical = resolve(lexicalVault, reportPath);
  let target: string;
  try {
    target = await realpath(lexical);
  } catch {
    const claimedInside = inside(lexical, lexicalVault) || inside(lexical, realVault);
    return { text: null, reason: claimedInside ? "missing" : "outside_vault", truncated: false };
  }
  if (!inside(target, realVault)) return { text: null, reason: "outside_vault", truncated: false };
  if (extname(target).toLowerCase() !== ".md") return { text: null, reason: "not_markdown", truncated: false };
  try {
    const metadata = await stat(target);
    if (!metadata.isFile()) return { text: null, reason: "unreadable", truncated: false };
    const buffer = await readFile(target);
    const truncated = buffer.byteLength > maximumReportBytes;
    const body = (truncated ? buffer.subarray(0, maximumReportBytes) : buffer).toString("utf8");
    return { text: truncated ? body.replace(/�$/u, "") : body, reason: null, truncated };
  } catch {
    return { text: null, reason: "unreadable", truncated: false };
  }
}

interface RunDetailRows {
  readonly run: RunRow;
  readonly counts: MemoryCounts;
  readonly createdIds: readonly string[];
  readonly updatedIds: readonly string[];
  readonly sessions: readonly Row[];
  readonly sessionTotal: number;
  readonly chunks: readonly Row[];
  readonly tiers: readonly Row[];
  readonly applyStates: readonly Row[];
  readonly candidates: number;
}

function readRunDetail(database: DatabaseSync, runId: string): RunDetailRows | undefined {
  const row = database.prepare(`SELECT ${runColumns} FROM dream_runs WHERE run_id = ?`).get(runId);
  if (row === undefined) return undefined;
  const ids = (sql: string): string[] => database.prepare(sql).all(runId, runId).map((entry) => text(entry.memory_id));
  // dream_memories keeps only the latest updating run; dream_items keeps every run's outcome.
  const createdIds = ids(
    `SELECT memory_id FROM dream_memories WHERE created_run_id = ?
     UNION SELECT apply_memory_id AS memory_id FROM dream_items WHERE run_id = ? AND apply_state = 'written' AND apply_memory_id IS NOT NULL`
  );
  const updatedIds = ids(
    `SELECT memory_id FROM dream_memories WHERE updated_run_id = ? AND created_run_id <> updated_run_id
     UNION SELECT apply_memory_id AS memory_id FROM dream_items WHERE run_id = ? AND apply_state IN ('revised', 'observed') AND apply_memory_id IS NOT NULL`
  );
  const created = new Set(createdIds);
  return {
    run: runRow(row),
    counts: memoryCounts(database),
    createdIds,
    updatedIds: updatedIds.filter((id) => !created.has(id)),
    sessions: database.prepare(
      `SELECT session_id, first_event_at, last_event_at, chunk_count, branch_json, segment_after
       FROM dream_sessions WHERE run_id = ? ORDER BY first_event_at LIMIT ?`
    ).all(runId, sessionListLimit),
    sessionTotal: count(database.prepare("SELECT COUNT(*) AS count FROM dream_sessions WHERE run_id = ?").get(runId)?.count),
    chunks: database.prepare("SELECT state, COUNT(*) AS count FROM dream_chunks WHERE run_id = ? GROUP BY state").all(runId),
    tiers: database.prepare("SELECT COALESCE(tier, 'untiered') AS tier, COUNT(*) AS count FROM dream_items WHERE run_id = ? GROUP BY 1 ORDER BY 2 DESC, 1").all(runId),
    applyStates: database.prepare(
      "SELECT apply_state AS state, COUNT(*) AS count FROM dream_items WHERE run_id = ? AND apply_state IS NOT NULL GROUP BY 1 ORDER BY 2 DESC, 1"
    ).all(runId),
    candidates: count(database.prepare("SELECT COUNT(*) AS count FROM dream_candidates WHERE run_id = ?").get(runId)?.count)
  };
}

function parseBranches(value: unknown): { repo: string; branch: string; merged: boolean }[] {
  const parsed = parseJson(value);
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) return [];
    const branch = entry as Record<string, unknown>;
    return [{ repo: text(branch.repo), branch: text(branch.branch), merged: branch.mergedIntoBaseline === true }];
  });
}

async function runDetail(runId: string, context: DashboardContext): Promise<unknown> {
  const found = await context.read((database) => readRunDetail(database, runId));
  if (found === undefined) throw new HttpError(404, "dream_run_not_found", `Dreaming run ${runId} does not exist.`);
  const [records, lookups, report] = await Promise.all([
    context.store.all(),
    summaryLookups(context),
    readReport(found.run.reportPath, context.vaultRoot)
  ]);
  const byId = new Map<string, MemoryRecord>(records.map((record) => [record.id, record]));
  const summaries = (ids: readonly string[]): { list: MemorySummary[]; missing: string[] } => {
    const list: MemorySummary[] = [];
    const missing: string[] = [];
    for (const id of ids) {
      const record = byId.get(id);
      if (record === undefined) missing.push(id);
      else list.push(memorySummary(record, lookups));
    }
    return { list, missing };
  };
  const created = summaries(found.createdIds);
  const updated = summaries(found.updatedIds);
  const chunkCounts = { pending: 0, completed: 0, failed: 0 };
  for (const row of found.chunks) {
    const state = text(row.state);
    if (state === "pending" || state === "completed" || state === "failed") chunkCounts[state] = count(row.count);
  }
  const summary = runSummary(found.run, found.counts, lookups.projects);
  return {
    ...summary,
    windowEnd: found.run.windowEnd,
    reportPath: found.run.reportPath,
    request: parseJson(found.run.requestJson),
    report: report.text,
    reportReason: report.reason,
    reportTruncated: report.truncated,
    memories: {
      created: created.list,
      updated: updated.list,
      /** IDs the run wrote that are no longer catalogued (purged). */
      missing: [...created.missing, ...updated.missing]
    },
    sessions: {
      total: found.sessionTotal,
      list: found.sessions.map((row) => ({
        sessionId: text(row.session_id),
        firstEventAt: text(row.first_event_at),
        lastEventAt: text(row.last_event_at),
        chunks: count(row.chunk_count),
        segmentAfter: optionalText(row.segment_after),
        branches: parseBranches(row.branch_json)
      }))
    },
    chunks: chunkCounts,
    candidates: found.candidates,
    items: {
      total: found.tiers.reduce((sum, row) => sum + count(row.count), 0),
      byTier: found.tiers.map((row) => ({ tier: text(row.tier), count: count(row.count) })),
      byApplyState: found.applyStates.map((row) => ({ state: text(row.state), count: count(row.count) }))
    },
    /** Active Memories `memstore dream rollback` would archive: those this run created. */
    rollbackTargets: created.list.filter((memory) => memory.lifecycle === "active").length,
    rollbackCommand: `memstore dream rollback ${found.run.runId} --apply`
  };
}

// ---------- Recent changes: the overview's 「最近整理」 ----------

/** Hours `GET /api/dreams/recent` covers when none are asked for: on a local Monday the weekend too, like the chat digest. */
export function defaultRecentHours(now: string): number {
  return new Date(now).getDay() === 1 ? 72 : 24;
}

const recentMaximumHours = 168;
/** The digest's lists in its order. A Memory changed by several runs is listed once, under the first that applies. */
const recentGroups = ["written", "revised", "review_due"] as const;
type RecentGroup = (typeof recentGroups)[number];

function isRecentGroup(state: string): state is RecentGroup {
  return (recentGroups as readonly string[]).includes(state);
}

interface RecentRows {
  readonly runs: readonly RunRow[];
  readonly counts: MemoryCounts;
  /** Applied items of the runs completed in the window, newest run first. */
  readonly items: readonly { readonly state: string; readonly memoryId: string }[];
}

function readRecent(database: DatabaseSync, since: string): RecentRows {
  // Finished runs count by completion, as in `memstore dream digest`; failed runs by their last
  // update; unfinished runs whatever their age, so a stuck run stays in sight.
  const runs = database.prepare(
    `SELECT ${runColumns} FROM dream_runs
     WHERE (completed_at IS NOT NULL AND completed_at >= ?) OR (stage = 'failed' AND updated_at >= ?)
        OR stage NOT IN ('completed', 'failed')
     ORDER BY COALESCE(completed_at, updated_at) DESC, run_id DESC`
  ).all(since, since).map(runRow);
  const itemsOf = database.prepare(
    `SELECT apply_state, apply_memory_id FROM dream_items
     WHERE run_id = ? AND apply_state IN ('written', 'revised', 'observed', 'review_due') AND apply_memory_id IS NOT NULL
     ORDER BY rowid`
  );
  const items = runs
    .filter((run) => run.completedAt !== null && run.completedAt >= since)
    .flatMap((run) => itemsOf.all(run.runId).map((row) => ({ state: text(row.apply_state), memoryId: text(row.apply_memory_id) })));
  return { runs, counts: memoryCounts(database), items };
}

async function recentDreaming(request: Parameters<Route["handler"]>[0], context: DashboardContext): Promise<unknown> {
  const now = context.now();
  const defaultHours = defaultRecentHours(now);
  const hours = queryInteger(request.query, "hours", { min: 1, max: recentMaximumHours, fallback: defaultHours });
  const since = new Date(Date.parse(now) - hours * 3_600_000).toISOString();
  const [rows, records, lookups, mergeState] = await Promise.all([
    context.read((database) => readRecent(database, since)),
    context.store.all(),
    summaryLookups(context),
    readMergeSuggestions(context.runtimeRoot)
  ]);
  const groupOf = new Map<string, RecentGroup>();
  const observed = new Set<string>();
  for (const item of rows.items) {
    if (!isRecentGroup(item.state)) {
      observed.add(item.memoryId);
      continue;
    }
    const current = groupOf.get(item.memoryId);
    if (current === undefined || recentGroups.indexOf(item.state) < recentGroups.indexOf(current)) groupOf.set(item.memoryId, item.state);
  }
  for (const memoryId of groupOf.keys()) observed.delete(memoryId);
  const byId = new Map<string, MemoryRecord>(records.map((record) => [record.id, record]));
  const memories: Record<RecentGroup, MemorySummary[]> = { written: [], revised: [], review_due: [] };
  const missing: string[] = [];
  for (const [memoryId, group] of groupOf) {
    const record = byId.get(memoryId);
    if (record === undefined) missing.push(memoryId);
    else memories[group].push(memorySummary(record, lookups));
  }
  return {
    hours,
    defaultHours,
    since,
    until: now,
    counts: {
      written: memories.written.length,
      revised: memories.revised.length,
      reviewDue: memories.review_due.length,
      observed: observed.size
    },
    memories: { written: memories.written, revised: memories.revised, reviewDue: memories.review_due },
    /** IDs the window's runs changed that are no longer catalogued (purged). */
    missing,
    /** Runs completed or failed in the window, and every unfinished run; newest first. */
    runs: rows.runs.map((run) => runSummary(run, rows.counts, lookups.projects)),
    /** Merges made or undone in the window (ADR-0200, ADR-0201), newest first. */
    merges: Object.entries(mergeState.accepted)
      .filter(([, accepted]) => accepted.at >= since || (accepted.undoneAt !== undefined && accepted.undoneAt >= since))
      .sort(([, left], [, right]) => right.at.localeCompare(left.at))
      .map(([id, accepted]) => {
        const merged = byId.get(accepted.memoryId);
        return {
          id, at: accepted.at, auto: accepted.auto === true, title: accepted.title ?? "", undoneAt: accepted.undoneAt ?? null,
          /** Undo needs the members the merge recorded. */
          undoable: accepted.undoneAt === undefined && accepted.members !== undefined,
          merged: merged === undefined ? null : memorySummary(merged, lookups),
          members: (accepted.members ?? []).map((member) => `M:${String(member.memoryRef)}`)
        };
      })
  };
}

export const routes: readonly Route[] = [
  {
    // Before `/api/dreams/:id`, which would otherwise take "recent" as a run ID.
    method: "GET",
    pattern: "/api/dreams/recent",
    name: "dreams.recent",
    handler: (request, context) => recentDreaming(request, context)
  },
  {
    method: "GET",
    pattern: "/api/dreams",
    name: "dreams.list",
    handler: (request, context) => listRuns(request, context)
  },
  {
    method: "GET",
    pattern: "/api/dreams/:id",
    name: "dreams.get",
    handler: (request, context) => runDetail(request.params.id ?? "", context)
  }
];
