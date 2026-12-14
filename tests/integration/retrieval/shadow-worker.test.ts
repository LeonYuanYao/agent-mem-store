import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";

import { handleCodexHook } from "../../../src/adapters/codex/hook.js";
import { captureEvent } from "../../../src/capture/index.js";
import type { EmbeddingAdapter } from "../../../src/retrieval/index.js";
import { inspectShadowEvaluation, runNextShadowEvaluation } from "../../../src/retrieval/shadow-worker.js";
import { openRuntimeDatabase } from "../../../src/runtime/database.js";
import { runWorkerOnce } from "../../../src/worker/main.js";

const roots: string[] = [];
const projectId = "msproj_123e4567-e89b-42d3-a456-426614174950";

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const embedding: EmbeddingAdapter = {
  identity: {
    adapterVersion: "shadow-worker-fixture-v1",
    modelIdentity: "shadow-worker-fixture",
    artifactSha256: "e".repeat(64),
    dimensions: 2,
    normalization: "l2"
  },
  embed: (texts) => Promise.resolve(texts.map(() => [1, 0]))
};

test("the Worker builds the index and evaluates official Codex Shadow events asynchronously", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-shadow-worker-"));
  roots.push(root);
  const projectRoot = join(root, "project");
  const runtimeRoot = join(root, "runtime");
  const vaultRoot = join(root, "vault");
  await mkdir(projectRoot, { recursive: true });
  await writeFile(join(projectRoot, ".memstore-project"), JSON.stringify({
    schema_version: 1,
    project_id: projectId
  }));

  const start = await handleCodexHook({
    runtimeRoot,
    receivedAt: "2026-08-09T02:00:00.000Z",
    input: {
      hook_event_name: "SessionStart",
      session_id: "shadow-worker-session",
      transcript_path: null,
      cwd: projectRoot,
      model: "gpt-5.6",
      source: "startup"
    }
  });
  const prompt = await handleCodexHook({
    runtimeRoot,
    receivedAt: "2026-08-09T02:00:01.000Z",
    input: {
      hook_event_name: "UserPromptSubmit",
      session_id: "shadow-worker-session",
      turn_id: "shadow-worker-turn",
      transcript_path: null,
      cwd: projectRoot,
      model: "gpt-5.6",
      prompt: "How should durable memory be retrieved?"
    }
  });
  if (!start.captured || !prompt.captured) throw new Error("Expected both Hook events to be captured.");

  await expect(runWorkerOnce({
    runtimeRoot,
    vaultRoot,
    workerId: "shadow-worker",
    now: "2026-08-09T02:01:00.000Z",
    workerStartedAt: "2026-08-09T02:01:00.000Z",
    adapters: { embedding }
  })).resolves.toMatchObject({
    state: "worked",
    activities: ["capture-inbox:imported:2", "retrieval-index:published", "shadow:completed"]
  });
  await expect(inspectShadowEvaluation(runtimeRoot, start.eventId)).resolves.toMatchObject({
    state: "completed",
    attemptCount: 1
  });

  await expect(runWorkerOnce({
    runtimeRoot,
    vaultRoot,
    workerId: "shadow-worker",
    now: "2026-08-09T02:01:01.000Z",
    workerStartedAt: "2026-08-09T02:01:00.000Z",
    adapters: { embedding }
  })).resolves.toMatchObject({
    state: "worked",
    activities: ["shadow:completed"]
  });
  await expect(inspectShadowEvaluation(runtimeRoot, prompt.eventId)).resolves.toMatchObject({
    state: "completed",
    attemptCount: 1
  });

  await expect(runWorkerOnce({
    runtimeRoot,
    vaultRoot,
    workerId: "shadow-worker",
    now: "2026-08-09T02:01:02.000Z",
    workerStartedAt: "2026-08-09T02:01:00.000Z",
    adapters: { embedding }
  })).resolves.toEqual({ state: "idle" });
});

test("Shadow skips non-prompt explicit extraction payloads and ignores non-Codex hosts (ADR-0202)", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-shadow-worker-eligible-"));
  roots.push(root);
  const runtimeRoot = join(root, "runtime");
  const vaultRoot = join(root, "vault");

  await captureEvent({
    runtimeRoot,
    event: {
      schemaVersion: 1,
      eventId: "msevent_claude_prompt_1",
      deduplicationKey: "claude:prompt-1",
      agent: "claude",
      eventKind: "UserPromptSubmit",
      occurredAt: "2026-12-14T04:00:00.000Z",
      projectId,
      sessionId: "claude-session",
      payload: { prompt: "Claude sessions never run in Shadow mode." }
    }
  });
  await captureEvent({
    runtimeRoot,
    event: {
      schemaVersion: 1,
      eventId: "msevent_antigravity_prompt_1",
      deduplicationKey: "antigravity:prompt-1",
      agent: "antigravity",
      eventKind: "UserPromptSubmit",
      occurredAt: "2026-12-14T04:00:01.000Z",
      projectId,
      sessionId: "agy-session",
      payload: { prompt: "Antigravity sessions never run in Shadow mode." }
    }
  });
  await captureEvent({
    runtimeRoot,
    event: {
      schemaVersion: 1,
      eventId: "msexplicit_file_extract_1",
      deduplicationKey: "explicit-file:1",
      agent: "codex",
      eventKind: "UserPromptSubmit",
      occurredAt: "2026-12-14T04:00:02.000Z",
      projectId,
      sessionId: "explicit-file:hash",
      payload: { path: "/tmp/doc.md", body: "body", explicitExtraction: true }
    }
  });
  await captureEvent({
    runtimeRoot,
    event: {
      schemaVersion: 1,
      eventId: "msevent_codex_malformed_1",
      deduplicationKey: "codex:malformed-1",
      agent: "codex",
      eventKind: "UserPromptSubmit",
      occurredAt: "2026-12-14T04:00:03.000Z",
      projectId,
      sessionId: "codex-malformed",
      payload: { path: "/tmp/other.md", body: "no prompt string" }
    }
  });

  // Malformed Codex payload is settled once as skipped (never stuck in retrying).
  await expect(runNextShadowEvaluation({
    runtimeRoot,
    vaultRoot,
    adapter: embedding,
    now: "2026-12-14T04:01:00.000Z"
  })).resolves.toEqual({
    state: "skipped",
    eventId: "msevent_codex_malformed_1",
    reason: "non_prompt_payload"
  });
  await expect(inspectShadowEvaluation(runtimeRoot, "msevent_codex_malformed_1")).resolves.toMatchObject({
    state: "skipped",
    lastErrorCode: "non_prompt_payload",
    attemptCount: 1
  });

  // Claude, Antigravity and new msexplicit_* events are never claimed at all.
  await expect(runNextShadowEvaluation({
    runtimeRoot,
    vaultRoot,
    adapter: embedding,
    now: "2026-12-14T04:01:01.000Z"
  })).resolves.toEqual({ state: "empty" });
  await expect(inspectShadowEvaluation(runtimeRoot, "msevent_claude_prompt_1")).resolves.toBeUndefined();
  await expect(inspectShadowEvaluation(runtimeRoot, "msevent_antigravity_prompt_1")).resolves.toBeUndefined();
  await expect(inspectShadowEvaluation(runtimeRoot, "msexplicit_file_extract_1")).resolves.toBeUndefined();
});

test("Active installations stop background Shadow evaluation and settle legacy retrying rows (ADR-0202)", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-shadow-worker-active-"));
  roots.push(root);
  const runtimeRoot = join(root, "runtime");
  const vaultRoot = join(root, "vault");
  await mkdir(join(runtimeRoot, "cutover", "cutover-2026-08-25"), { recursive: true });
  await writeFile(
    join(runtimeRoot, "cutover", "cutover-2026-08-25", "manifest.json"),
    JSON.stringify({ schemaVersion: 1, state: "active", appliedAt: "2026-08-25T22:08:54.636Z" })
  );

  await captureEvent({
    runtimeRoot,
    event: {
      schemaVersion: 1,
      eventId: "msexplicit_legacy_retrying",
      deduplicationKey: "explicit-file:legacy-retrying",
      agent: "codex",
      eventKind: "UserPromptSubmit",
      occurredAt: "2026-11-19T00:00:00.000Z",
      projectId,
      sessionId: "explicit-file:legacy",
      payload: { path: "/tmp/legacy.md", body: "legacy", explicitExtraction: true }
    }
  });
  await captureEvent({
    runtimeRoot,
    event: {
      schemaVersion: 1,
      eventId: "msevent_codex_active_1",
      deduplicationKey: "codex:active-1",
      agent: "codex",
      eventKind: "UserPromptSubmit",
      occurredAt: "2026-12-14T04:00:00.000Z",
      projectId,
      sessionId: "codex-active-session",
      payload: { prompt: "Should not synthesize a shadow receipt in Active mode." }
    }
  });
  const database = await openRuntimeDatabase(runtimeRoot);
  try {
    database.prepare(
      `INSERT INTO shadow_event_evaluations(
         event_id, event_kind, state, receipt_id, attempt_count, last_error_code,
         next_retry_at, created_at, updated_at
       ) VALUES (?, 'UserPromptSubmit', 'retrying', NULL, 25000, 'invalid_prompt', ?, ?, ?)`
    ).run(
      "msexplicit_legacy_retrying",
      "2026-12-14T04:00:30.000Z",
      "2026-11-19T00:00:00.000Z",
      "2026-12-14T04:00:00.000Z"
    );
  } finally {
    database.close();
  }

  // First call settles pre-existing retrying rows in one pass.
  await expect(runNextShadowEvaluation({
    runtimeRoot,
    vaultRoot,
    adapter: embedding,
    now: "2026-12-14T04:01:00.000Z"
  })).resolves.toEqual({
    state: "skipped",
    eventId: "msexplicit_legacy_retrying",
    reason: "active_installation"
  });
  await expect(inspectShadowEvaluation(runtimeRoot, "msexplicit_legacy_retrying")).resolves.toMatchObject({
    state: "skipped",
    lastErrorCode: "active_installation"
  });

  // Subsequent calls return empty without creating receipts or touching context_epochs,
  // even while another connection holds a write lock.
  const lock = await openRuntimeDatabase(runtimeRoot);
  lock.exec("BEGIN IMMEDIATE");
  try {
    await expect(runNextShadowEvaluation({
      runtimeRoot,
      vaultRoot,
      adapter: embedding,
      now: "2026-12-14T04:01:01.000Z"
    })).resolves.toEqual({ state: "empty" });
  } finally {
    lock.exec("ROLLBACK");
    lock.close();
  }
  await expect(inspectShadowEvaluation(runtimeRoot, "msevent_codex_active_1")).resolves.toBeUndefined();

  // If the user explicitly switches back to Shadow after the cutover, Shadow evaluation resumes.
  await mkdir(join(runtimeRoot, "install"), { recursive: true });
  await writeFile(
    join(runtimeRoot, "install", "setup.json"),
    JSON.stringify({
      schemaVersion: 1,
      requestedMode: "shadow",
      recordedAt: "2026-12-14T04:02:00.000Z"
    })
  );
  const resumed = await runWorkerOnce({
    runtimeRoot,
    vaultRoot,
    workerId: "shadow-worker-resumed",
    now: "2026-12-14T04:02:01.000Z",
    workerStartedAt: "2026-12-14T04:02:00.000Z",
    adapters: { embedding }
  });
  expect(resumed.state).toBe("worked");
  if (resumed.state === "worked") {
    expect(resumed.activities).toContain("retrieval-index:published");
    expect(resumed.activities).toContain("shadow:completed");
  }
  await expect(inspectShadowEvaluation(runtimeRoot, "msevent_codex_active_1")).resolves.toMatchObject({
    state: "completed",
    attemptCount: 1
  });
});
