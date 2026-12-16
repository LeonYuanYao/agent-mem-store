import { createHash } from "node:crypto";
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Temporal } from "@js-temporal/polyfill";

import { classifyLocalSensitivity } from "../contracts/sensitivity.js";
import { openRuntimeDatabase, openRuntimeDatabaseReadOnly } from "../runtime/database.js";
import { skippedProjects, type DreamingConfiguration } from "./config.js";
import { DreamModelError, transientModelErrors, type DreamModel } from "./model.js";
import { projectDisplay } from "./report.js";
import { catchAllProjectIds, sessionHomeParams, sessionHomeSql } from "./session-home.js";
import { readSessionStream } from "./stream.js";

/**
 * Recent work (ADR-0164): dreaming keeps only knowledge that stays true, so a new
 * Session could not tell what the last one was doing. When a Session has been idle
 * for `recent_work_idle_minutes`, one low-effort model call writes a short note of
 * where its work stands; the next Session of the Project starts with the latest
 * notes. Notes live in the runtime database only and expire after `recent_work_days`.
 */

const transcriptCharacters = 20_000;
const summaryCharacters = 400;
// The first prompt gets this many of the Project's latest notes (ADR-0174; two before).
const notesInjected = 3;
const refreshMinutes = 60;
const agentLabels: Readonly<Record<string, string>> = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity" };

function recentWorkMarkerDirectory(runtimeRoot: string): string {
  return join(runtimeRoot, "state", "recent-work-shown");
}

function recentWorkMarkerPath(runtimeRoot: string, sessionId: string): string {
  return join(recentWorkMarkerDirectory(runtimeRoot), createHash("sha256").update(sessionId).digest("hex"));
}

async function pruneRecentWorkMarkers(runtimeRoot: string, cutoffMs: number): Promise<void> {
  const directory = recentWorkMarkerDirectory(runtimeRoot);
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  await Promise.all(entries.map(async (entry) => {
    if (!entry.isFile()) return;
    const path = join(directory, entry.name);
    const info = await stat(path).catch(() => undefined);
    if (info !== undefined && info.mtimeMs < cutoffMs) {
      await unlink(path).catch(() => undefined);
    }
  }));
}

export type RecentWorkStepResult =
  | { readonly state: "idle" }
  | { readonly state: "noted" | "nothing_to_carry" | "failed"; readonly sessionId: string };

export async function runNextRecentWorkStep(request: {
  readonly runtimeRoot: string;
  readonly now: string;
  readonly configuration: DreamingConfiguration;
  readonly model: DreamModel;
}): Promise<RecentWorkStepResult> {
  const summarize = request.model.summarizeWork?.bind(request.model);
  if (!request.configuration.recent_work || summarize === undefined) return { state: "idle" };
  const now = Date.parse(request.now);
  const oldest = new Date(now - request.configuration.recent_work_days * 86_400_000).toISOString();
  const idleBefore = new Date(now - request.configuration.recent_work_idle_minutes * 60_000).toISOString();
  const refreshBefore = new Date(now - refreshMinutes * 60_000).toISOString();
  const database = await openRuntimeDatabase(request.runtimeRoot);
  try {
    database.prepare("DELETE FROM recent_work_notes WHERE through_event_at < ?").run(oldest);
    await pruneRecentWorkMarkers(request.runtimeRoot, now - request.configuration.recent_work_days * 86_400_000);
    // Sessions of Projects under `skip_roots` (ADR-0172), and catch-all Projects when disabled (ADR-0209), get no note.
    const [skippedSet, homeParams] = await Promise.all([
      skippedProjects(database, request.configuration),
      sessionHomeParams(database, request.runtimeRoot)
    ]);
    if (!request.configuration.catch_all_projects) {
      for (const projectId of homeParams.catchAllSet) skippedSet.add(projectId);
    }
    const skipped = JSON.stringify([...skippedSet]);
    // The most recently active idle Session whose work has moved on since its note.
    // Only the latest notes of a Project are injected, so a Session with that many newer notes in its Project is skipped.
    const session = database.prepare(
      `WITH activity AS (
         SELECT session_id, max(created_at) AS last_at, max(agent) AS agent, sum(event_kind = 'UserPromptSubmit') AS prompts
         FROM capture_events WHERE created_at >= ? GROUP BY session_id
       ), located AS (
         SELECT activity.*, ${sessionHomeSql("activity.session_id")} AS project_id
         FROM activity WHERE prompts > 0 AND last_at <= ?
       )
       SELECT located.session_id, located.last_at, located.agent, located.project_id, note.summary AS previous
       FROM located LEFT JOIN recent_work_notes AS note ON note.session_id = located.session_id
       WHERE (note.session_id IS NULL OR note.last_error_code IS NOT NULL OR note.project_id != located.project_id
              OR (note.through_event_at < located.last_at AND note.updated_at <= ?))
         AND (note.next_attempt_at IS NULL OR note.next_attempt_at <= ?)
         AND (located.project_id IS NULL OR located.project_id NOT IN (SELECT value FROM json_each(?)))
         AND (SELECT count(*) FROM recent_work_notes AS newer WHERE newer.project_id = located.project_id
              AND newer.summary != '' AND newer.through_event_at > located.last_at) < ?
       ORDER BY located.last_at DESC LIMIT 1`
    ).get(oldest, homeParams.routesJson, homeParams.catchAllJson, idleBefore, refreshBefore, request.now, skipped, notesInjected);
    if (session === undefined || typeof session.project_id !== "string") return { state: "idle" };
    const projectId = session.project_id;
    const sessionId = String(session.session_id);
    const lastAt = String(session.last_at);
    const stream = readSessionStream(database, { sessionId, until: lastAt, chunkCharacters: 400_000 });
    const transcript = (stream?.chunks ?? []).join("").slice(-transcriptCharacters);
    const previous = typeof session.previous === "string" && session.previous !== "" ? session.previous : undefined;
    const upsert = (summary: string, tokens: number, error?: { code: string; retryAt: string }) => database.prepare(
      `INSERT INTO recent_work_notes(session_id, project_id, agent, summary, through_event_at, tokens, next_attempt_at, last_error_code, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET project_id = excluded.project_id,
         summary = CASE WHEN excluded.last_error_code IS NULL THEN excluded.summary ELSE summary END,
         through_event_at = CASE WHEN excluded.last_error_code IS NULL THEN excluded.through_event_at ELSE through_event_at END,
         tokens = tokens + excluded.tokens, next_attempt_at = excluded.next_attempt_at,
         last_error_code = excluded.last_error_code, updated_at = excluded.updated_at`
    ).run(sessionId, projectId, String(session.agent), summary, lastAt, tokens,
      error?.retryAt ?? null, error?.code ?? null, request.now, request.now);
    if (transcript.trim() === "") {
      upsert("", 0);
      return { state: "nothing_to_carry", sessionId };
    }
    const projectLabel = projectDisplay(database, projectId).label;
    try {
      const note = await summarize({ projectLabel, transcript, ...(previous === undefined ? {} : { previous }) });
      const summary = note.summary.trim().slice(0, summaryCharacters);
      // A note never carries what the sensitivity check would block from capture.
      const keep = note.carryOver && summary !== "" && classifyLocalSensitivity(summary).state === "normal";
      upsert(keep ? summary : "", note.usage.tokens);
      return { state: keep ? "noted" : "nothing_to_carry", sessionId };
    } catch (error) {
      const code = error instanceof DreamModelError ? error.code : "process_failed";
      const delayMinutes = transientModelErrors.includes(code) ? 30 : 6 * 60;
      upsert("", 0, { code, retryAt: new Date(now + delayMinutes * 60_000).toISOString() });
      return { state: "failed", sessionId };
    }
  } finally {
    database.close();
  }
}

export interface RecentWorkCandidate {
  readonly sessionId: string;
  readonly agent: string;
  readonly at: string;
  readonly summary: string;
}

export function formatRecentWorkContext(
  notes: readonly Pick<RecentWorkCandidate, "agent" | "at" | "summary">[],
  timeZone: string
): { readonly text: string; readonly count: number } | undefined {
  if (notes.length === 0) return undefined;
  const lines = notes.map((note) => {
    const at = Temporal.Instant.from(note.at).toZonedDateTimeISO(timeZone);
    const when = `${at.toPlainDate().toString().slice(5)} ${at.toPlainTime().toString().slice(0, 5)}`;
    return `- ${when} · ${agentLabels[note.agent] ?? "Codex"}：${note.summary.replace(/\s*\n\s*/gu, " ")}`;
  });
  return {
    count: notes.length,
    text: ["<memstore-recent-work>",
      "本项目最近其他会话的工作进展（MemStore 根据会话记录自动整理，未经验证，7 天后过期）。只用于衔接；与当前任务无关就忽略，涉及事实时以代码和用户为准。",
      ...lines, "</memstore-recent-work>"].join("\n")
  };
}

async function queryRecentWorkCandidates(request: {
  readonly runtimeRoot: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly now: string;
  readonly configuration: DreamingConfiguration;
}): Promise<readonly RecentWorkCandidate[]> {
  if (!request.configuration.enabled || !request.configuration.recent_work) return [];
  const oldest = new Date(Date.parse(request.now) - request.configuration.recent_work_days * 86_400_000).toISOString();
  const database = await openRuntimeDatabaseReadOnly(request.runtimeRoot);
  try {
    // A Project under `skip_roots` (ADR-0172), or a catch-all Project when disabled (ADR-0209), gets no notes.
    if ((await skippedProjects(database, request.configuration)).has(request.projectId)) return [];
    if (!request.configuration.catch_all_projects && catchAllProjectIds(database).includes(request.projectId)) return [];
    return database.prepare(
      `SELECT session_id, agent, through_event_at, summary FROM recent_work_notes
       WHERE project_id = ? AND session_id != ? AND summary != '' AND through_event_at >= ?
       ORDER BY through_event_at DESC LIMIT ?`
    ).all(request.projectId, request.sessionId, oldest, notesInjected)
      .map((row) => ({
        sessionId: String(row.session_id),
        agent: String(row.agent),
        at: String(row.through_event_at),
        summary: String(row.summary)
      }));
  } finally {
    database.close();
  }
}

/** The SessionStart context: the latest notes of other Sessions of the Project, or undefined. */
export async function recentWorkContext(request: {
  readonly runtimeRoot: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly now: string;
  readonly configuration: DreamingConfiguration;
}): Promise<{ readonly text: string; readonly count: number } | undefined> {
  const notes = await queryRecentWorkCandidates(request);
  return formatRecentWorkContext(notes, request.configuration.timezone);
}

/**
 * Loads up to three candidate recent-work notes when a Session is still on its first prompt
 * and has not yet claimed recent-work delivery (ADR-0203, ADR-0204).
 */
export async function loadFirstPromptRecentWorkCandidates(request: {
  readonly runtimeRoot: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly now: string;
  readonly configuration: DreamingConfiguration;
}): Promise<readonly RecentWorkCandidate[] | undefined> {
  if (!request.configuration.enabled || !request.configuration.recent_work) return undefined;
  const marker = recentWorkMarkerPath(request.runtimeRoot, request.sessionId);
  if (await stat(marker).then(() => true, () => false)) return undefined;
  const database = await openRuntimeDatabaseReadOnly(request.runtimeRoot);
  let capturedPrompts: number;
  let receiptPrompts: number;
  try {
    capturedPrompts = Number(database.prepare(
      "SELECT count(*) AS n FROM capture_events WHERE session_id = ? AND event_kind = 'UserPromptSubmit'"
    ).get(request.sessionId)?.n ?? 0);
    receiptPrompts = Number(database.prepare(
      "SELECT count(*) AS n FROM retrieval_receipts WHERE caller_identity = ? AND caller_kind = 'user_prompt'"
    ).get(`session:${request.sessionId}`)?.n ?? 0);
  } finally {
    database.close();
  }
  if (capturedPrompts > 1 || receiptPrompts > 1) return undefined;
  const notes = await queryRecentWorkCandidates(request);
  return notes.length === 0 ? undefined : notes;
}

/** Atomically claims at-most-once recent-work delivery for a Session (ADR-0203). */
export async function claimRecentWorkDelivery(runtimeRoot: string, sessionId: string): Promise<boolean> {
  const marker = recentWorkMarkerPath(runtimeRoot, sessionId);
  try {
    await mkdir(dirname(marker), { recursive: true, mode: 0o700 });
    await writeFile(marker, "", { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

/**
 * Recent work for the first prompt of a Session: at most once per Session (ADR-0203).
 * Hook capture writes asynchronously through the Inbox, so counting `capture_events`
 * alone lets turns 1 and 2 (or more during Worker idle backoff) both see `<= 1` rows.
 * An exclusive per-session marker file guarantees at-most-once delivery across Hook
 * processes and races, backed by both capture and foreground receipt counts.
 */
export async function firstPromptRecentWork(request: {
  readonly runtimeRoot: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly now: string;
  readonly configuration: DreamingConfiguration;
}): Promise<{ readonly text: string; readonly count: number } | undefined> {
  const notes = await loadFirstPromptRecentWorkCandidates(request);
  if (notes === undefined) return undefined;
  if (!(await claimRecentWorkDelivery(request.runtimeRoot, request.sessionId))) return undefined;
  return formatRecentWorkContext(notes, request.configuration.timezone);
}

/** The hook display line for injected recent work. */
export function recentWorkDisplay(count: number): string {
  return `MemStore：附上本项目最近工作 ${String(count)} 条`;
}
