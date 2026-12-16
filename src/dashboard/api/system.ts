import { execFile } from "node:child_process";
import { access, readFile, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

import { parse } from "smol-toml";

import { adapterDisplaySchema } from "../../configuration/hook-display.js";
import { jevConfigurationSchema } from "../../configuration/jev.js";
import { classifyLocalSensitivity } from "../../contracts/sensitivity.js";
import { defaultDreamingConfiguration } from "../../dreaming/config.js";
import { defaultProjectsConfiguration } from "../../projects/config.js";
import { inspectDoctor } from "../../operations/maintenance.js";
import { inspectStatus } from "../../operations/status.js";
import { foregroundRetrievalSocketPath } from "../../retrieval/foreground-protocol.js";
import type { DashboardContext } from "../context.js";
import { HttpError, queryString, type Route } from "../http.js";
import type { LaunchAgentAdapters } from "../launch-agent.js";

const execFileAsync = promisify(execFile);

/** Loaded on first use: only the system page needs the LaunchAgent helpers. */
const launchAgentModule = () => import("../launch-agent.js");

export const workerLaunchAgentLabel = "com.leonyuanyaoyao.memstore.worker";

/**
 * Machine probes behind `/api/system`. Tests replace them with `setSystemProbes`
 * so a run in a temporary HOME never asks this machine's launchd or sockets.
 */
export interface SystemProbes {
  readonly homeRoot: () => string;
  readonly userId: () => number | undefined;
  /** Whether `launchctl print <service>` finds the job; false on any failure or timeout. */
  readonly isLoaded: (service: string) => Promise<boolean>;
  /** Whether the dashboard on `port` answers its health check. */
  readonly probeDashboard: (port: number, timeoutMilliseconds: number) => Promise<boolean>;
  /** Whether a Unix socket accepts a connection within the timeout. */
  readonly socketReachable: (path: string, timeoutMilliseconds: number) => Promise<boolean>;
}

const defaultProbes: SystemProbes = {
  homeRoot: () => homedir(),
  userId: () => process.getuid?.(),
  isLoaded: async (service) => {
    try {
      await execFileAsync("/bin/launchctl", ["print", service], { timeout: 1_500, maxBuffer: 4 * 1024 * 1024 });
      return true;
    } catch {
      return false;
    }
  },
  probeDashboard: async (port, timeoutMilliseconds) => (await launchAgentModule()).probeDashboard(port, timeoutMilliseconds),
  socketReachable: (path, timeoutMilliseconds) => new Promise<boolean>((resolveProbe) => {
    const socket = createConnection(path);
    let settled = false;
    const finish = (reachable: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolveProbe(reachable);
    };
    const timer = setTimeout(() => { finish(false); }, timeoutMilliseconds);
    socket.once("connect", () => { finish(true); });
    socket.once("error", () => { finish(false); });
  })
};

let probes: SystemProbes = defaultProbes;

/** Replaces some probes (tests only); returns a function that restores the previous ones. */
export function setSystemProbes(overrides: Partial<SystemProbes>): () => void {
  const previous = probes;
  probes = { ...probes, ...overrides };
  return () => { probes = previous; };
}

/** Read-only LaunchAgent adapters over the current probes; the inspection never changes launchd. */
function inspectionAdapters(): LaunchAgentAdapters {
  const refuse = (): Promise<void> => Promise.reject(new Error("The dashboard only inspects LaunchAgents."));
  return {
    isLoaded: (service) => probes.isLoaded(service).catch(() => false),
    bootstrap: refuse,
    bootout: refuse,
    kickstart: refuse,
    probe: (port, timeoutMilliseconds) => probes.probeDashboard(port, timeoutMilliseconds).catch(() => false),
    userId: () => {
      const uid = probes.userId();
      if (uid === undefined) throw new Error("Cannot determine the current user ID.");
      return uid;
    }
  };
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

// ------------------------------------------------------------------ configuration

type ConfigValue = boolean | number | string | readonly string[];

export interface ConfigEntry {
  readonly section: string;
  readonly key: string;
  readonly value: ConfigValue | null;
  /** `file` when config.toml sets it, `default` when MemStore's default applies. */
  readonly source: "file" | "default";
  /** Set when the stored value is not shown (an unexpected type or what looks like a credential). */
  readonly hidden?: "unsupported_type" | "sensitive";
}

/**
 * The only configuration the dashboard shows. Anything else in config.toml, including
 * `[jev].proxy`, credentials and paths to secrets, never leaves the server.
 */
const configAllowlist: readonly { readonly section: string; readonly keys: readonly string[]; readonly defaults: Readonly<Record<string, unknown>> }[] = [
  {
    section: "dreaming",
    keys: ["enabled", "mode", "hour", "timezone", "model", "judge_model", "appraise", "recent_work", "instruction_suggestions", "merge_suggestions", "merge_auto",
      "merge_check_model", "catch_all_projects"],
    defaults: defaultDreamingConfiguration
  },
  {
    section: "jev",
    keys: ["enabled", "threshold", "timeout_ms"],
    defaults: jevConfigurationSchema.parse({})
  },
  {
    section: "adapters",
    keys: [
      "session_start_injection", "session_start_item_limit", "human_authored_only_injection", "dreaming_injection", "subagents_enabled",
      "exec_sessions_enabled", "excluded_roots", "hook_display", "claude_hook_display", "antigravity_hook_display"
    ],
    defaults: adapterDisplaySchema.parse({})
  },
  {
    section: "projects",
    keys: ["container_roots"],
    defaults: defaultProjectsConfiguration
  }
];

function shownValue(value: unknown): { readonly value: ConfigValue | null; readonly hidden?: ConfigEntry["hidden"] } {
  const clean = (text: string): boolean => text.length <= 400 && classifyLocalSensitivity(text).state === "normal";
  if (typeof value === "boolean") return { value };
  if (typeof value === "number" && Number.isFinite(value)) return { value };
  if (typeof value === "string") return clean(value) ? { value } : { value: null, hidden: "sensitive" };
  if (Array.isArray(value) && value.length <= 50 && value.every((item): item is string => typeof item === "string")) {
    return value.every(clean) ? { value: [...value] } : { value: null, hidden: "sensitive" };
  }
  return { value: null, hidden: "unsupported_type" };
}

export async function readConfigSummary(runtimeRoot: string): Promise<{
  readonly path: string;
  readonly present: boolean;
  /** A fixed message when the file cannot be read; the parser's message may quote the file, so it is not passed on. */
  readonly error: string | null;
  readonly entries: readonly ConfigEntry[];
}> {
  const path = join(runtimeRoot, "config.toml");
  let document: Record<string, unknown> = {};
  let present = true;
  let error: string | null = null;
  try {
    document = parse(await readFile(path, "utf8")) as Record<string, unknown>;
  } catch (failure) {
    if ((failure as NodeJS.ErrnoException).code === "ENOENT") present = false;
    else error = "config.toml could not be read or parsed; showing defaults.";
  }
  const entries: ConfigEntry[] = [];
  for (const { section, keys, defaults } of configAllowlist) {
    const raw = document[section];
    const table = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    for (const key of keys) {
      const fromFile = Object.hasOwn(table, key);
      const shown = shownValue(fromFile ? table[key] : defaults[key]);
      entries.push({
        section, key, value: shown.value, source: fromFile ? "file" : "default",
        ...(shown.hidden === undefined ? {} : { hidden: shown.hidden })
      });
    }
  }
  return { path, present, error, entries };
}

// ------------------------------------------------------------------ status

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function pick(source: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (typeof source !== "object" || source === null) return null;
  const from = record(source);
  return Object.fromEntries(keys.map((key) => [key, from[key] ?? null]));
}

/** The facts from `memstore status` a person checks first; the rest stays in the CLI. */
export function trimStatus(status: Awaited<ReturnType<typeof inspectStatus>>): Record<string, unknown> {
  const pipelines = record(status.pipelines);
  const capture = record(pipelines.capture);
  const foreground = record(pipelines.foreground_retrieval);
  const index = record(pipelines.retrieval_index);
  const corpus = record(status.corpus_retention);
  return {
    luna: pick(status.luna, ["state", "reason_category", "pending_operation_count", "blocked_operation_count"]),
    activeIndex: pick(status.active_index, ["document_count", "model_identity", "index_revision_id"]),
    worker: pick(status.worker, ["capture_paused", "worker_paused", "reason", "updated_at", "health_incident"]),
    foreground: {
      health: pick(foreground.health, ["state", "severity", "lastFailureAt", "recentFailureCount", "successSinceFailure", "quietUntil"]),
      socketState: foreground.socket_state ?? null,
      attemptCount: foreground.attempt_count ?? null,
      outcomes: foreground.outcomes ?? null,
      deadlineCount: foreground.deadline_count ?? null
    },
    index: {
      health: pick(index.health, ["state", "severity", "expectedAt"]),
      publishedGeneration: index.published_generation ?? null,
      dirtyGeneration: index.dirty_generation ?? null,
      lastCompletedAt: index.last_completed_at ?? null,
      lastFailedAt: index.last_failed_at ?? null
    },
    backgroundRecovery: {
      active: index.recovery_mode ?? null,
      reasons: index.recovery_reasons ?? [],
      lunaBacklog: index.recovery_luna_backlog_count ?? null,
      captureBacklog: index.recovery_capture_backlog_count ?? null
    },
    capture: {
      unbatchedEventCount: capture.unbatched_event_count ?? null,
      oldestUnbatchedAt: capture.oldest_unbatched_at ?? null,
      inbox: pick(capture.capture_inbox, ["pending_count", "quarantine_count", "capacity_state", "oldest_pending_at", "maximum_pending_count"]),
      sqliteBusyLostCount: capture.sqlite_busy_lost_count ?? null,
      lastSqliteBusyAt: capture.last_sqlite_busy_at ?? null
    },
    candidates: pick(status.candidates, ["waiting_count", "unevaluated_count", "oldest_waiting_at"]),
    governance: pick(status.governance, ["state", "phase", "last_error_category", "next_retry_at", "updated_at"]),
    corpusRetention: {
      ...pick(corpus, ["state", "mode", "activeCount", "activeAgentCount", "remainingExcess", "overdue", "lastRunAt", "nextCheckAt", "lastError"]),
      activeLimit: record(corpus.policy).activeLimit ?? null
    },
    archiveRetention: pick(status.archive_retention, ["archive_months", "archived_count", "last_completed_at", "last_error_code"]),
    receiptRetention: pick(status.injection_receipt_retention, ["retention_days", "receipt_count", "item_count", "last_completed_at", "last_error_code"]),
    capturePayloadRetention: pick(status.capture_payload_retention, ["retained_terminal_event_count", "retained_terminal_bytes", "last_completed_at", "last_error_code"]),
    memoryCapacity: pick(status.memory_capacity, ["pressured_space_count", "hard_limited_space_count", "open_obligation_count"])
  };
}

// ------------------------------------------------------------------ storage

const storageTables = [
  "memory_catalog", "memory_revisions", "projects", "project_roots", "retrieval_receipts", "retrieval_receipt_items",
  "retrieval_documents", "capture_events", "memory_candidates", "luna_operations", "dream_runs", "dream_items",
  "dream_sessions", "recent_work_notes"
] as const;

function readStorage(database: DatabaseSync): { readonly schemaVersion: number | null; readonly tables: readonly { readonly table: string; readonly rows: number }[] } {
  const present = new Set(database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => String(row.name)));
  const tables = storageTables.filter((table) => present.has(table)).map((table) => ({
    table,
    rows: Number(database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count ?? 0)
  }));
  const version = present.has("schema_migrations")
    ? database.prepare("SELECT MAX(version) AS version FROM schema_migrations").get()?.version
    : null;
  return { schemaVersion: typeof version === "number" ? version : null, tables };
}

async function fileSize(path: string): Promise<number | null> {
  return stat(path).then((metadata) => metadata.size, () => null);
}

// ------------------------------------------------------------------ routes

async function workerFacts(context: DashboardContext) {
  const uid = probes.userId();
  const plistPath = join(probes.homeRoot(), "Library", "LaunchAgents", `${workerLaunchAgentLabel}.plist`);
  const socketPath = foregroundRetrievalSocketPath(context.runtimeRoot);
  // A failed probe reads as "not loaded" / "not reachable"; the page must render either way.
  const [installed, launchAgentLoaded, foregroundSocket] = await Promise.all([
    exists(plistPath),
    uid === undefined ? false : probes.isLoaded(`gui/${String(uid)}/${workerLaunchAgentLabel}`).catch(() => false),
    probes.socketReachable(socketPath, 300).catch(() => false)
  ]);
  return { label: workerLaunchAgentLabel, launchAgentPath: plistPath, installed, launchAgentLoaded, foregroundSocket, socketPath };
}

async function launchAgentFacts() {
  try {
    const { inspectDashboardLaunchAgent } = await launchAgentModule();
    return await inspectDashboardLaunchAgent({ homeRoot: probes.homeRoot() }, inspectionAdapters());
  } catch (error) {
    return { installed: false, loaded: false, running: false, url: null, launchAgentPath: null,
      error: error instanceof Error ? error.message : "LaunchAgent inspection failed." };
  }
}

export const routes: readonly Route[] = [
  {
    method: "GET",
    pattern: "/api/system",
    name: "system.show",
    handler: async (_request, context) => {
      const now = context.now();
      const databasePath = join(context.runtimeRoot, "state", "memstore.sqlite");
      // Probe first: the status queries below are synchronous and would hold the event loop past the
      // socket probe's timeout, reporting a live Worker as unreachable.
      const [launchAgent, worker] = await Promise.all([launchAgentFacts(), workerFacts(context)]);
      const [status, storage, config, databaseBytes, walBytes] = await Promise.all([
        // inspectStatus reads the whole Runtime (about a second on live data).
        context.cached("system.status", 30_000, async () => {
          try {
            return { status: trimStatus(await inspectStatus({ runtimeRoot: context.runtimeRoot, vaultRoot: context.vaultRoot })), error: null };
          } catch (error) {
            return { status: null, error: error instanceof Error ? error.message : "Status inspection failed." };
          }
        }),
        context.cached("system.storage", 60_000, () => context.read(readStorage)),
        readConfigSummary(context.runtimeRoot),
        fileSize(databasePath),
        fileSize(`${databasePath}-wal`)
      ]);
      return {
        dashboard: {
          pid: process.pid,
          startedAt: context.startedAt,
          uptimeSeconds: Math.max(0, Math.round((Date.parse(now) - Date.parse(context.startedAt)) / 1_000)),
          nodeVersion: process.version,
          rssMB: Math.round(process.memoryUsage.rss() / 1_048_576),
          runtimeRoot: context.runtimeRoot,
          vaultRoot: context.vaultRoot,
          logPath: join(context.runtimeRoot, "state", "dashboard.log")
        },
        launchAgent,
        worker,
        status: status.status,
        statusError: status.error,
        schemaVersion: storage.schemaVersion,
        storage: { databasePath, databaseBytes, walBytes, tables: storage.tables },
        config
      };
    }
  },
  {
    method: "GET",
    pattern: "/api/system/doctor",
    name: "system.doctor",
    handler: (request, context) => {
      const raw = queryString(request.query, "deep") ?? "0";
      if (raw !== "0" && raw !== "1") throw new HttpError(400, "invalid_request", "deep must be 0 or 1.");
      const deep = raw === "1";
      // The deep check reads every canonical file and runs integrity_check; it can take seconds.
      return context.cached(`system.doctor:${raw}`, 60_000, async () => ({
        deep,
        checkedAt: context.now(),
        ...await inspectDoctor({ runtimeRoot: context.runtimeRoot, vaultRoot: context.vaultRoot, deep, now: context.now() })
      }));
    }
  }
];
