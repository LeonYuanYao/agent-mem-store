import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startDashboardServer, type DashboardServer } from "../../src/dashboard/server.js";
import type { EmbeddingAdapter } from "../../src/retrieval/index.js";
import { buildRetrievalIndex } from "../../src/retrieval/index.js";
import { openRuntimeDatabase } from "../../src/runtime/database.js";
import { writeCanonicalMemory, type CanonicalMemory } from "../../src/vault/index.js";
import { makeCanonicalMemory } from "./canonical-memory.js";

export const fixtureProjects = {
  alpha: { id: "msproj_123e4567-e89b-42d3-a456-426614174001", name: "alpha-app", root: "/work/alpha-app" },
  beta: { id: "msproj_123e4567-e89b-42d3-a456-426614174002", name: "beta-service", root: "/work/beta-service" }
} as const;

/** Fixed clock for the fixture: receipts and runs are dated relative to it. */
export const fixtureNow = "2026-12-07T08:00:00.000Z";

function memoryId(index: number): string {
  return `msmem_123e4567-e89b-42d3-a456-4266141790${String(index).padStart(2, "0")}`;
}

function revisionId(index: number): string {
  return `msrev_123e4567-e89b-42d3-a456-4266141791${String(index).padStart(2, "0")}`;
}

function daysBefore(days: number, hours = 0): string {
  return new Date(Date.parse(fixtureNow) - days * 86_400_000 - hours * 3_600_000).toISOString();
}

/** The fixture memories in write order; M:n is index n + 1. */
export const fixtureMemories: readonly {
  readonly body: string;
  readonly summary: string;
  readonly scope: "alpha" | "beta" | "global";
  readonly authority: CanonicalMemory["authority"];
  readonly category: CanonicalMemory["primaryCategory"];
  readonly lifecycle?: CanonicalMemory["lifecycle"];
  readonly sensitivity?: CanonicalMemory["sensitivity"];
  readonly validity?: CanonicalMemory["validity"]["state"];
  readonly createdDaysAgo: number;
}[] = [
  { body: "回复用户时默认使用中文。", summary: "回复语言", scope: "global", authority: "human_authored", category: "preference_constraint", createdDaysAgo: 40 },
  { body: "Run pnpm typecheck before committing alpha-app changes.", summary: "alpha 提交前检查", scope: "alpha", authority: "agent_derived", category: "workflow_environment_toolchain", createdDaysAgo: 20 },
  { body: "The alpha-app worker must never write the database without a lease.", summary: "worker 写库需要 lease", scope: "alpha", authority: "agent_derived", category: "architecture_contract", createdDaysAgo: 12 },
  { body: "beta-service deploys fail when the cache directory is a symlink; resolve it first.", summary: "beta 部署符号链接坑", scope: "beta", authority: "agent_derived", category: "failure_recovery_hazard", createdDaysAgo: 6 },
  { body: "Never print private keys; show fingerprints only.", summary: "不输出私钥", scope: "global", authority: "human_authored", category: "safety_data_integrity", createdDaysAgo: 3 },
  { body: "Old alpha build used make; replaced by pnpm.", summary: "旧的 alpha 构建方式", scope: "alpha", authority: "agent_derived", category: "durable_reference", lifecycle: "archived", createdDaysAgo: 30 },
  { body: "The beta staging account belongs to the platform team.", summary: "beta 账号归属", scope: "beta", authority: "human_authored", category: "durable_reference", sensitivity: "private", createdDaysAgo: 1 },
  { body: "alpha-app tests only run on Node 22.", summary: "alpha 测试的 Node 版本", scope: "alpha", authority: "agent_derived", category: "applicability_limitation", validity: "review_due", createdDaysAgo: 2 }
];

export interface DashboardFixture {
  readonly root: string;
  readonly runtimeRoot: string;
  readonly vaultRoot: string;
  readonly memoryIds: readonly string[];
  readonly dreamRunIds: readonly string[];
  readonly receiptIds: readonly string[];
  cleanup(): Promise<void>;
}

/** A deterministic 4-dimension embedding so semantic features work without the real model. */
export const fixtureEmbeddingAdapter: EmbeddingAdapter = {
  identity: { adapterVersion: "dashboard-fixture-v1", modelIdentity: "dashboard-fixture", artifactSha256: "e".repeat(64), dimensions: 4, normalization: "l2" },
  embed: (texts) => Promise.resolve(texts.map((text) => {
    const vector = [0, 0, 0, 0];
    let index = 0;
    for (const character of text) {
      vector[index % 4] = (vector[index % 4] ?? 0) + (character.codePointAt(0) ?? 0) % 7;
      index += 1;
    }
    const length = Math.hypot(...vector) || 1;
    return vector.map((value) => value / length);
  }))
};

/**
 * Builds an isolated Vault and Runtime with Projects, Memories (human/agent,
 * project/global, archived, private, review-due), injection receipts, dreaming
 * runs and recent-work notes. Never touches an installed MemStore.
 */
export async function createDashboardFixture(options: { readonly withIndex?: boolean } = {}): Promise<DashboardFixture> {
  const root = await mkdtemp(join(tmpdir(), "memstore-dashboard-"));
  const runtimeRoot = join(root, "runtime");
  const vaultRoot = join(root, "vault");
  const memoryIds: string[] = [];
  for (const [index, entry] of fixtureMemories.entries()) {
    const id = memoryId(index);
    memoryIds.push(id);
    const base = makeCanonicalMemory({
      memoryId: id,
      revisionId: revisionId(index),
      body: entry.body,
      authority: entry.authority,
      primaryCategory: entry.category as Exclude<CanonicalMemory["primaryCategory"], "tombstone">,
      lifecycle: entry.lifecycle ?? "active",
      applicability: { summary: entry.summary, conditions: [] },
      validity: { state: entry.validity ?? "valid" },
      scope: entry.scope === "global" ? { kind: "global" } : { kind: "project", projectId: fixtureProjects[entry.scope].id }
    });
    await writeCanonicalMemory({
      runtimeRoot,
      vaultRoot,
      actor: entry.authority === "human_authored" ? "human" : "agent",
      memory: {
        ...base,
        sensitivity: entry.sensitivity ?? "normal",
        createdAt: daysBefore(entry.createdDaysAgo),
        revisedAt: daysBefore(entry.createdDaysAgo),
        provenance: [`session:fixture-session-${String(index)}`]
      }
    });
  }

  const receiptIds: string[] = [];
  const dreamRunIds = ["msdream_fixture-completed", "msdream_fixture-failed"] as const;
  const database = await openRuntimeDatabase(runtimeRoot);
  try {
    for (const project of Object.values(fixtureProjects)) {
      database.prepare(
        "INSERT OR REPLACE INTO projects(project_id, display_name, created_at, last_used_at) VALUES (?, ?, ?, ?)"
      ).run(project.id, project.name, daysBefore(60), daysBefore(0, 2));
      database.prepare(
        "INSERT OR REPLACE INTO project_roots(canonical_root, project_id, root_kind, created_at, last_used_at) VALUES (?, ?, 'git', ?, ?)"
      ).run(project.root, project.id, daysBefore(60), daysBefore(0, 2));
    }
    const insertReceipt = database.prepare(
      `INSERT INTO retrieval_receipts(
         receipt_id, caller_kind, caller_identity, query_identity, normalized_query, scope_binding,
         project_id, rendered_token_count, budget_tier, semantic_stage, empty_reason, latency_ms, created_at, timing_json
       ) VALUES (?, ?, 'fixture', ?, ?, 'project', ?, ?, 'standard', 'complete', ?, ?, ?, ?)`
    );
    const insertItem = database.prepare(
      `INSERT INTO retrieval_receipt_items(
         receipt_id, memory_id, revision_id, rank_ordinal, relevance_band, representation_kind,
         rendered_token_count, score, reasons_json, outcome, omission_reason
       ) VALUES (?, ?, ?, ?, ?, 'compact', 20, ?, '[]', ?, ?)`
    );
    const receipts: readonly {
      readonly kind: "user_prompt" | "session_start" | "explicit";
      readonly query: string;
      readonly days: number;
      readonly selected: readonly number[];
      readonly omitted: readonly number[];
      readonly empty?: string;
      readonly jev?: string;
    }[] = [
      { kind: "user_prompt", query: "how do I commit alpha changes", days: 0, selected: [1, 2], omitted: [3], jev: "filtered" },
      { kind: "user_prompt", query: "部署 beta 失败了", days: 1, selected: [3], omitted: [], jev: "filtered" },
      { kind: "user_prompt", query: "hello", days: 1, selected: [], omitted: [1], empty: "jev_no_relevant_memory", jev: "filtered" },
      { kind: "session_start", query: "", days: 2, selected: [0, 4], omitted: [] },
      { kind: "user_prompt", query: "alpha worker 写库", days: 5, selected: [2], omitted: [], jev: "timeout" },
      { kind: "explicit", query: "private keys", days: 3, selected: [4], omitted: [] }
    ];
    for (const [index, receipt] of receipts.entries()) {
      const id = `msreceipt_fixture-${String(index)}`;
      receiptIds.push(id);
      const timing = receipt.jev === undefined ? {} : { jev: { state: receipt.jev, elapsedMs: 200 + index * 50 }, totalMs: 300 + index * 50 };
      insertReceipt.run(
        id, receipt.kind, `query-${String(index)}`, receipt.query, fixtureProjects.alpha.id,
        receipt.selected.length * 20, receipt.empty ?? null, 120 + index * 40, daysBefore(receipt.days, index), JSON.stringify(timing)
      );
      receipt.selected.forEach((memoryIndex, rank) => {
        insertItem.run(id, memoryIds[memoryIndex] ?? "", revisionId(memoryIndex), rank, "high", 90 - rank, "selected", null);
      });
      receipt.omitted.forEach((memoryIndex, rank) => {
        insertItem.run(id, memoryIds[memoryIndex] ?? "", revisionId(memoryIndex), receipt.selected.length + rank, "weak", 30, "omitted", "weak_relevance");
      });
    }

    const reportDirectory = join(vaultRoot, "_MemStore", "Dreams");
    await mkdir(reportDirectory, { recursive: true });
    const reportPath = join(reportDirectory, "2026-12-07 alpha-app.md");
    await writeFile(reportPath, "# alpha-app 的夜间整理\n\n- 新增 1 条记忆\n- 更新 1 条记忆\n");
    const insertRun = database.prepare(
      `INSERT INTO dream_runs(run_id, project_id, scheduled_for, mode, stage, window_end, attempt_count,
         last_error_code, stats_json, report_path, created_at, updated_at, completed_at)
       VALUES (?, ?, ?, 'apply', ?, ?, 1, ?, ?, ?, ?, ?, ?)`
    );
    insertRun.run(dreamRunIds[0], fixtureProjects.alpha.id, daysBefore(0, 5), "completed", daysBefore(0, 5),
      null, JSON.stringify({ sessions: 3, created: 1, updated: 1 }), reportPath, daysBefore(0, 5), daysBefore(0, 4), daysBefore(0, 4));
    insertRun.run(dreamRunIds[1], fixtureProjects.beta.id, daysBefore(1, 5), "failed", daysBefore(1, 5),
      "model_timeout", JSON.stringify({ sessions: 2 }), null, daysBefore(1, 5), daysBefore(1, 4), null);
    database.prepare(
      `INSERT INTO dream_memories(memory_id, statement_key, scope_kind, project_id, created_run_id, updated_run_id, observation_count, created_at, updated_at)
       VALUES (?, 'alpha-worker-lease', 'project', ?, ?, ?, 2, ?, ?)`
    ).run(memoryIds[2] ?? "", fixtureProjects.alpha.id, dreamRunIds[0], dreamRunIds[0], daysBefore(12), daysBefore(0, 4));
    database.prepare(
      `INSERT INTO recent_work_notes(session_id, project_id, agent, summary, through_event_at, tokens, created_at, updated_at)
       VALUES ('fixture-session-recent', ?, 'claude', '在 alpha-app 里给 worker 加了 lease 检查，测试已通过。', ?, 120, ?, ?)`
    ).run(fixtureProjects.alpha.id, daysBefore(0, 3), daysBefore(0, 3), daysBefore(0, 3));
  } finally {
    database.close();
  }

  if (options.withIndex === true) {
    await buildRetrievalIndex({ runtimeRoot, vaultRoot, adapter: fixtureEmbeddingAdapter, builtAt: fixtureNow });
  }

  return {
    root,
    runtimeRoot,
    vaultRoot,
    memoryIds,
    dreamRunIds,
    receiptIds,
    cleanup: () => rm(root, { recursive: true, force: true })
  };
}

/** Starts a dashboard on a free port over the fixture, with the fixture embedding and clock. */
export function startFixtureDashboard(fixture: DashboardFixture): Promise<DashboardServer> {
  return startDashboardServer({
    runtimeRoot: fixture.runtimeRoot,
    vaultRoot: fixture.vaultRoot,
    port: 0,
    embeddingAdapter: fixtureEmbeddingAdapter,
    now: () => fixtureNow
  });
}

/** Calls the dashboard API like the browser does and returns the parsed envelope. */
export async function callDashboard(
  server: DashboardServer,
  path: string,
  options: { readonly method?: "GET" | "POST"; readonly body?: unknown; readonly headers?: Readonly<Record<string, string>> } = {}
): Promise<{ readonly status: number; readonly body: { readonly ok: boolean; readonly result?: unknown; readonly error?: { readonly code: string; readonly message: string } } }> {
  const method = options.method ?? (options.body === undefined ? "GET" : "POST");
  const response = await fetch(new URL(path, server.url), {
    method,
    headers: method === "POST"
      ? { "Content-Type": "application/json", "X-MemStore-Dashboard": "1", ...options.headers }
      : { "X-MemStore-Dashboard": "1", ...options.headers },
    ...(method === "POST" ? { body: JSON.stringify(options.body ?? {}) } : {})
  });
  return { status: response.status, body: await response.json() as { ok: boolean; result?: unknown; error?: { code: string; message: string } } };
}
