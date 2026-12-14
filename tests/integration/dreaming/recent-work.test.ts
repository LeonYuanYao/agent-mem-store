import { mkdir, mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";

import { captureEvent } from "../../../src/capture/index.js";
import { dreamingConfigurationSchema } from "../../../src/dreaming/config.js";
import { DreamModelError, type DreamModel } from "../../../src/dreaming/model.js";
import { firstPromptRecentWork, runNextRecentWorkStep } from "../../../src/dreaming/recent-work.js";
import { resolveProject } from "../../../src/projects/index.js";
import { openRuntimeDatabase } from "../../../src/runtime/database.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

// ADR-0164: an idle Session's work becomes a short note for the next Session of the Project.
test("an idle Session gets a note that the next Session's first prompt receives", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-recent-work-"));
  directories.push(root);
  const runtimeRoot = join(root, "runtime");
  const folder = join(root, "project");
  await mkdir(folder, { recursive: true });
  const project = await resolveProject({ sessionId: "work-a", path: folder, runtimeRoot });
  if (project.status !== "resolved") throw new Error("Project did not resolve.");
  let sequence = 0;
  const capture = (sessionId: string, eventKind: "UserPromptSubmit" | "Stop", payload: Record<string, unknown>) => captureEvent({ runtimeRoot, event: {
    schemaVersion: 1, eventId: `msevent_work_${String(sequence)}`, deduplicationKey: `work:${String(sequence++)}`, agent: "codex",
    eventKind, occurredAt: new Date().toISOString(), projectId: project.projectId, sessionId, payload
  } });
  await capture("work-a", "UserPromptSubmit", { prompt: "把预览的重载逻辑改成按需加载" });
  await capture("work-a", "Stop", { assistantMessage: "已改好 src/preview.ts，还差单元测试。" });
  await capture("work-chat", "UserPromptSubmit", { prompt: "TypeScript 的 satisfies 是什么" });
  const calls: string[] = [];
  let failNext = false;
  const model = {
    summarizeWork(request: { transcript: string }) {
      calls.push(request.transcript);
      if (failNext) { failNext = false; return Promise.reject(new DreamModelError("network", "offline")); }
      const work = request.transcript.includes("重载逻辑");
      return Promise.resolve({ carryOver: work, summary: work ? "在把预览重载改成按需加载：src/preview.ts 已改，下一步补单元测试。" : "", usage: { tokens: 9, seconds: 1 } });
    }
  } as unknown as DreamModel;
  const configuration = dreamingConfigurationSchema.parse({ enabled: true });
  const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
  const step = (minutes: number) => runNextRecentWorkStep({ runtimeRoot, now: at(minutes), configuration, model });

  // Not idle long enough yet.
  await expect(step(5)).resolves.toEqual({ state: "idle" });
  // The newest idle Session first; a plain question has nothing to carry over.
  const first = await step(30);
  const second = await step(30);
  expect([first, second].map((result) => result.state).sort()).toEqual(["noted", "nothing_to_carry"]);
  await expect(step(31)).resolves.toEqual({ state: "idle" });

  // A new Session's first prompt gets the note; the Session it came from and later prompts do not.
  await capture("work-b", "UserPromptSubmit", { prompt: "继续" });
  const recent = await firstPromptRecentWork({ runtimeRoot, projectId: project.projectId, sessionId: "work-b", now: at(40), configuration });
  expect(recent?.count).toBe(1);
  expect(recent?.text).toContain("下一步补单元测试");
  expect(recent?.text).toMatch(/^<memstore-recent-work>/u);
  await expect(firstPromptRecentWork({ runtimeRoot, projectId: project.projectId, sessionId: "work-a", now: at(40), configuration }))
    .resolves.toBeUndefined();
  await capture("work-b", "UserPromptSubmit", { prompt: "再看看测试" });
  await expect(firstPromptRecentWork({ runtimeRoot, projectId: project.projectId, sessionId: "work-b", now: at(40), configuration }))
    .resolves.toBeUndefined();

  // A failed call is retried after its backoff, not on the next step.
  failNext = true;
  await expect(step(70)).resolves.toMatchObject({ state: "failed", sessionId: "work-b" });
  await expect(step(80)).resolves.toEqual({ state: "idle" });
  await expect(step(110)).resolves.toMatchObject({ sessionId: "work-b" });

  // Off by configuration.
  const off = dreamingConfigurationSchema.parse({ enabled: true, recent_work: false });
  await expect(runNextRecentWorkStep({ runtimeRoot, now: at(200), configuration: off, model })).resolves.toEqual({ state: "idle" });
  await expect(firstPromptRecentWork({ runtimeRoot, projectId: project.projectId, sessionId: "work-c", now: at(200), configuration: off }))
    .resolves.toBeUndefined();
});

test("only the Sessions whose notes could still be injected get one", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-recent-work-latest-"));
  directories.push(root);
  const runtimeRoot = join(root, "runtime");
  const folder = join(root, "project");
  await mkdir(folder, { recursive: true });
  const project = await resolveProject({ sessionId: "first", path: folder, runtimeRoot });
  if (project.status !== "resolved") throw new Error("Project did not resolve.");
  for (const [index, sessionId] of ["first", "second", "third", "fourth"].entries()) {
    await captureEvent({ runtimeRoot, event: { schemaVersion: 1, eventId: `msevent_latest_${String(index)}`, deduplicationKey: `latest:${String(index)}`,
      agent: "claude", eventKind: "UserPromptSubmit", occurredAt: new Date().toISOString(), projectId: project.projectId, sessionId,
      payload: { prompt: `${sessionId} 会话的工作` } } });
    await new Promise((done) => setTimeout(done, 5));
  }
  const noted: string[] = [];
  const model = { summarizeWork: (request: { transcript: string }) => {
    noted.push(["first", "second", "third", "fourth"].find((name) => request.transcript.includes(name)) ?? "unknown");
    return Promise.resolve({ carryOver: true, summary: "进行中", usage: { tokens: 1, seconds: 1 } });
  } } as unknown as DreamModel;
  const configuration = dreamingConfigurationSchema.parse({ enabled: true });
  const now = new Date(Date.now() + 30 * 60_000).toISOString();
  for (let step = 0; step < 5; step += 1) await runNextRecentWorkStep({ runtimeRoot, now, configuration, model });
  // Three newer notes already cover the Project: the oldest Session is never summarized.
  expect(noted).toEqual(["fourth", "third", "second"]);
});

// ADR-0172: Sessions of a Project under `skip_roots` get no note, and notes written before are not injected.
test("Projects under skip_roots get no recent-work notes", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-recent-work-skip-"));
  directories.push(root);
  const runtimeRoot = join(root, "runtime");
  const folder = join(root, "runs", "instance");
  await mkdir(folder, { recursive: true });
  const project = await resolveProject({ sessionId: "run-a", path: folder, runtimeRoot });
  if (project.status !== "resolved") throw new Error("Project did not resolve.");
  for (const [index, sessionId] of ["run-a", "run-b"].entries()) {
    await captureEvent({ runtimeRoot, event: { schemaVersion: 1, eventId: `msevent_skip_${String(index)}`, deduplicationKey: `skip:${String(index)}`,
      agent: "codex", eventKind: "UserPromptSubmit", occurredAt: new Date().toISOString(), projectId: project.projectId, sessionId,
      payload: { prompt: `${sessionId} 评测用例` } } });
    await new Promise((done) => setTimeout(done, 5));
  }
  const noted: string[] = [];
  const model = { summarizeWork: (request: { transcript: string }) => {
    noted.push(request.transcript.includes("run-a") ? "run-a" : "run-b");
    return Promise.resolve({ carryOver: true, summary: "评测进行中", usage: { tokens: 1, seconds: 1 } });
  } } as unknown as DreamModel;
  const configuration = dreamingConfigurationSchema.parse({ enabled: true });
  const skipping = { ...configuration, skip_roots: [join(root, "runs")] };
  const now = new Date(Date.now() + 30 * 60_000).toISOString();

  await expect(runNextRecentWorkStep({ runtimeRoot, now, configuration: skipping, model })).resolves.toEqual({ state: "idle" });
  expect(noted).toEqual([]);
  // A note written before the root was skipped is no longer injected.
  await expect(runNextRecentWorkStep({ runtimeRoot, now, configuration, model })).resolves.toMatchObject({ state: "noted", sessionId: "run-b" });
  await captureEvent({ runtimeRoot, event: { schemaVersion: 1, eventId: "msevent_skip_new", deduplicationKey: "skip:new", agent: "codex",
    eventKind: "UserPromptSubmit", occurredAt: now, projectId: project.projectId, sessionId: "run-c", payload: { prompt: "新用例" } } });
  await expect(firstPromptRecentWork({ runtimeRoot, projectId: project.projectId, sessionId: "run-c", now, configuration }))
    .resolves.toMatchObject({ count: 1 });
  await expect(firstPromptRecentWork({ runtimeRoot, projectId: project.projectId, sessionId: "run-d", now, configuration: skipping }))
    .resolves.toBeUndefined();
});

// ADR-0203: Inbox-delayed capture must never cause duplicate recent-work injections across turns or concurrent hooks.
test("firstPromptRecentWork delivers at most once per Session even with Inbox delay and races (ADR-0203)", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-recent-work-once-"));
  directories.push(root);
  const runtimeRoot = join(root, "runtime");
  const folder = join(root, "project");
  await mkdir(folder, { recursive: true });
  const project = await resolveProject({ sessionId: "seed-a", path: folder, runtimeRoot });
  if (project.status !== "resolved") throw new Error("Project did not resolve.");
  const now = new Date().toISOString();
  await captureEvent({
    runtimeRoot,
    event: {
      schemaVersion: 1,
      eventId: "msevent_once_seed",
      deduplicationKey: "once:seed",
      agent: "claude",
      eventKind: "UserPromptSubmit",
      occurredAt: now,
      projectId: project.projectId,
      sessionId: "seed-a",
      payload: { prompt: "准备发布版本" }
    }
  });
  const model = {
    summarizeWork: () => Promise.resolve({ carryOver: true, summary: "准备发布版本，还差冒烟测试。", usage: { tokens: 5, seconds: 1 } })
  } as unknown as DreamModel;
  const configuration = dreamingConfigurationSchema.parse({ enabled: true, recent_work_days: 7 });
  const later = new Date(Date.now() + 30 * 60_000).toISOString();
  await expect(runNextRecentWorkStep({ runtimeRoot, now: later, configuration, model })).resolves.toMatchObject({ state: "noted" });

  // Turn 1: Inbox has not imported capture_events yet (0 rows in SQLite) -> delivers once.
  const turn1 = await firstPromptRecentWork({ runtimeRoot, projectId: project.projectId, sessionId: "delayed-session", now: later, configuration });
  expect(turn1?.count).toBe(1);

  // Turn 2: Turn 1 has now arrived in SQLite (1 row), Turn 2 is still in Inbox -> must NOT repeat.
  await captureEvent({
    runtimeRoot,
    event: {
      schemaVersion: 1,
      eventId: "msevent_once_turn1",
      deduplicationKey: "once:turn1",
      agent: "claude",
      eventKind: "UserPromptSubmit",
      occurredAt: later,
      projectId: project.projectId,
      sessionId: "delayed-session",
      payload: { prompt: "第一轮" }
    }
  });
  await expect(firstPromptRecentWork({ runtimeRoot, projectId: project.projectId, sessionId: "delayed-session", now: later, configuration }))
    .resolves.toBeUndefined();

  // Concurrent race on a fresh Session: atomic exclusive marker ensures exactly one delivery.
  const raced = await Promise.all([
    firstPromptRecentWork({ runtimeRoot, projectId: project.projectId, sessionId: "raced-session", now: later, configuration }),
    firstPromptRecentWork({ runtimeRoot, projectId: project.projectId, sessionId: "raced-session", now: later, configuration }),
    firstPromptRecentWork({ runtimeRoot, projectId: project.projectId, sessionId: "raced-session", now: later, configuration })
  ]);
  expect(raced.filter((item) => item !== undefined)).toHaveLength(1);

  // Fallback check via retrieval_receipts: a session with 2 foreground receipts does not inject even without marker/capture rows.
  const db = await openRuntimeDatabase(runtimeRoot);
  try {
    db.prepare(
      `INSERT INTO retrieval_index_revisions(
         index_revision_id, state, built_at, selected_at, directory_path, manifest_sha256,
         adapter_version, model_identity, artifact_sha256, dimensions, normalization, document_count
       ) VALUES ('msindex_rw_test', 'complete', ?, ?, '/tmp/idx', ?, 'v1', 'm', ?, 2, 'l2', 0)`
    ).run(later, later, "a".repeat(64), "b".repeat(64));
    for (const suffix of ["1", "2"]) {
      db.prepare(
        `INSERT INTO retrieval_receipts(
           receipt_id, caller_kind, caller_identity, query_identity, normalized_query,
           scope_binding, project_id, index_revision_id, rendered_token_count,
           automatic_epoch_total, budget_tier, semantic_stage, rows_examined,
           bucket_page_count, terminal_stop_reason, omitted_item_count,
           omission_details_truncated, latency_ms, created_at
         ) VALUES (?, 'user_prompt', 'session:receipt-only', ?, 'hi', 'project', ?, 'msindex_rw_test', 0, 0, 'normal', 'complete', 0, 0, 'ok', 0, 0, 1, ?)`
      ).run(`msreceipt_rw_${suffix}`, `q_${suffix}`, project.projectId, later);
    }
  } finally {
    db.close();
  }
  await expect(firstPromptRecentWork({ runtimeRoot, projectId: project.projectId, sessionId: "receipt-only", now: later, configuration }))
    .resolves.toBeUndefined();

  // Expired marker files are pruned during runNextRecentWorkStep.
  const markerDir = join(runtimeRoot, "state", "recent-work-shown");
  const filesBefore = await readdir(markerDir);
  expect(filesBefore).toHaveLength(2);
  const expiredDate = new Date(Date.now() - 10 * 86_400_000);
  await Promise.all(filesBefore.map((file) => utimes(join(markerDir, file), expiredDate, expiredDate)));
  await runNextRecentWorkStep({ runtimeRoot, now: later, configuration, model });
  expect(await readdir(markerDir)).toHaveLength(0);
});
