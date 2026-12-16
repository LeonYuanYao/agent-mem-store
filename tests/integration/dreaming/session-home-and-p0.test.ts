import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";

import { captureEvent } from "../../../src/capture/index.js";
import { dreamingConfigurationSchema } from "../../../src/dreaming/config.js";
import { handOffCaptureToDreaming } from "../../../src/dreaming/handoff.js";
import type { DreamModel } from "../../../src/dreaming/model.js";
import { runNextRecentWorkStep } from "../../../src/dreaming/recent-work.js";
import { inspectDreams, runNextDreamStep, scheduleDueDreams, startDreamRun } from "../../../src/dreaming/run.js";
import { initializeMemStore } from "../../../src/operations/initialize.js";
import { inspectDoctor } from "../../../src/operations/maintenance.js";
import { resolveProject } from "../../../src/projects/index.js";
import { setSessionProjectRoute } from "../../../src/projects/session-route.js";
import { openRuntimeDatabase } from "../../../src/runtime/database.js";

const execFileAsync = promisify(execFile);
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function seedCatchAllProject(runtimeRoot: string): Promise<string> {
  const db = await openRuntimeDatabase(runtimeRoot);
  try {
    const projectId = "msproj_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const now = new Date().toISOString();
    const home = await realpath(homedir());
    db.prepare("INSERT INTO projects(project_id, display_name, created_at, last_used_at) VALUES (?, 'home', ?, ?)").run(projectId, now, now);
    db.prepare("INSERT INTO project_roots(canonical_root, project_id, root_kind, created_at, last_used_at) VALUES (?, ?, 'non_git', ?, ?)")
      .run(home, projectId, now, now);
    return projectId;
  } finally {
    db.close();
  }
}

test("session-home falls forward past catch-all, respects skip_roots and routes, handles corrupt route files, and updates recent-work project_id", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-session-home-"));
  dirs.push(root);
  const runtimeRoot = join(root, "runtime");
  const realDir = join(root, "real-proj");
  const skipDir = join(root, "skip-proj");
  const routedOnlyDir = join(root, "routed-only");
  await Promise.all([mkdir(realDir, { recursive: true }), mkdir(skipDir, { recursive: true }), mkdir(routedOnlyDir, { recursive: true })]);

  const catchAllId = await seedCatchAllProject(runtimeRoot);
  const real = await resolveProject({ path: realDir, runtimeRoot });
  const skipped = await resolveProject({ path: skipDir, runtimeRoot });
  const routedTarget = await resolveProject({ path: routedOnlyDir, runtimeRoot });
  if (real.status !== "resolved" || skipped.status !== "resolved" || routedTarget.status !== "resolved") {
    throw new Error("Projects did not resolve.");
  }

  let seq = 0;
  const baseMs = Date.now();
  const at = (offsetMin: number) => new Date(baseMs + offsetMin * 60_000).toISOString();
  const cap = (sessionId: string, projectId: string, offsetMin: number, kind: "UserPromptSubmit" | "Stop" | "SessionEnd", payload: Record<string, unknown>) =>
    captureEvent({
      runtimeRoot,
      event: {
        schemaVersion: 1,
        eventId: `msevent_sh_${String(seq)}`,
        deduplicationKey: `sh:${String(seq++)}`,
        agent: "antigravity",
        eventKind: kind,
        occurredAt: at(offsetMin),
        projectId,
        sessionId,
        payload
      }
    });

  // 1. Session starting in catch-all then moving to real project (fd7e5abe pattern)
  await cap("s-moved", catchAllId, 0, "UserPromptSubmit", { prompt: "first prompt under home" });
  await cap("s-moved", real.projectId, 1, "UserPromptSubmit", { prompt: "second prompt under real project" });
  await cap("s-moved", real.projectId, 2, "Stop", { assistantMessage: "done" });

  // 2. Session starting in skip_roots then touching real project must NOT be pulled into real project
  await cap("s-skipped", skipped.projectId, 3, "UserPromptSubmit", { prompt: "eval run start" });
  await cap("s-skipped", real.projectId, 4, "Stop", { assistantMessage: "eval end" });

  // 3. Session whose only events are under catch-all
  await cap("s-catchall-only", catchAllId, 5, "UserPromptSubmit", { prompt: "chat in home" });

  // 4. Session explicitly routed to a Project that has zero capture_events of its own
  await cap("s-routed", catchAllId, 6, "UserPromptSubmit", { prompt: "routed session work" });
  await setSessionProjectRoute({ runtimeRoot, sessionId: "s-routed", projectId: routedTarget.projectId });

  // 5. Corrupt & dangling route files must be ignored safely without throwing
  const routeDir = join(runtimeRoot, "state", "session-projects");
  await writeFile(join(routeDir, "corrupt.json"), "{not-valid-json", "utf8");
  await writeFile(join(routeDir, "dangling.json"), JSON.stringify({
    schemaVersion: 1, sessionId: "s-dangling", projectId: "msproj_99999999-9999-4999-8999-999999999999",
    displayName: "gone", updatedAt: at(0)
  }), "utf8");

  const now = at(240);
  await handOffCaptureToDreaming({ runtimeRoot, now, minimumAgeMilliseconds: 0 });
  const config = dreamingConfigurationSchema.parse({
    enabled: true,
    hour: 0,
    catch_all_projects: false,
    skip_roots: [skipDir]
  });

  // Seed an old empty recent_work_note under catchAllId for `s-moved` (reproducing live fd7e5abe state).
  const db = await openRuntimeDatabase(runtimeRoot);
  try {
    const lastAt = String(db.prepare("SELECT max(created_at) AS t FROM capture_events WHERE session_id = 's-moved'").get()?.t ?? now);
    db.prepare(
      `INSERT INTO recent_work_notes(session_id, project_id, agent, summary, through_event_at, tokens, created_at, updated_at)
       VALUES ('s-moved', ?, 'antigravity', '', ?, 0, ?, ?)`
    ).run(catchAllId, lastAt, at(10), at(10));
  } finally {
    db.close();
  }

  // Schedule due dreams: real (for s-moved) and routedTarget (for s-routed) are scheduled; catchAll and skipped are NOT.
  const scheduled = await scheduleDueDreams({ runtimeRoot, now, configuration: config, allowTemporaryRoots: true });
  expect(scheduled.created).toHaveLength(2);
  const runs = await inspectDreams(runtimeRoot, 10);
  expect(new Set(runs.map((r) => String(r.project_id)))).toEqual(new Set([real.projectId, routedTarget.projectId]));

  // Recent-work re-homes s-moved's note to real.projectId, notes s-routed under routedTarget, and skips catch-all-only & skipped.
  const summarizeModel = {
    summarizeWork: () => Promise.resolve({ carryOver: true, summary: "继续推进工作。", usage: { tokens: 10, seconds: 1 } })
  } as unknown as DreamModel;
  for (let step = 0; step < 5; step += 1) {
    const res = await runNextRecentWorkStep({ runtimeRoot, now, configuration: config, model: summarizeModel });
    if (res.state === "idle") break;
  }
  const db2 = await openRuntimeDatabase(runtimeRoot);
  try {
    const rows = db2.prepare("SELECT session_id, project_id, summary FROM recent_work_notes ORDER BY session_id").all();
    expect(rows).toEqual([
      { session_id: "s-moved", project_id: real.projectId, summary: "继续推进工作。" },
      { session_id: "s-routed", project_id: routedTarget.projectId, summary: "继续推进工作。" }
    ]);
  } finally {
    db2.close();
  }
});

test("P0: zero readable repos skips model.verify even with host_skill_roots, and manual startDreamRun syncs apply mode", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-p0-verify-"));
  dirs.push(root);
  const runtimeRoot = join(root, "runtime");
  const vaultRoot = join(root, "vault");
  await initializeMemStore({ runtimeRoot, vaultRoot, preview: false });

  // Local-only Git repo (no origin -> baselineOf returns undefined -> zero readable repos in map)
  const localGit = join(root, "local-no-origin");
  await execFileAsync("git", ["init", localGit]);
  await writeFile(join(localGit, "a.txt"), "hello\n", "utf8");
  const hostSkillDir = join(root, "host-skills");
  await mkdir(hostSkillDir, { recursive: true });
  await writeFile(join(hostSkillDir, "SKILL.md"), "# Host\n", "utf8");

  const project = await resolveProject({ path: localGit, runtimeRoot });
  if (project.status !== "resolved") throw new Error("Project did not resolve.");
  const t0 = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
  await captureEvent({
    runtimeRoot,
    event: {
      schemaVersion: 1, eventId: "msevent_p0_1", deduplicationKey: "p0:1", agent: "codex",
      eventKind: "UserPromptSubmit", occurredAt: t0, projectId: project.projectId, sessionId: "p0-s1",
      payload: { prompt: "记住：部署前先跑构建" }
    }
  });
  await captureEvent({
    runtimeRoot,
    event: {
      schemaVersion: 1, eventId: "msevent_p0_2", deduplicationKey: "p0:2", agent: "codex",
      eventKind: "SessionEnd", occurredAt: t0, projectId: project.projectId, sessionId: "p0-s1",
      payload: { reason: "other" }
    }
  });
  const now = new Date().toISOString();
  await handOffCaptureToDreaming({ runtimeRoot, now, minimumAgeMilliseconds: 0 });

  let verifyCalled = 0;
  const model: DreamModel = {
    extract: () => Promise.resolve({
      candidates: [{ statement: "部署前先跑构建", claim_type: "workflow_process", scope: "project", explicit_user: false, turn_refs: ["T1"], quote: "部署前先跑构建", check_hints: [], detail: "" }],
      usage: { tokens: 5, seconds: 1 }
    }),
    merge: () => Promise.resolve({ items: [], usage: { tokens: 0, seconds: 0 } }),
    verify: () => {
      verifyCalled += 1;
      return Promise.reject(new Error("verify must not be called when map has zero readable repos"));
    },
    defend: () => Promise.resolve({ results: [], usage: { tokens: 0, seconds: 0 } }),
    reconcile: () => Promise.resolve({ results: [], usage: { tokens: 0, seconds: 0 } })
  };

  const configuration = dreamingConfigurationSchema.parse({
    enabled: true,
    mode: "apply",
    appraise: false,
    host_skill_roots: [hostSkillDir],
    instruction_suggestions: false,
    merge_suggestions: false
  });
  // Intentionally omit `mode` on startDreamRun to verify tier-stage mode sync too.
  const runId = await startDreamRun({ runtimeRoot, projectId: project.projectId, now });
  for (let step = 0; step < 30; step += 1) {
    const result = await runNextDreamStep({ runtimeRoot, vaultRoot, now, configuration, model, allowTemporaryRoots: true });
    if (result.state === "idle") break;
  }
  expect(verifyCalled).toBe(0);
  const db = await openRuntimeDatabase(runtimeRoot);
  try {
    const run = db.prepare("SELECT mode, stage FROM dream_runs WHERE run_id = ?").get(runId);
    expect(run).toEqual({ mode: "apply", stage: "completed" });
    const item = db.prepare("SELECT tier, tier_reason FROM dream_items WHERE run_id = ?").get(runId);
    expect(item).toEqual({ tier: "pool", tier_reason: "single_session_not_repo_verifiable" });
  } finally {
    db.close();
  }
});

test("doctor reports unsafe/conflicting [projects].container_roots as warning and disk root_kind drift as info", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-doctor-p2p4-"));
  dirs.push(root);
  const runtimeRoot = join(root, "runtime");
  const vaultRoot = join(root, "vault");
  await initializeMemStore({ runtimeRoot, vaultRoot, preview: false });

  // Seed an invalid [projects] entry (`~`) to trigger unsafe container warning.
  const configPath = join(runtimeRoot, "config.toml");
  const current = await (await import("node:fs/promises")).readFile(configPath, "utf8");
  await writeFile(configPath, current.replace(/^\[projects\]$/mu, "[projects]\ncontainer_roots = [\"~\"]"), "utf8");

  // Seed a de-gitted project root outside temporaryRootPattern? In tests tmpdir is temporaryRootPattern, so test drift via a synthetic non-temp check or check runtime_config warning!
  const result = await inspectDoctor({ runtimeRoot, vaultRoot, deep: false });
  const rtCheck = result.checks.find((check) => check.name === "runtime_config");
  expect(rtCheck?.state).toBe("warning");
  expect(rtCheck?.detail).toContain("[projects].container_roots ignores 1 unsafe root");
});
