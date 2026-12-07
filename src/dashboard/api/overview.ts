import { z } from "zod";

import { memoryCategoryPrecedence } from "../../memories/categories.js";
import type { DashboardContext } from "../context.js";
import type { Route } from "../http.js";
import { allSummaries, localDay, recentDays, sinceDays, type MemorySummary } from "./shared.js";

const growthWeeks = 26;
const injectionDays = 30;
const listSize = 8;
const cacheMilliseconds = 30_000;

interface GrowthWeek {
  /** Monday of the local calendar week, YYYY-MM-DD. */
  readonly week: string;
  readonly human: number;
  readonly agent: number;
  readonly archived: number;
}

interface InjectionDay {
  readonly day: string;
  /** User prompts that ran automatic retrieval. */
  readonly prompts: number;
  /** User prompts that injected at least one Memory. */
  readonly withInjection: number;
  readonly sessionStarts: number;
  /** Memories injected (selected) by prompts and session starts. */
  readonly injectedItems: number;
}

interface DreamingSummary {
  /** The newest scheduled night (manual requests excluded); null before the first nightly run. */
  readonly lastNight: {
    readonly day: string;
    readonly runs: number;
    readonly completed: number;
    readonly failed: number;
    readonly running: number;
    readonly sessions: number;
    /** Memories newly written (stats `apply_written`); null when no run reported it. */
    readonly created: number | null;
    /** Dreaming Memories revised (stats `apply_revised`); null when no run reported it. */
    readonly updated: number | null;
  } | null;
  readonly lastCompletedAt: string | null;
  readonly totalRuns: number;
}

export interface OverviewResult {
  readonly counts: {
    readonly active: number;
    readonly archived: number;
    readonly human: number;
    readonly agent: number;
    readonly global: number;
    readonly project: number;
    readonly private: number;
    readonly reviewDue: number;
    readonly projects: number;
  };
  readonly categories: readonly { readonly category: string; readonly active: number }[];
  readonly growth: readonly GrowthWeek[];
  readonly injections: {
    readonly days: readonly InjectionDay[];
    readonly totals: { readonly prompts: number; readonly withInjection: number; readonly rate: number | null };
  };
  readonly recent: readonly MemorySummary[];
  readonly topInjected: readonly MemorySummary[];
  readonly dreaming: DreamingSummary;
}

/** Monday of the local week containing `iso`, as YYYY-MM-DD. */
function mondayOf(iso: string): string {
  const date = new Date(iso);
  const monday = new Date(date.getFullYear(), date.getMonth(), date.getDate() - ((date.getDay() + 6) % 7));
  return localDay(monday.toISOString());
}

/** The Mondays of the last `count` local weeks, oldest first, ending with the current week. */
function recentWeeks(now: string, count: number): string[] {
  const current = new Date(`${mondayOf(now)}T00:00:00`);
  const weeks: string[] = [];
  for (let offset = count - 1; offset >= 0; offset -= 1) {
    const monday = new Date(current.getFullYear(), current.getMonth(), current.getDate() - offset * 7);
    weeks.push(localDay(monday.toISOString()));
  }
  return weeks;
}

function isValidInstant(value: string | null): value is string {
  return value !== null && !Number.isNaN(Date.parse(value));
}

function growthSeries(summaries: readonly MemorySummary[], now: string): GrowthWeek[] {
  const weeks = recentWeeks(now, growthWeeks);
  const buckets = new Map(weeks.map((week) => [week, { week, human: 0, agent: 0, archived: 0 }]));
  for (const memory of summaries) {
    if (memory.lifecycle === "tombstone") continue;
    if (isValidInstant(memory.createdAt)) {
      const bucket = buckets.get(mondayOf(memory.createdAt));
      if (bucket !== undefined) {
        if (memory.authority === "human_authored") bucket.human += 1;
        else bucket.agent += 1;
      }
    }
    if (memory.lifecycle === "archived" && isValidInstant(memory.archivedAt)) {
      const bucket = buckets.get(mondayOf(memory.archivedAt));
      if (bucket !== undefined) bucket.archived += 1;
    }
  }
  return weeks.map((week) => buckets.get(week) ?? { week, human: 0, agent: 0, archived: 0 });
}

const receiptRowSchema = z.object({
  caller_kind: z.enum(["user_prompt", "session_start"]),
  created_at: z.string(),
  selected: z.number().int().nonnegative()
});

async function injectionSeries(context: DashboardContext, now: string): Promise<OverviewResult["injections"]> {
  const days = recentDays(now, injectionDays);
  const since = sinceDays(now, injectionDays);
  const rows = await context.read((database) => database.prepare(
    `SELECT receipt.caller_kind AS caller_kind, receipt.created_at AS created_at,
            (SELECT COUNT(*) FROM retrieval_receipt_items AS item
             WHERE item.receipt_id = receipt.receipt_id AND item.outcome = 'selected') AS selected
     FROM retrieval_receipts AS receipt
     WHERE receipt.created_at >= ? AND receipt.caller_kind IN ('user_prompt', 'session_start')`
  ).all(since).map((row) => receiptRowSchema.parse(row)));
  const buckets = new Map(days.map((day) => [day, { day, prompts: 0, withInjection: 0, sessionStarts: 0, injectedItems: 0 }]));
  for (const row of rows) {
    const bucket = buckets.get(localDay(row.created_at));
    if (bucket === undefined) continue;
    bucket.injectedItems += row.selected;
    if (row.caller_kind === "user_prompt") {
      bucket.prompts += 1;
      if (row.selected > 0) bucket.withInjection += 1;
    } else {
      bucket.sessionStarts += 1;
    }
  }
  const series = days.map((day) => buckets.get(day) ?? { day, prompts: 0, withInjection: 0, sessionStarts: 0, injectedItems: 0 });
  const prompts = series.reduce((sum, day) => sum + day.prompts, 0);
  const withInjection = series.reduce((sum, day) => sum + day.withInjection, 0);
  return { days: series, totals: { prompts, withInjection, rate: prompts === 0 ? null : withInjection / prompts } };
}

const dreamRowSchema = z.object({
  stage: z.string(),
  stats_json: z.string()
});

function statNumber(stats: Record<string, unknown>, ...keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = stats[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function parseStats(source: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(source);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

async function dreamingSummary(context: DashboardContext): Promise<DreamingSummary> {
  return context.read((database) => {
    const totals = database.prepare(
      "SELECT COUNT(*) AS total, MAX(CASE WHEN stage = 'completed' THEN completed_at END) AS last_completed_at FROM dream_runs"
    ).get();
    const totalRuns = z.number().int().parse(totals?.total ?? 0);
    const lastCompletedAt = z.string().nullable().parse(totals?.last_completed_at ?? null);
    // Nightly runs are scheduled for a calendar day; manual requests use `requested:<instant>:<id>`.
    const nightly = "scheduled_for GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'";
    const day = z.string().nullable().parse(
      database.prepare(`SELECT MAX(substr(scheduled_for, 1, 10)) AS day FROM dream_runs WHERE ${nightly}`).get()?.day ?? null
    );
    if (day === null) return { lastNight: null, lastCompletedAt, totalRuns };
    const runs = database.prepare(
      `SELECT stage, stats_json FROM dream_runs WHERE ${nightly} AND substr(scheduled_for, 1, 10) = ?`
    ).all(day).map((row) => dreamRowSchema.parse(row));
    let created: number | null = null;
    let updated: number | null = null;
    let sessions = 0;
    for (const run of runs) {
      const stats = parseStats(run.stats_json);
      const written = statNumber(stats, "apply_written", "created");
      const revised = statNumber(stats, "apply_revised", "updated");
      if (written !== undefined) created = (created ?? 0) + written;
      if (revised !== undefined) updated = (updated ?? 0) + revised;
      sessions += statNumber(stats, "sessions") ?? 0;
    }
    const completed = runs.filter((run) => run.stage === "completed").length;
    const failed = runs.filter((run) => run.stage === "failed").length;
    return {
      lastNight: { day, runs: runs.length, completed, failed, running: runs.length - completed - failed, sessions, created, updated },
      lastCompletedAt,
      totalRuns
    };
  });
}

function byNewest(left: MemorySummary, right: MemorySummary): number {
  return (right.createdAt ?? "").localeCompare(left.createdAt ?? "") || (right.ref ?? 0) - (left.ref ?? 0);
}

async function computeOverview(context: DashboardContext): Promise<OverviewResult> {
  const now = context.now();
  const [summaries, injections, dreaming] = await Promise.all([
    allSummaries(context),
    injectionSeries(context, now),
    dreamingSummary(context)
  ]);
  const active = summaries.filter((memory) => memory.lifecycle === "active");
  const projectIds = new Set(active.flatMap((memory) => memory.scope.kind === "project" && memory.scope.projectId !== null ? [memory.scope.projectId] : []));
  const categoryCounts = new Map<string, number>();
  for (const memory of active) {
    if (memory.category === null || memory.category === "tombstone") continue;
    categoryCounts.set(memory.category, (categoryCounts.get(memory.category) ?? 0) + 1);
  }
  return {
    counts: {
      active: active.length,
      archived: summaries.filter((memory) => memory.lifecycle === "archived").length,
      human: active.filter((memory) => memory.authority === "human_authored").length,
      agent: active.filter((memory) => memory.authority === "agent_derived").length,
      global: active.filter((memory) => memory.scope.kind === "global").length,
      project: active.filter((memory) => memory.scope.kind === "project").length,
      private: active.filter((memory) => memory.sensitivity === "private").length,
      reviewDue: active.filter((memory) => memory.validity === "review_due").length,
      projects: projectIds.size
    },
    categories: memoryCategoryPrecedence.map((category) => ({ category, active: categoryCounts.get(category) ?? 0 })),
    growth: growthSeries(summaries, now),
    injections,
    recent: [...active].sort(byNewest).slice(0, listSize),
    topInjected: active
      .filter((memory) => memory.injections.count > 0)
      .sort((left, right) => right.injections.count - left.injections.count ||
        (right.injections.lastAt ?? "").localeCompare(left.injections.lastAt ?? ""))
      .slice(0, listSize),
    dreaming
  };
}

export const routes: readonly Route[] = [
  {
    method: "GET",
    pattern: "/api/overview",
    name: "overview",
    handler: (_request, context) => context.cached("overview", cacheMilliseconds, () => computeOverview(context))
  }
];
