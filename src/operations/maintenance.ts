import { access, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { createConnection } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { parse as parseToml, TomlError } from "smol-toml";
import { parse } from "yaml";
import { z } from "zod";

import { loadConfiguration } from "../configuration/index.js";
import { adapterSettingsSchema } from "../configuration/hook-display.js";
import { jevConfigurationSchema } from "../configuration/jev.js";
import { classifyLocalSensitivity } from "../contracts/sensitivity.js";
import { dreamingConfigurationSchema } from "../dreaming/config.js";
import { temporaryRootPattern } from "../dreaming/repo-map.js";
import { isCatchAllRoot } from "../dreaming/tier.js";
import { projectsConfigurationSchema, resolveContainerRootsDetailed } from "../projects/config.js";
import { readManagedCodexHookStates, type CodexHookStateIssue } from "../integration/codex-hook-state.js";
import { MemStoreCommandError } from "../contracts/envelope.js";
import { inspectCaptureInbox } from "../capture/inbox.js";
import { inspectForegroundAttempts } from "../retrieval/foreground-attempts.js";
import { inspectForegroundHealth } from "../health/foreground.js";
import { foregroundRetrievalSocketPath } from "../retrieval/foreground-protocol.js";
import { inspectIndexHealth } from "../health/index.js";
import { connectionRecoveryCandidateSql, connectionRecoveryCooldownMilliseconds, modelRecoveryEvidenceSql, recoveryCandidateSql, recoveryEvidenceSql, type ModelWorkTable } from "../luna/recovery-policy.js";

export interface DoctorCheck {
  readonly name: string;
  readonly state: "ok" | "info" | "warning" | "error";
  readonly detail: string;
  readonly recoveryCondition?: string;
  readonly nextEvaluationAt?: string | null;
}

const recoveryConditions: Readonly<Record<string, string>> = {
  configuration: "A supported, path-bound read/write configuration loads without last-known-good fallback.",
  managed_worker: "The managed foreground Worker endpoint accepts local connections again.",
  codex_hooks: "Every MemStore Hook is present in the Codex Hook file, and Codex hooks.state at its current position is reviewed and not disabled (re-enable or review it in Codex /hooks).",
  capture_inbox: "The inbox is within capacity, has no quarantined files, and no pending capture older than 15 minutes.",
  sqlite_integrity: "The runtime database opens and SQLite integrity_check returns ok.",
  candidate_pipeline: "No unevaluated waiting Candidate is older than 15 minutes; already evaluated waiting Candidates do not block health.",
  luna_operations: "Actionable blocked operations complete, retry successfully, or receive an explicit resolution; connectivity pauses remain separately visible.",
  governance: "Resolve the reported failure, explicitly retry the blocked run, and complete a successful page review. Capture and recall remain independently available.",
  runtime_config: "[dreaming], [jev], [adapters] and [projects] in <runtime>/config.toml contain only known keys, each with a valid value and non-conflicting container roots.",
  vault_catalog: "Every current catalog entry resolves to a valid Canonical Memory with the expected identity and revision."
};

function doctorState(checks: readonly DoctorCheck[]): "healthy" | "observing" | "degraded" | "error" {
  if (checks.some((check) => check.state === "error")) return "error";
  if (checks.some((check) => check.state === "warning")) return "degraded";
  if (checks.some((check) => check.state === "info")) return "observing";
  return "healthy";
}

function modelRecoveryCheck(database: DatabaseSync, table: ModelWorkTable, name: string, now: string): DoctorCheck {
  const recoverable = `${recoveryCandidateSql(table)}
    AND (last_error_category != 'authentication' OR ${recoveryEvidenceSql(table)})`;
  const row = database.prepare(`SELECT
    SUM(CASE WHEN state = 'blocked' THEN 1 ELSE 0 END) AS blocked,
    SUM(CASE WHEN ${recoverable} THEN 1 ELSE 0 END) AS recoverable,
    MIN(CASE WHEN ${recoverable} THEN updated_at END) AS failure_at,
    SUM(CASE WHEN state != 'blocked' AND last_error_category IS NOT NULL THEN 1 ELSE 0 END) AS retrying
    FROM ${table} WHERE state IN ('pending', 'processing', 'retrying', 'blocked',
      'pending_generation', 'pending_validation', 'processing_generation', 'processing_validation',
      'retrying_generation', 'retrying_validation')`).get();
  const blocked = z.number().parse(row?.blocked ?? 0);
  const waiting = z.number().parse(row?.recoverable ?? 0);
  const retrying = z.number().parse(row?.retrying ?? 0);
  const state = blocked > waiting ? "warning" : waiting + retrying > 0 ? "info" : "ok";
  const after = typeof row?.failure_at === "string"
    ? new Date(Date.parse(row.failure_at) + connectionRecoveryCooldownMilliseconds).toISOString() : null;
  return { name, state,
    detail: state === "warning" ? `${String(blocked - waiting)} blocked tasks require recovery evidence or explicit handling; recovery is limited to two attempts.`
      : state === "info" ? `${String(waiting)} tasks await recovery evidence and cooldown; ${String(retrying)} tasks are retrying. Successful completion is required.`
      : "No blocked or failed model work.",
    ...(state === "ok" ? {} : {
      nextEvaluationAt: after !== null && after > now ? after : null,
      recoveryCondition: "Retryable failures use six fast retries. Recovery requires subsequent model success, healthy state, six-hour cooldown and remaining allowance; exhausted or non-recoverable failures require explicit handling."
    }) };
}

async function foregroundEndpointAcceptsConnections(runtimeRoot: string): Promise<boolean> {
  return new Promise<boolean>((resolveProbe) => {
    const socket = createConnection(foregroundRetrievalSocketPath(runtimeRoot));
    let complete = false;
    const finish = (available: boolean): void => {
      if (complete) return;
      complete = true;
      clearTimeout(timer);
      socket.destroy();
      resolveProbe(available);
    };
    const timer = setTimeout(() => { finish(false); }, 50);
    socket.once("connect", () => { finish(true); });
    socket.once("error", () => { finish(false); });
  });
}

async function inspectManagedWorker(runtimeRoot: string): Promise<DoctorCheck | null> {
  const manifestPath = join(runtimeRoot, "install", "ownership-manifest.json");
  let source: string;
  try {
    source = await readFile(manifestPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const manifest = z.object({ state: z.string() }).parse(JSON.parse(source));
  if (manifest.state !== "installed") return null;
  const available = await foregroundEndpointAcceptsConnections(runtimeRoot);
  return available
    ? {
        name: "managed_worker",
        state: "ok",
        detail: "Managed installation exists and the foreground Worker socket is available."
      }
    : {
        name: "managed_worker",
        state: "warning",
        detail: "Managed installation exists, but the foreground Worker socket is unavailable."
      };
}

async function inspectCodexHooks(runtimeRoot: string): Promise<DoctorCheck | null> {
  const report = await readManagedCodexHookStates(runtimeRoot);
  if (report === null) return null;
  const describe = (issues: readonly CodexHookStateIssue[]): string =>
    issues.map((issue) => issue.key === null ? issue.event : `${issue.event} (${issue.key})`).join(", ");
  const problems = [
    ...(report.missing.length > 0 ? [`missing from the Codex Hook file: ${describe(report.missing)}`] : []),
    ...(report.disabled.length > 0 ? [`disabled in Codex hooks.state: ${describe(report.disabled)}`] : [])
  ];
  if (problems.length > 0) {
    return {
      name: "codex_hooks",
      state: "warning",
      detail: `Codex does not run these MemStore Hooks, so their events are not captured; ${problems.join("; ")}.`
    };
  }
  if (report.unreviewed.length > 0) {
    return {
      name: "codex_hooks",
      state: "info",
      detail: `Codex has no trust entry for these MemStore Hooks and lists them as untrusted until reviewed in /hooks: ${describe(report.unreviewed)}.`
    };
  }
  return {
    name: "codex_hooks",
    state: "ok",
    detail: `${String(report.enabledCount)} MemStore Hooks are enabled in Codex hooks.state; trust hashes are host-owned and not verified.`
  };
}

/**
 * Optional machine-local sections whose invalid content silently falls back to defaults at read time:
 * a strict section is used whole or not at all, and an unknown `[adapters]` key is ignored.
 */
const runtimeSections: readonly { readonly name: string; readonly schema: z.ZodType; readonly effect: string }[] = [
  { name: "dreaming", schema: dreamingConfigurationSchema, effect: "the whole section falls back to its defaults, so dreaming is off" },
  { name: "jev", schema: jevConfigurationSchema, effect: "the whole section is unusable, so Jev filtering is skipped (configuration_unavailable)" },
  { name: "adapters", schema: adapterSettingsSchema.strict(), effect: "unknown keys are ignored and invalid values fall back to their defaults; an invalid session_start_item_limit turns SessionStart injection off" },
  { name: "projects", schema: projectsConfigurationSchema, effect: "the whole section falls back to empty container_roots" }
];

/** A key as written in config.toml, unless it does not look like an ordinary key name. */
function shownKey(key: string): string {
  return /^[A-Za-z0-9_-]{1,64}$/u.test(key) && classifyLocalSensitivity(key).state === "normal" ? key : "<hidden key>";
}

/** Each problem as `[section].key.path: message`; values are never quoted. */
function describeSectionIssue(section: string, issue: z.ZodError["issues"][number]): string[] {
  const at = (path: readonly PropertyKey[]): string => `[${section}]${path.map((part) =>
    typeof part === "number" ? `[${String(part)}]` : `.${shownKey(String(part))}`).join("")}`;
  if (issue.code === "unrecognized_keys") return issue.keys.map((key) => `${at([...issue.path, key])}: unknown key`);
  return [`${at(issue.path)}: ${issue.message}`];
}

async function inspectRuntimeConfig(runtimeRoot: string): Promise<DoctorCheck> {
  let document: Record<string, unknown>;
  try {
    document = z.record(z.string(), z.unknown()).parse(parseToml(await readFile(join(runtimeRoot, "config.toml"), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { name: "runtime_config", state: "ok", detail: "No config.toml; [dreaming], [jev], [adapters] and [projects] use their defaults." };
    }
    // The parser's message can quote the file, so only the position is reported.
    const position = error instanceof TomlError ? ` (line ${String(error.line)}, column ${String(error.column)})` : "";
    return { name: "runtime_config", state: "warning",
      detail: `config.toml cannot be read or parsed${position}; [dreaming], [jev], [adapters] and [projects] fall back to their defaults.` };
  }
  const problems: string[] = [];
  const present: string[] = [];
  for (const { name, schema, effect } of runtimeSections) {
    if (!Object.hasOwn(document, name)) continue;
    present.push(`[${name}]`);
    const parsed = schema.safeParse(document[name]);
    if (!parsed.success) {
      problems.push(`[${name}] is invalid (${parsed.error.issues.flatMap((issue) => describeSectionIssue(name, issue)).join("; ")}); ${effect}.`);
    }
  }
  if (Object.hasOwn(document, "projects")) {
    const parsedProjects = projectsConfigurationSchema.safeParse(document.projects);
    if (parsedProjects.success && parsedProjects.data.container_roots.length > 0) {
      const { roots: containers, rejected } = await resolveContainerRootsDetailed(parsedProjects.data);
      if (rejected.length > 0) {
        problems.push(`[projects].container_roots ignores ${String(rejected.length)} unsafe root(s) (catch-all or temporary directory).`);
      }
      if (containers.length > 0) {
        const databasePath = join(runtimeRoot, "state", "memstore.sqlite");
        const hasDatabase = await access(databasePath).then(() => true, () => false);
        if (hasDatabase) {
          const database = new DatabaseSync(databasePath, { readOnly: true });
          try {
            const home = homedir();
            const registered = database.prepare("SELECT canonical_root FROM project_roots").all()
              .map((row) => String(row.canonical_root))
              .filter((root) => !isCatchAllRoot(root, home));
            const conflicts = containers.filter((container) =>
              registered.some((root) => container === root || container.startsWith(root.endsWith(sep) ? root : `${root}${sep}`))
            );
            if (conflicts.length > 0) {
              problems.push(`[projects].container_roots has ${String(conflicts.length)} root(s) equal to or inside an existing registered Project root, which would split that Project.`);
            }
          } finally {
            database.close();
          }
        }
      }
    }
  }
  if (problems.length > 0) return { name: "runtime_config", state: "warning", detail: problems.join(" ") };
  return { name: "runtime_config", state: "ok",
    detail: present.length === 0 ? "[dreaming], [jev], [adapters] and [projects] are absent and use their defaults." : `${present.join(", ")} valid; absent sections use their defaults.` };
}

async function inspectProjectRootDrift(database: DatabaseSync): Promise<DoctorCheck | null> {
  const rows = database.prepare("SELECT canonical_root, root_kind FROM project_roots").all();
  let drifted = 0;
  for (const row of rows) {
    const root = String(row.canonical_root);
    if (temporaryRootPattern.test(root)) continue;
    const exists = await stat(root).then((info) => info.isDirectory(), () => false);
    if (!exists) continue;
    const hasGit = await stat(join(root, ".git")).then(() => true, () => false);
    if ((row.root_kind === "git") !== hasGit) drifted += 1;
  }
  if (drifted === 0) return null;
  return {
    name: "project_roots",
    state: "info",
    detail: `${String(drifted)} registered Project root(s) differ from their recorded git/non_git kind on disk; verification uses live disk state.`
  };
}

async function inspectCatalogFiles(database: DatabaseSync, vaultRoot: string): Promise<DoctorCheck> {
  const rows = database.prepare(
    "SELECT memory_id, current_revision_id, canonical_path FROM memory_catalog ORDER BY memory_id"
  ).all();
  for (const row of rows) {
    const memoryId = z.string().parse(row.memory_id);
    const path = resolve(z.string().parse(row.canonical_path));
    const relative = path.slice(resolve(vaultRoot).length + 1);
    if (relative.startsWith("..") || path === resolve(vaultRoot)) {
      return { name: "vault_catalog", state: "error", detail: `Catalog path escapes Vault for ${memoryId}.` };
    }
    try {
      const source = await readFile(path, "utf8");
      const match = /^---\n([\s\S]*?)\n---\n/u.exec(source);
      if (match?.[1] === undefined) throw new Error("frontmatter_missing");
      const frontmatter = z.object({
        memstore: z.object({
          memory_id: z.literal(memoryId),
          revision_id: z.literal(z.string().parse(row.current_revision_id))
        })
      }).parse(parse(match[1]));
      void frontmatter;
    } catch {
      return { name: "vault_catalog", state: "error", detail: `Canonical Memory is unavailable or invalid for ${memoryId}.` };
    }
  }
  return { name: "vault_catalog", state: "ok", detail: `${String(rows.length)} catalog entries validated.` };
}

export async function inspectDoctor(request: {
  readonly runtimeRoot: string;
  readonly vaultRoot: string;
  readonly deep: boolean;
  readonly now?: string;
}): Promise<{
  readonly state: "healthy" | "observing" | "degraded" | "error";
  readonly repaired: false;
  readonly checks: readonly DoctorCheck[];
}> {
  const runtimeRoot = resolve(request.runtimeRoot);
  const vaultRoot = resolve(request.vaultRoot);
  const now = request.now === undefined
    ? new Date().toISOString()
    : z.iso.datetime().parse(request.now);
  const checks: DoctorCheck[] = [];
  try {
    const configuration = await loadConfiguration({ runtimeRoot, vaultRoot });
    checks.push(configuration.mode === "read_write"
      ? {
          name: "configuration",
          state: configuration.recovery === undefined ? "ok" : "warning",
          detail: configuration.recovery === undefined
            ? "Configuration is supported and path-bound."
            : "Configuration is using last-known-good recovery."
        }
      : { name: "configuration", state: "warning", detail: "Configuration requires a newer MemStore version." });
  } catch (error) {
    checks.push({
      name: "configuration",
      state: "error",
      detail: error instanceof Error ? error.message : "Configuration inspection failed."
    });
  }
  try {
    checks.push(await inspectRuntimeConfig(runtimeRoot));
  } catch (error) {
    checks.push({
      name: "runtime_config",
      state: "warning",
      detail: error instanceof Error ? `Runtime configuration inspection failed: ${error.message}` : "Runtime configuration inspection failed."
    });
  }

  if (request.deep) {
    try {
      const managedWorker = await inspectManagedWorker(runtimeRoot);
      if (managedWorker !== null) checks.push(managedWorker);
    } catch (error) {
      checks.push({
        name: "managed_worker",
        state: "error",
        detail: error instanceof Error ? error.message : "Managed Worker inspection failed."
      });
    }
    try {
      const codexHooks = await inspectCodexHooks(runtimeRoot);
      if (codexHooks !== null) checks.push(codexHooks);
    } catch (error) {
      checks.push({
        name: "codex_hooks",
        state: "warning",
        detail: error instanceof Error ? `Codex Hook state inspection failed: ${error.message}` : "Codex Hook state inspection failed."
      });
    }
  }

  try {
    const attempts = await inspectForegroundAttempts(runtimeRoot);
    const health = await inspectForegroundHealth(runtimeRoot, now);
    checks.push({
      name: "foreground_retrieval",
      state: health.severity,
      recoveryCondition: health.recoveryCondition,
      nextEvaluationAt: health.quietUntil !== null && health.quietUntil > now ? health.quietUntil : null,
      detail: `${health.state}; ${String(health.recentFailureCount)} failures in 15 minutes; ${String(health.successSinceFailure)} completed requests since last failure (${health.lastFailureAt ?? "none"}). ${health.recoveryCondition} ${String(attempts.deadlineCount)} lifetime deadlines across ${String(attempts.totalCount)} retained attempts.`
    });
  } catch (error) {
    checks.push({
      name: "foreground_retrieval",
      state: "error",
      detail: error instanceof Error ? error.message : "Foreground retrieval inspection failed."
    });
  }

  try {
    const health = await inspectIndexHealth(runtimeRoot, now);
    const generation = health.generation;
    checks.push({
      name: "retrieval_catalog_generation",
      state: health.severity,
      recoveryCondition: health.recoveryCondition,
      nextEvaluationAt: health.expectedAt,
      detail: `${health.state}: Retrieval catalog generation ${String(generation.publishedGeneration)}/${String(generation.dirtyGeneration)} published; expected by ${health.expectedAt ?? "not scheduled"}. ${health.recoveryCondition}`
    });
  } catch (error) {
    checks.push({
      name: "retrieval_catalog_generation",
      state: "error",
      detail: error instanceof Error ? error.message : "Retrieval catalog generation inspection failed."
    });
  }

  try {
    const inbox = await inspectCaptureInbox(runtimeRoot);
    const stale = inbox.oldestPendingAt !== null &&
      Date.parse(now) - Date.parse(inbox.oldestPendingAt) >= 15 * 60 * 1_000;
    const warning = inbox.quarantineCount > 0 || stale ||
      inbox.capacityState !== "available";
    checks.push({
      name: "capture_inbox",
      state: warning ? "warning" : "ok",
      detail: `${String(inbox.pendingCount)}/${String(inbox.maximumPendingCount)} pending Capture dispositions using ${String(inbox.pendingBytes)}/${String(inbox.maximumPendingBytes)} bytes; ${String(inbox.quarantineCount)} quarantined; oldest pending: ${inbox.oldestPendingAt ?? "none"}.`
    });
  } catch (error) {
    checks.push({
      name: "capture_inbox",
      state: "error",
      detail: error instanceof Error ? error.message : "Capture Inbox inspection failed."
    });
  }

  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(join(runtimeRoot, "state", "memstore.sqlite"), { readOnly: true });
    const integrity = z.string().parse(database.prepare("PRAGMA integrity_check").get()?.integrity_check);
    checks.push({
      name: "sqlite_integrity",
      state: integrity === "ok" ? "ok" : "error",
      detail: integrity
    });
    const candidates = database.prepare(
      `SELECT COUNT(*) AS waiting_count,
              SUM(CASE WHEN successful_evaluation_at IS NULL THEN 1 ELSE 0 END)
                AS unevaluated_count,
              MIN(CASE WHEN successful_evaluation_at IS NULL THEN created_at END)
                AS oldest_unevaluated_at
       FROM memory_candidates WHERE state = 'waiting'`
    ).get();
    const semantic = database.prepare(
      `SELECT COUNT(*) AS count FROM luna_operations
       WHERE operation_kind = 'semantic_assessment'
         AND state IN ('pending', 'processing', 'retrying', 'blocked')`
    ).get();
    // Unresolved authentication remains actionable until the configured model
    // actually recovers; merely making a task eligible must not hide a bad login.
    const observableRecoverySql = `${connectionRecoveryCandidateSql}
      AND (last_error_category != 'authentication' OR ${modelRecoveryEvidenceSql})`;
    const lunaOperations = database.prepare(
      `SELECT COUNT(*) AS active_count,
              SUM(CASE WHEN state = 'blocked' THEN 1 ELSE 0 END) AS blocked_count,
              SUM(CASE WHEN state = 'processing' AND connection_recovery_count > 0
                       THEN 1 ELSE 0 END) AS recovering_count,
              SUM(CASE WHEN ${observableRecoverySql} THEN 1 ELSE 0 END)
                AS offline_blocked_count,
              MIN(CASE WHEN ${observableRecoverySql} THEN updated_at END)
                AS earliest_recovery_failure_at
       FROM luna_operations
       WHERE state IN ('pending', 'processing', 'retrying', 'blocked')`
    ).get();
    const waitingCount = z.number().int().nonnegative().parse(candidates?.waiting_count);
    const unevaluatedCount = z.number().int().nonnegative().parse(candidates?.unevaluated_count ?? 0);
    const semanticCount = z.number().int().nonnegative().parse(semantic?.count);
    const oldestUnevaluatedAt = typeof candidates?.oldest_unevaluated_at === "string"
      ? candidates.oldest_unevaluated_at
      : null;
    const stale = oldestUnevaluatedAt !== null &&
      Date.parse(now) - Date.parse(oldestUnevaluatedAt) >= 15 * 60 * 1_000;
    checks.push({
      name: "candidate_pipeline",
      state: stale ? "warning" : "ok",
      detail: waitingCount === 0
        ? "No Candidate is waiting."
        : `${String(waitingCount)} Candidates are waiting; ${String(unevaluatedCount)} are unevaluated and ${String(semanticCount)} semantic assessments are active. Oldest unevaluated: ${oldestUnevaluatedAt ?? "none"}.`
    });
    const activeLunaOperationCount = z.number().int().nonnegative().parse(
      lunaOperations?.active_count
    );
    const blockedLunaOperationCount = z.number().int().nonnegative().parse(
      lunaOperations?.blocked_count ?? 0
    );
    const offlineBlockedLunaOperationCount = z.number().int().nonnegative().parse(
      lunaOperations?.offline_blocked_count ?? 0
    );
    const actionableBlockedLunaOperationCount = blockedLunaOperationCount - offlineBlockedLunaOperationCount;
    const recoveringLunaOperationCount = z.number().int().nonnegative().parse(
      lunaOperations?.recovering_count ?? 0
    );
    const recoveryAfter = typeof lunaOperations?.earliest_recovery_failure_at === "string"
      ? new Date(Date.parse(lunaOperations.earliest_recovery_failure_at) + connectionRecoveryCooldownMilliseconds).toISOString()
      : null;
    checks.push({
      name: "luna_operations",
      state: actionableBlockedLunaOperationCount > 0 ? "warning"
        : offlineBlockedLunaOperationCount > 0 || recoveringLunaOperationCount > 0 ? "info" : "ok",
      ...(offlineBlockedLunaOperationCount > 0 ? {
        nextEvaluationAt: recoveryAfter !== null && recoveryAfter > now ? recoveryAfter : null,
        recoveryCondition: "A successful model operation after the failure, healthy model state, and six-hour cooldown; at most two single-attempt recovery probes."
      } : {}),
      detail: actionableBlockedLunaOperationCount > 0
        ? `${String(actionableBlockedLunaOperationCount)} blocked actionable of ${String(activeLunaOperationCount)} active Luna operations; automatic retries stopped. Authentication recovery requires subsequent model success and remaining recovery allowance; otherwise explicit handling is required.`
        : offlineBlockedLunaOperationCount > 0
          ? `${String(offlineBlockedLunaOperationCount)} Luna operations await recovery evidence and cooldown (not before ${recoveryAfter ?? "unknown"}); timeout alone does not prove a network outage. Local capture and recall remain available.`
          : recoveringLunaOperationCount > 0
            ? `${String(recoveringLunaOperationCount)} Luna recovery attempts are processing; completion is required to establish operation recovery.`
          : blockedLunaOperationCount > 0
            ? `${String(blockedLunaOperationCount)} blocked Luna operations require classification.`
        : `${String(activeLunaOperationCount)} active Luna operations; none blocked.`
    });
    const governance = database.prepare(
      `SELECT run_id, current_phase, state, last_error_category, next_retry_at
       FROM governance_runs WHERE state IN ('pending', 'processing', 'retrying', 'blocked')
       ORDER BY CASE state WHEN 'blocked' THEN 0 WHEN 'retrying' THEN 1 ELSE 2 END, created_at LIMIT 1`
    ).get();
    const governanceRecovery = modelRecoveryCheck(database, "governance_runs", "governance", now);
    const governanceRecovering = governance !== undefined &&
      (governance.state === "retrying" || governance.last_error_category !== null);
    checks.push({
      ...governanceRecovery,
      detail: governance === undefined ? "No outstanding governance run."
        : `Governance ${String(governance.run_id)} (${String(governance.current_phase)}) is ${String(governance.state)}; last failure: ${String(governance.last_error_category ?? "none")}. Capture and recall are checked independently.`,
      ...(governanceRecovering && governance.state !== "blocked" ? {
        nextEvaluationAt: z.string().nullable().parse(governance.next_retry_at),
        recoveryCondition: "The scheduled governance retry must complete a successful page review; requeueing alone does not establish recovery."
      } : {})
    });
    checks.push(modelRecoveryCheck(database, "memory_quality_items", "memory_quality", now));
    checks.push(modelRecoveryCheck(database, "memory_duplicate_clusters", "memory_duplicates", now));
    const rootDrift = await inspectProjectRootDrift(database);
    if (rootDrift !== null) checks.push(rootDrift);
    if (request.deep) checks.push(await inspectCatalogFiles(database, vaultRoot));
  } catch (error) {
    checks.push({
      name: "sqlite_integrity",
      state: "error",
      detail: error instanceof Error ? error.message : "Runtime database inspection failed."
    });
  } finally {
    database?.close();
  }
  return { state: doctorState(checks), repaired: false, checks: checks.map(check => {
    const condition = recoveryConditions[check.name];
    return check.state !== "ok" && check.recoveryCondition === undefined && condition !== undefined
      ? { ...check, recoveryCondition: condition } : check;
  }) };
}

export async function retryOperation(request: {
  readonly runtimeRoot: string;
  readonly operationId: string;
  readonly requestedAt: string;
  readonly preview: boolean;
}): Promise<
  | { readonly state: "preview"; readonly dryRun: true; readonly wouldRetry: true; readonly operationId: string }
  | {
      readonly state: "queued";
      readonly operationId: string;
      readonly retryEpoch: number;
      readonly lifetimeAttemptCount: number;
    }
  | { readonly state: "queued"; readonly kind: "governance"; readonly operationId: string; readonly lifetimeAttemptCount: number }
> {
  const requestedAt = z.iso.datetime().parse(request.requestedAt);
  const operationId = z.string().min(1).parse(request.operationId);
  const path = join(resolve(request.runtimeRoot), "state", "memstore.sqlite");
  await access(path);
  const database = new DatabaseSync(path, { readOnly: request.preview });
  try {
    const row = database.prepare(
      "SELECT state, retry_epoch, attempt_count FROM luna_operations WHERE operation_id = ?"
    ).get(operationId);
    if (row === undefined) {
      const run = database.prepare("SELECT state, attempt_count FROM governance_runs WHERE run_id = ?").get(operationId);
      if (run === undefined) throw new MemStoreCommandError("operation_not_found", "Operation does not exist.");
      if (run.state !== "blocked" && run.state !== "retrying") {
        throw new MemStoreCommandError("operation_not_retryable", "Only blocked or retrying governance runs can be manually retried.");
      }
      if (request.preview) return { state: "preview", dryRun: true, wouldRetry: true, operationId };
      const updated = database.prepare(
        `UPDATE governance_runs SET state = 'pending', consecutive_failure_count = 0, connection_recovery_count = 0,
           next_retry_at = NULL, updated_at = ?
         WHERE run_id = ? AND state IN ('blocked', 'retrying')`
      ).run(requestedAt, operationId);
      if (updated.changes !== 1) throw new MemStoreCommandError("operation_not_retryable", "Governance state changed before retry.");
      // Keep frozen inputs, applied pages, coverage and lifetime attempts intact.
      return { state: "queued", kind: "governance", operationId,
        lifetimeAttemptCount: z.number().int().nonnegative().parse(run.attempt_count) };
    }
    const state = z.string().parse(row.state);
    if (state !== "blocked" && state !== "retrying") {
      throw new MemStoreCommandError(
        "operation_not_retryable",
        "Only blocked or retrying Luna operations can be manually retried."
      );
    }
    if (request.preview) {
      return { state: "preview", dryRun: true, wouldRetry: true, operationId };
    }
    database.prepare(
      `UPDATE luna_operations
       SET state = 'pending', next_retry_at = NULL, lease_token = NULL,
           leased_by = NULL, lease_until = NULL,
           retry_epoch = retry_epoch + 1, epoch_attempt_count = 0, connection_recovery_count = 0,
           updated_at = ?
       WHERE operation_id = ? AND state IN ('blocked', 'retrying')`
    ).run(requestedAt, operationId);
    return {
      state: "queued",
      operationId,
      retryEpoch: z.number().int().nonnegative().parse(row.retry_epoch) + 1,
      lifetimeAttemptCount: z.number().int().nonnegative().parse(row.attempt_count)
    };
  } finally {
    database.close();
  }
}
