import { dreamDigest } from "../../../src/dreaming/digest.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";

import { applyBatch, loadApplyItems, statementKey } from "../../../src/dreaming/apply.js";
import type { DreamModel, ReconcileItem } from "../../../src/dreaming/model.js";
import { applyCompletedRuns, rollbackDreamMemories } from "../../../src/dreaming/run.js";
import { acceptRule, listRules } from "../../../src/operations/rule-suggestions.js";
import { resolveProject } from "../../../src/projects/index.js";
import { openRuntimeDatabase } from "../../../src/runtime/database.js";
import { readCanonicalMemory, writeCanonicalMemory } from "../../../src/vault/index.js";
import { makeCanonicalMemory } from "../../helpers/canonical-memory.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const texts = {
  code: "TTEH 的 `setVideo` 会重新加载特效并重置运行时状态。",
  sameAsHuman: "以后提 MR 都用 Bits。",
  againstHuman: "提 MR 时不要用 Bits。",
  userRule: "面向用户的回复使用简体中文。",
  globalTool: "`botmux history` 对话题会话只读取话题内历史。"
};

/** Reconciles like the model would: Human duplicates and conflicts by keyword, earlier items of the batch by key. */
function fakeModel(calls: ReconcileItem[][]): DreamModel {
  const unused = () => Promise.reject(new Error("unexpected call"));
  return {
    extract: unused, merge: unused, verify: unused, defend: unused,
    reconcile(request) {
      calls.push([...request.items]);
      return Promise.resolve({ usage: { tokens: 7, seconds: 1 }, results: request.items.map((item) => {
        const same = item.candidates.find((candidate) => /^[HS]/u.test(candidate.id) && statementKey(candidate.text) === statementKey(item.text));
        if (same !== undefined) return { id: item.id, decision: "duplicate" as const, target: same.id, merged_statement: "", reason: "already stated" };
        const human = item.candidates.find((candidate) => candidate.id.startsWith("H") && candidate.text.includes("Bits"));
        const earlier = item.candidates.find((candidate) => candidate.id.startsWith("N") && statementKey(candidate.text) === statementKey(item.text));
        if (human !== undefined && item.text.includes("Bits")) return { id: item.id, decision: item.text.includes("不要") ? "conflicts" as const : "duplicate" as const, target: human.id, merged_statement: "", reason: "test" };
        if (earlier !== undefined) return { id: item.id, decision: "duplicate" as const, target: earlier.id, merged_statement: "", reason: "same" };
        const corrected = item.candidates.find((candidate) => candidate.id.startsWith("D"));
        // The merged statement keeps the target and adds the correction; "（无合并）" omits it.
        if (corrected !== undefined && item.text.includes("（更正）")) return { id: item.id, decision: "refines" as const, target: corrected.id,
          merged_statement: item.text.includes("（无合并）") ? "" : `${corrected.text} ${item.text}`, reason: "corrects" };
        return { id: item.id, decision: "new" as const, target: "", merged_statement: "", reason: "new" };
      }) });
    }
  };
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "memstore-dream-apply-"));
  directories.push(root);
  const runtimeRoot = join(root, "runtime");
  const vaultRoot = join(root, "vault");
  const folder = join(root, "project");
  await mkdir(folder, { recursive: true });
  await mkdir(vaultRoot, { recursive: true });
  const project = await resolveProject({ sessionId: "resolve", path: folder, runtimeRoot });
  if (project.status !== "resolved") throw new Error("Project did not resolve.");
  await writeFile(join(runtimeRoot, "config.toml"), "schema_version = 1\n");
  const human = makeCanonicalMemory({
    memoryId: "msmem_123e4567-e89b-42d3-a456-426614175001", revisionId: "msrev_123e4567-e89b-42d3-a456-426614175011",
    body: "用户要求提 MR 时使用 Bits。", scope: { kind: "project", projectId: project.projectId }
  });
  await writeCanonicalMemory({ vaultRoot, runtimeRoot, actor: "human", memory: human });
  return { runtimeRoot, vaultRoot, projectId: project.projectId, humanId: human.memoryId };
}

async function addRun(runtimeRoot: string, projectId: string, runId: string, createdAt: string,
  items: readonly { id: string; text: string; tier?: string; scope?: string; claimType?: string; explicit?: boolean; userSupport?: string;
    detail?: string; detailCheck?: string }[]): Promise<void> {
  const database = await openRuntimeDatabase(runtimeRoot);
  try {
    database.prepare(
      `INSERT INTO dream_runs(run_id, project_id, scheduled_for, mode, stage, window_end, created_at, updated_at)
       VALUES (?, ?, ?, 'shadow', 'completed', ?, ?, ?)`
    ).run(runId, projectId, createdAt.slice(0, 10), createdAt, createdAt, createdAt);
    for (const item of items) {
      database.prepare(
        `INSERT INTO dream_items(item_id, run_id, statement, claim_type, scope, member_ids_json, session_ids_json, explicit_user,
           first_seen_at, check_hints_json, source_paths_json, verdict_json, tier, tier_reason, detail)
         VALUES (?, ?, ?, ?, ?, '[]', '["session-1"]', ?, ?, '[]', '[]', ?, ?, 'confirmed', ?)`
      ).run(item.id, runId, item.text, item.claimType ?? "code_state", item.scope ?? "project", item.explicit === true ? 1 : 0, createdAt,
        JSON.stringify({ verdict: "confirmed", subsystem: "preview", evidence: ["tteh@abc1234567 [R1-implementation 2026-10-01] src/preview.ts:1 reload"],
          user_support: item.userSupport ?? "not_applicable", detail_check: item.detailCheck ?? (item.detail === undefined ? "none" : "consistent") }),
        item.tier ?? "inject", item.detail ?? null);
    }
  } finally {
    database.close();
  }
}

async function catalog(runtimeRoot: string): Promise<Record<string, string>> {
  const database = await openRuntimeDatabase(runtimeRoot);
  try {
    return Object.fromEntries(database.prepare("SELECT memory_id, authority, scope_kind, lifecycle FROM memory_catalog").all()
      .map((row) => [String(row.memory_id), `${String(row.authority)}/${String(row.scope_kind)}/${String(row.lifecycle)}`]));
  } finally {
    database.close();
  }
}

test("apply writes inject items as dreaming Memory, defers to Human-authored Memory, and rolls back", async () => {
  const { runtimeRoot, vaultRoot, projectId, humanId } = await fixture();
  await addRun(runtimeRoot, projectId, "msdream_00000001-0000-4000-8000-000000000001", "2026-10-16T19:00:00.000Z", [
    { id: "msdi_code", text: texts.code },
    { id: "msdi_code_again", text: `${texts.code} ` },
    { id: "msdi_same_as_human", text: texts.sameAsHuman, claimType: "preference", explicit: true, userSupport: "user_stated_rule" },
    { id: "msdi_against_human", text: texts.againstHuman, claimType: "preference" },
    { id: "msdi_user_rule", text: texts.userRule, scope: "global", claimType: "preference", explicit: true, userSupport: "user_stated_rule" },
    { id: "msdi_global_tool", text: texts.globalTool, scope: "global", claimType: "workflow_process" },
    { id: "msdi_pool", text: "只进可搜索池的条目。", tier: "pool" }
  ]);
  const calls: ReconcileItem[][] = [];
  const request = { runtimeRoot, vaultRoot, now: "2026-10-17T00:00:00.000Z", model: fakeModel(calls), timeZone: "Asia/Shanghai", from: "2026-10-16T00:00:00.000Z" };
  const before = await catalog(runtimeRoot);

  // A preview decides everything and writes nothing.
  const preview = await applyCompletedRuns({ ...request, preview: true });
  expect(Object.fromEntries(preview.outcomes.map((outcome) => [outcome.itemId, outcome.state]))).toMatchObject({
    msdi_code: "written", msdi_same_as_human: "duplicate_human", msdi_against_human: "conflict_human", msdi_user_rule: "written"
  });
  expect(await catalog(runtimeRoot)).toEqual(before);
  // The candidate the model compares with is the Human Memory on the same topic.
  expect(calls[0]?.find((item) => item.text === texts.sameAsHuman)?.candidates.map((candidate) => candidate.id)).toContain("H1");

  const applied = await applyCompletedRuns({ ...request, preview: false });
  const states = Object.fromEntries(applied.outcomes.map((outcome) => [outcome.itemId, outcome]));
  expect(Object.fromEntries(Object.entries(states).map(([id, outcome]) => [id, outcome.state]))).toEqual({
    msdi_code: "written", msdi_code_again: "observed", msdi_same_as_human: "duplicate_human", msdi_against_human: "conflict_human",
    msdi_user_rule: "written", msdi_global_tool: "written"
  });
  expect(states.msdi_code_again?.memoryId).toBe(states.msdi_code?.memoryId);
  expect(states.msdi_same_as_human?.memoryId).toBe(humanId);
  const written = await catalog(runtimeRoot);
  // The user's lasting rule is global; a global tool fact from one Project stays with that Project.
  expect(written[String(states.msdi_user_rule?.memoryId)]).toBe("agent_derived/global/active");
  expect(written[String(states.msdi_global_tool?.memoryId)]).toBe("agent_derived/project/active");
  expect(written[humanId]).toBe("human_authored/project/active");
  const code = await readCanonicalMemory({ vaultRoot, runtimeRoot, memoryId: String(states.msdi_code?.memoryId) });
  expect(code?.memory).toMatchObject({
    authority: "agent_derived", originKind: "model_extraction", policyVersion: "dreaming-v1", primaryCategory: "durable_reference",
    applicability: { summary: "preview" }, representations: { compact: { validated: true } }
  });
  expect(code?.memory.provenance).toEqual(expect.arrayContaining([
    "dream:msdream_00000001-0000-4000-8000-000000000001:msdi_code", "session:session-1", expect.stringMatching(/^evidence:tteh@abc1234567/u)
  ]));
  // Applying again finds nothing new.
  expect((await applyCompletedRuns({ ...request, preview: false })).outcomes).toEqual([]);

  // A later run that finds the statement wrong marks the Memory review_due, which stops its injection.
  await addRun(runtimeRoot, projectId, "msdream_00000002-0000-4000-8000-000000000002", "2026-10-18T19:00:00.000Z", [
    { id: "msdi_code_wrong", text: texts.code, tier: "review" }
  ]);
  const database = await openRuntimeDatabase(runtimeRoot);
  try {
    const items = loadApplyItems(database, "i.item_id = ?", "msdi_code_wrong");
    const review = await applyBatch({ database, vaultRoot, runtimeRoot, items, model: fakeModel(calls), now: "2026-10-19T00:00:00.000Z", preview: false });
    expect(review.outcomes).toEqual([expect.objectContaining({ state: "review_due", memoryId: states.msdi_code?.memoryId })]);
  } finally {
    database.close();
  }
  expect((await readCanonicalMemory({ vaultRoot, runtimeRoot, memoryId: String(states.msdi_code?.memoryId) }))?.memory.validity.state).toBe("review_due");

  // Rollback previews by default, then archives only dreaming Memory.
  expect((await rollbackDreamMemories({ runtimeRoot, vaultRoot, now: "2026-10-19T01:00:00.000Z", apply: false })).memories).toHaveLength(3);
  await rollbackDreamMemories({ runtimeRoot, vaultRoot, now: "2026-10-19T01:00:00.000Z", apply: true });
  const rolledBack = await catalog(runtimeRoot);
  expect(Object.values(rolledBack).filter((value) => value.startsWith("agent_derived")).every((value) => value.endsWith("/archived"))).toBe(true);
  expect(rolledBack[humanId]).toBe("human_authored/project/active");
  // A rolled-back statement is not written again.
  await addRun(runtimeRoot, projectId, "msdream_00000003-0000-4000-8000-000000000003", "2026-10-19T19:00:00.000Z", [
    { id: "msdi_code_later", text: texts.code }
  ]);
  const later = await applyCompletedRuns({ ...request, preview: false, runId: "msdream_00000003-0000-4000-8000-000000000003" });
  expect(later.outcomes).toEqual([expect.objectContaining({ state: "skipped", reason: "rolled_back_or_archived" })]);
  expect(await readFile(join(vaultRoot, "_MemStore", "Projects", `${projectId}.md`), "utf8").catch(() => "")).not.toContain("undefined");
});

test("a later, more precise statement revises the dreaming Memory it corrects", async () => {
  const { runtimeRoot, vaultRoot, projectId } = await fixture();
  await addRun(runtimeRoot, projectId, "msdream_00000004-0000-4000-8000-000000000004", "2026-10-16T19:00:00.000Z", [{ id: "msdi_first", text: texts.code }]);
  const request = { runtimeRoot, vaultRoot, now: "2026-10-17T00:00:00.000Z", model: fakeModel([]), timeZone: "Asia/Shanghai", preview: false };
  const [first] = (await applyCompletedRuns({ ...request, runId: "msdream_00000004-0000-4000-8000-000000000004" })).outcomes;
  const corrected = `${texts.code}（更正）只在 classic 预览路径成立。`;
  await addRun(runtimeRoot, projectId, "msdream_00000005-0000-4000-8000-000000000005", "2026-10-18T19:00:00.000Z", [{ id: "msdi_second", text: corrected }]);
  const [second] = (await applyCompletedRuns({ ...request, now: "2026-10-19T00:00:00.000Z", runId: "msdream_00000005-0000-4000-8000-000000000005" })).outcomes;
  expect(second).toMatchObject({ state: "revised", memoryId: first?.memoryId });
  const memory = (await readCanonicalMemory({ vaultRoot, runtimeRoot, memoryId: String(first?.memoryId) }))?.memory;
  // The revision is the merged statement, so what only the first statement said survives.
  const merged = `${texts.code} ${corrected}`;
  expect(memory?.body).toBe(merged);
  expect(memory?.provenance.slice(0, 1)).toEqual(["dream:msdream_00000005-0000-4000-8000-000000000005:msdi_second"]);
  expect(memory?.provenance).toContain("dream:msdream_00000004-0000-4000-8000-000000000004:msdi_first");
  // The corrected statement is what dreaming recognises from now on.
  const database = await openRuntimeDatabase(runtimeRoot);
  try {
    expect(database.prepare("SELECT statement_key, observation_count FROM dream_memories").get()).toMatchObject({ statement_key: statementKey(merged), observation_count: 2 });
  } finally {
    database.close();
  }
});

test("a refinement never overwrites facts it does not carry", async () => {
  const { runtimeRoot, vaultRoot, projectId } = await fixture();
  await addRun(runtimeRoot, projectId, "msdream_00000006-0000-4000-8000-000000000006", "2026-10-16T19:00:00.000Z", [{ id: "msdi_base", text: texts.code }]);
  const request = { runtimeRoot, vaultRoot, now: "2026-10-17T00:00:00.000Z", model: fakeModel([]), timeZone: "Asia/Shanghai", preview: false };
  const [base] = (await applyCompletedRuns({ ...request, runId: "msdream_00000006-0000-4000-8000-000000000006" })).outcomes;
  const first = `${texts.code}（更正）只在 classic 预览路径成立。`;
  const second = `${texts.code}（更正）PTC 路径保留运行时状态。`;
  const unmerged = `${texts.code}（更正）（无合并）重载前会先保存工程。`;
  await addRun(runtimeRoot, projectId, "msdream_00000007-0000-4000-8000-000000000007", "2026-10-18T19:00:00.000Z",
    [{ id: "msdi_first", text: first }, { id: "msdi_second", text: second }, { id: "msdi_unmerged", text: unmerged }]);
  const outcomes = (await applyCompletedRuns({ ...request, now: "2026-10-19T00:00:00.000Z", runId: "msdream_00000007-0000-4000-8000-000000000007" })).outcomes;
  const byItem = new Map(outcomes.map((outcome) => [outcome.itemId, outcome]));
  expect(byItem.get("msdi_first")).toMatchObject({ state: "revised", memoryId: base?.memoryId });
  // A second merge against the same target would replace the first: kept as its own Memory.
  expect(byItem.get("msdi_second")).toMatchObject({ state: "written" });
  expect(byItem.get("msdi_second")?.memoryId).not.toBe(base?.memoryId);
  // No merged statement: kept as its own Memory rather than replacing the target.
  expect(byItem.get("msdi_unmerged")).toMatchObject({ state: "written" });
  const body = async (memoryId: unknown) => (await readCanonicalMemory({ vaultRoot, runtimeRoot, memoryId: String(memoryId) }))?.memory.body;
  expect(await body(base?.memoryId)).toBe(`${texts.code} ${first}`);
  expect(await body(byItem.get("msdi_second")?.memoryId)).toBe(second);
  expect(await body(byItem.get("msdi_unmerged")?.memoryId)).toBe(unmerged);
});

test("a merge too long to inject leaves the target as it was and keeps the new knowledge as its own Memory", async () => {
  const { runtimeRoot, vaultRoot, projectId } = await fixture();
  const base = `${texts.code}切换特效、更换视频源或修改分辨率时都会触发重新加载，加载期间预览暂停，事件队列清空，用户设置的播放速度和暂停状态需要重新应用。`;
  await addRun(runtimeRoot, projectId, "msdream_00000010-0000-4000-8000-000000000010", "2026-10-16T19:00:00.000Z", [{ id: "msdi_long", text: base }]);
  const request = { runtimeRoot, vaultRoot, now: "2026-10-17T00:00:00.000Z", model: fakeModel([]), timeZone: "Asia/Shanghai", preview: false };
  const [first] = (await applyCompletedRuns({ ...request, runId: "msdream_00000010-0000-4000-8000-000000000010" })).outcomes;
  const corrected = `${base}（更正）PTC 路径保留运行时状态。`;
  await addRun(runtimeRoot, projectId, "msdream_00000011-0000-4000-8000-000000000011", "2026-10-18T19:00:00.000Z", [{ id: "msdi_more", text: corrected }]);
  const [second] = (await applyCompletedRuns({ ...request, now: "2026-10-19T00:00:00.000Z", runId: "msdream_00000011-0000-4000-8000-000000000011" })).outcomes;
  // The fake merge repeats the target, far over 96 tokens: written separately, the target untouched.
  expect(second).toMatchObject({ state: "written" });
  expect(second?.memoryId).not.toBe(first?.memoryId);
  const target = (await readCanonicalMemory({ vaultRoot, runtimeRoot, memoryId: String(first?.memoryId) }))?.memory;
  expect(target?.body).toBe(base);
  expect(target?.representations.compact.validated).toBe(true);
  expect((await readCanonicalMemory({ vaultRoot, runtimeRoot, memoryId: String(second?.memoryId) }))?.memory.body).toBe(corrected);
});

test("the digest lists what a run wrote and how to undo it", async () => {
  const { runtimeRoot, vaultRoot, projectId } = await fixture();
  const runId = "msdream_00000012-0000-4000-8000-000000000012";
  await addRun(runtimeRoot, projectId, runId, "2026-10-29T19:00:00.000Z", [{ id: "msdi_digest", text: texts.code }]);
  const request = { runtimeRoot, vaultRoot, now: "2026-10-30T00:00:00.000Z", model: fakeModel([]), timeZone: "Asia/Shanghai", preview: false };
  const [written] = (await applyCompletedRuns({ ...request, runId })).outcomes;
  const database = await openRuntimeDatabase(runtimeRoot);
  try {
    database.prepare("UPDATE dream_runs SET completed_at = ? WHERE run_id = ?").run("2026-10-29T19:30:00.000Z", runId);
  } finally {
    database.close();
  }
  const ref = (await readCanonicalMemory({ vaultRoot, runtimeRoot, memoryId: String(written?.memoryId) }))?.memory.memoryRef;
  const digest = await dreamDigest({ runtimeRoot, vaultRoot, since: "2026-10-29T00:00:00.000Z", now: "2026-10-30T01:00:00.000Z", timeZone: "Asia/Shanghai" });
  expect(digest.counts).toMatchObject({ written: 1, revised: 0 });
  expect(digest.text).toContain(`- M:${String(ref)} ${texts.code}`);
  expect(digest.text).toContain(runId);
  // Nothing since: one line.
  await expect(dreamDigest({ runtimeRoot, vaultRoot, since: "2026-10-30T00:00:00.000Z", now: "2026-10-31T01:00:00.000Z", timeZone: "Asia/Shanghai" }))
    .resolves.toMatchObject({ text: "MemStore 10-31：dreaming 没有改动记忆。" });
});

test("a rule suggestion is compared with what the user keeps and was asked before, and never written (ADR-0191)", async () => {
  const { runtimeRoot, vaultRoot, projectId, humanId } = await fixture();
  const earlier = "msdream_00000020-0000-4000-8000-000000000020";
  const runId = "msdream_00000021-0000-4000-8000-000000000021";
  const s2 = "msdi_5e2a0000-0000-4000-8000-000000000002";
  const s5 = "msdi_5e5a0000-0000-4000-8000-000000000005";
  await addRun(runtimeRoot, projectId, earlier, "2026-10-28T19:00:00.000Z", [
    { id: "msdi_dismissed", text: "回复用户时先给结论。", tier: "suggest" },
    { id: "msdi_waiting", text: "评测一律用 Codex。", tier: "suggest" }
  ]);
  await addRun(runtimeRoot, projectId, runId, "2026-10-29T19:00:00.000Z", [
    { id: "msdi_s1", text: texts.sameAsHuman, tier: "suggest", explicit: true, userSupport: "user_stated_rule" },
    { id: s2, text: texts.againstHuman, tier: "suggest", scope: "global", explicit: true, userSupport: "user_stated_rule" },
    { id: "msdi_s3", text: "回复用户时先给结论。", tier: "suggest" },
    { id: "msdi_s4", text: "评测一律用 Codex。", tier: "suggest" },
    { id: s5, text: "周报每条只写一个核心数字。", tier: "suggest", scope: "global" },
    { id: "msdi_s6", text: "周报每条只写一个核心数字。", tier: "suggest" }
  ]);
  const database = await openRuntimeDatabase(runtimeRoot);
  try {
    database.prepare("UPDATE dream_items SET apply_state = 'dismissed' WHERE item_id = 'msdi_dismissed'").run();
    database.prepare("UPDATE dream_items SET apply_state = 'pending' WHERE run_id = ?").run(runId);
    const calls: ReconcileItem[][] = [];
    const items = loadApplyItems(database, "i.run_id = ? AND i.apply_state = 'pending'", runId);
    const { outcomes } = await applyBatch({ database, vaultRoot, runtimeRoot, items, model: fakeModel(calls), now: "2026-10-30T00:00:00.000Z", preview: false });
    expect(Object.fromEntries(outcomes.map((outcome) => [outcome.itemId, outcome.state]))).toEqual({
      msdi_s1: "duplicate_human", [s2]: "suggested", msdi_s3: "dismissed", msdi_s4: "duplicate_suggestion", [s5]: "suggested", msdi_s6: "duplicate_suggestion"
    });
    // Earlier suggestions are offered for comparison only to suggestions.
    expect(calls.flat().find((item) => item.text === "回复用户时先给结论。")?.candidates.some((candidate) => candidate.id.startsWith("S"))).toBe(true);
    const rows = Object.fromEntries(database.prepare("SELECT item_id, apply_state, apply_memory_id, apply_reason FROM dream_items WHERE run_id = ?").all(runId)
      .map((row) => [String(row.item_id), { state: row.apply_state, memory: row.apply_memory_id, reason: String(row.apply_reason ?? "") }]));
    expect(rows.msdi_s1).toMatchObject({ state: "duplicate_human", memory: humanId });
    // A contradiction of the user's own Memory is still the user's call; it stays open with a note.
    expect(rows[s2]).toMatchObject({ state: null });
    expect(rows[s2]?.reason).toContain("与你的手写记忆不同");
    expect(rows.msdi_s3?.reason).toContain("msdi_dismissed");
    expect(rows[s5]).toMatchObject({ state: null, reason: "" });
    expect(database.prepare("SELECT COUNT(*) AS n FROM dream_memories").get()?.n).toBe(0);
    database.prepare("UPDATE dream_runs SET completed_at = created_at").run();
  } finally {
    database.close();
  }
  expect(Object.keys(await catalog(runtimeRoot))).toEqual([humanId]);
  const digest = await dreamDigest({ runtimeRoot, vaultRoot, since: "2026-10-29T00:00:00.000Z", now: "2026-10-30T01:00:00.000Z", timeZone: "Asia/Shanghai" });
  expect(digest.ruleSuggestions).toBe(2);
  expect(digest.text).toMatch(/\*\*MemStore 10-30\*\*：dreaming 没有新的记忆改动；有 2 条你的规则等你确认。/u);
  expect(digest.text).toContain(`${texts.againstHuman}（`);
  expect(digest.text).not.toContain("回复用户时先给结论");
  // Global only for the user's own lasting rule; a rule the appraisal read off goes to the run's Project.
  const open = Object.fromEntries((await listRules({ runtimeRoot })).suggestions.map((suggestion) => [suggestion.itemId, suggestion]));
  expect(open[s2]).toMatchObject({ scope: "global" });
  expect(open[s5]).toMatchObject({ scope: "project" });
  // Accepted under the run's Project by id, without resolving a directory; the user may narrow a Global rule.
  // The full item id names it as well as the short handle does.
  const accepted = await acceptRule({ runtimeRoot, vaultRoot, id: s5, now: "2026-10-30T02:00:00.000Z", preview: false });
  expect(accepted).toMatchObject({ state: "accepted", scope: "project" });
  const narrowed = await acceptRule({ runtimeRoot, vaultRoot, id: open[s2]?.id ?? "", scope: "project", now: "2026-10-30T02:00:00.000Z", preview: false });
  expect(narrowed).toMatchObject({ state: "accepted", scope: "project" });
  for (const memoryId of [accepted.memory_id, narrowed.memory_id]) {
    expect((await readCanonicalMemory({ vaultRoot, runtimeRoot, memoryId: String(memoryId) }))?.memory)
      .toMatchObject({ authority: "human_authored", scope: { kind: "project", projectId } });
  }
});

test("detail goes into the body, survives a revision without detail, and is dropped when evidence contradicts it", async () => {
  const { runtimeRoot, vaultRoot, projectId } = await fixture();
  const detail = "1. 调用 setVideo\n2. 等待新帧后再截图";
  await addRun(runtimeRoot, projectId, "msdream_00000008-0000-4000-8000-000000000008", "2026-10-16T19:00:00.000Z", [
    { id: "msdi_detailed", text: texts.code, detail },
    { id: "msdi_contradicted", text: texts.userRule, claimType: "preference", detail: "这条细节与证据矛盾。", detailCheck: "contradicted" }
  ]);
  const request = { runtimeRoot, vaultRoot, now: "2026-10-17T00:00:00.000Z", model: fakeModel([]), timeZone: "Asia/Shanghai", preview: false };
  const outcomes = (await applyCompletedRuns({ ...request, runId: "msdream_00000008-0000-4000-8000-000000000008" })).outcomes;
  const byItem = new Map(outcomes.map((outcome) => [outcome.itemId, outcome]));
  const read = async (memoryId: unknown) => (await readCanonicalMemory({ vaultRoot, runtimeRoot, memoryId: String(memoryId) }))?.memory;
  const detailed = await read(byItem.get("msdi_detailed")?.memoryId);
  expect(detailed?.representations.compact.text).toBe(texts.code);
  expect(detailed?.body).toBe(`${texts.code}\n\n${detail}`);
  expect(detailed?.representations.standard.text).toBe(detailed?.body);
  expect((await read(byItem.get("msdi_contradicted")?.memoryId))?.body).toBe(texts.userRule);

  // A later refinement without detail of its own keeps the Memory's detail.
  const corrected = `${texts.code}（更正）只在 classic 预览路径成立。`;
  await addRun(runtimeRoot, projectId, "msdream_00000009-0000-4000-8000-000000000009", "2026-10-18T19:00:00.000Z", [{ id: "msdi_refine", text: corrected }]);
  const [revised] = (await applyCompletedRuns({ ...request, now: "2026-10-19T00:00:00.000Z", runId: "msdream_00000009-0000-4000-8000-000000000009" })).outcomes;
  expect(revised).toMatchObject({ state: "revised", memoryId: byItem.get("msdi_detailed")?.memoryId });
  const merged = `${texts.code} ${corrected}`;
  expect((await read(revised?.memoryId))?.body).toBe(`${merged}\n\n${detail}`);
});

test("a remember extract request decides the scope of what it writes, even the user's own global rule", async () => {
  const { runtimeRoot, vaultRoot, projectId } = await fixture();
  const runId = "msdream_0000000a-0000-4000-8000-00000000000a";
  await addRun(runtimeRoot, projectId, runId, "2026-10-16T19:00:00.000Z", [
    { id: "msdi_requested_rule", text: texts.userRule, scope: "global", claimType: "preference", explicit: true, userSupport: "user_stated_rule" }
  ]);
  const database = await openRuntimeDatabase(runtimeRoot);
  try {
    database.prepare("UPDATE dream_runs SET request_json = ? WHERE run_id = ?").run(JSON.stringify({ eventIds: [], selector: "current-turn", scope: "project", apply: true }), runId);
  } finally {
    database.close();
  }
  const [outcome] = (await applyCompletedRuns({ runtimeRoot, vaultRoot, now: "2026-10-17T00:00:00.000Z", model: fakeModel([]), timeZone: "Asia/Shanghai",
    preview: false, runId })).outcomes;
  expect(outcome?.state).toBe("written");
  expect((await catalog(runtimeRoot))[String(outcome?.memoryId)]).toBe("agent_derived/project/active");
});

test("knowledge a user-wide instruction file already states is not written", async () => {
  const { runtimeRoot, vaultRoot, projectId } = await fixture();
  const instructions = join(vaultRoot, "..", "CLAUDE.md");
  await writeFile(instructions, "# 全局规则\n\n## Subagent\n\n- 评测类 subagent 一律用 Codex，不允许用 Claude。\n- 其他规则。\n");
  await addRun(runtimeRoot, projectId, "msdream_00000006-0000-4000-8000-000000000006", "2026-10-16T19:00:00.000Z", [
    { id: "msdi_rule", text: "评测类 subagent 一律用 Codex，不允许用 Claude。", scope: "global", claimType: "preference", explicit: true, userSupport: "user_stated_rule" }
  ]);
  const [outcome] = (await applyCompletedRuns({ runtimeRoot, vaultRoot, now: "2026-10-17T00:00:00.000Z", model: fakeModel([]), timeZone: "Asia/Shanghai",
    preview: false, runId: "msdream_00000006-0000-4000-8000-000000000006", instructionFiles: [instructions] })).outcomes;
  expect(outcome?.state).toBe("duplicate_human");
  expect(outcome?.reason).toContain("CLAUDE.md");
  expect(outcome?.memoryId).toBeUndefined();
  expect(Object.values(await catalog(runtimeRoot)).filter((value) => value.startsWith("agent_derived"))).toEqual([]);
});

test("apply waits while the configuration is not current, and a later apply retries failed items", async () => {
  const { runtimeRoot, vaultRoot, projectId } = await fixture();
  await addRun(runtimeRoot, projectId, "msdream_00000007-0000-4000-8000-000000000007", "2026-10-16T19:00:00.000Z", [{ id: "msdi_wait", text: texts.code }]);
  const request = { runtimeRoot, vaultRoot, now: "2026-10-17T00:00:00.000Z", model: fakeModel([]), timeZone: "Asia/Shanghai", preview: false,
    runId: "msdream_00000007-0000-4000-8000-000000000007" };
  // An unreadable configuration defers the whole batch before anything is written.
  await mkdir(join(vaultRoot, "_MemStore"), { recursive: true });
  await writeFile(join(vaultRoot, "_MemStore", "policy.toml"), "schema_version = 1\n");
  await writeFile(join(runtimeRoot, "config.toml"), "schema_version = 1\n[adapters]\nhook_display = \"not-a-mode\"\n");
  await expect(applyCompletedRuns(request)).rejects.toThrow(/apply waits/u);
  expect(Object.values(await catalog(runtimeRoot)).filter((value) => value.startsWith("agent_derived"))).toEqual([]);
  // Without configuration documents there is no policy to honour, so apply proceeds.
  await rm(join(vaultRoot, "_MemStore", "policy.toml"));
  await writeFile(join(runtimeRoot, "config.toml"), "schema_version = 1\n");
  // An item recorded as failed is retried.
  const database = await openRuntimeDatabase(runtimeRoot);
  try {
    database.prepare("UPDATE dream_items SET apply_state = 'failed', apply_reason = 'earlier failure' WHERE item_id = 'msdi_wait'").run();
  } finally {
    database.close();
  }
  expect((await applyCompletedRuns(request)).outcomes).toEqual([expect.objectContaining({ itemId: "msdi_wait", state: "written" })]);
});

test("dreaming files what it writes under the model's knowledge category, and a revision files it afresh (ADR-0197)", async () => {
  const { runtimeRoot, vaultRoot, projectId } = await fixture();
  const categorized: string[][] = [];
  const base = fakeModel([]);
  const model: DreamModel = {
    ...base,
    categorize(request) {
      categorized.push(request.items.map((item) => item.text));
      return Promise.resolve({ usage: { tokens: 3, seconds: 1 }, results: request.items.map((item) => ({
        id: item.id,
        category: item.text.includes("（更正）") ? "architecture_contract" as const : "failure_recovery_hazard" as const,
        safety: item.text.includes("凭据")
      })) });
    }
  };
  const pitfall = "TTEH 的 `setVideo` 会清空未保存的凭据缓存，调用前先保存。";
  await addRun(runtimeRoot, projectId, "msdream_00000021-0000-4000-8000-000000000021", "2026-10-16T19:00:00.000Z", [{ id: "msdi_pitfall", text: pitfall }]);
  const request = { runtimeRoot, vaultRoot, now: "2026-10-17T00:00:00.000Z", model, timeZone: "Asia/Shanghai" };
  // A preview decides nothing about categories and makes no category call.
  await applyCompletedRuns({ ...request, preview: true, runId: "msdream_00000021-0000-4000-8000-000000000021" });
  expect(categorized).toEqual([]);
  const [first] = (await applyCompletedRuns({ ...request, preview: false, runId: "msdream_00000021-0000-4000-8000-000000000021" })).outcomes;
  expect(first).toMatchObject({ state: "written" });
  const written = (await readCanonicalMemory({ vaultRoot, runtimeRoot, memoryId: String(first?.memoryId) }))?.memory;
  expect(written).toMatchObject({ primaryCategory: "failure_recovery_hazard", categoryTags: ["failure_recovery_hazard"], importanceTags: ["safety"] });
  expect(categorized).toEqual([[pitfall]]);

  const corrected = `${pitfall}（更正）只在 classic 预览路径成立。`;
  await addRun(runtimeRoot, projectId, "msdream_00000022-0000-4000-8000-000000000022", "2026-10-18T19:00:00.000Z", [{ id: "msdi_corrected", text: corrected }]);
  const [second] = (await applyCompletedRuns({ ...request, now: "2026-10-19T00:00:00.000Z", preview: false,
    runId: "msdream_00000022-0000-4000-8000-000000000022" })).outcomes;
  expect(second).toMatchObject({ state: "revised", memoryId: first?.memoryId });
  const revised = (await readCanonicalMemory({ vaultRoot, runtimeRoot, memoryId: String(first?.memoryId) }))?.memory;
  // Refiled under the new judgment; the safety mark someone set is kept.
  expect(revised).toMatchObject({ primaryCategory: "architecture_contract", categoryTags: ["architecture_contract"], importanceTags: ["safety"] });

  // A model without category judgments falls back to the claim-type mapping.
  await addRun(runtimeRoot, projectId, "msdream_00000023-0000-4000-8000-000000000023", "2026-10-20T19:00:00.000Z",
    [{ id: "msdi_plain", text: texts.globalTool, claimType: "workflow_process" }]);
  const [third] = (await applyCompletedRuns({ ...request, model: base, now: "2026-10-21T00:00:00.000Z", preview: false,
    runId: "msdream_00000023-0000-4000-8000-000000000023" })).outcomes;
  expect((await readCanonicalMemory({ vaultRoot, runtimeRoot, memoryId: String(third?.memoryId) }))?.memory.primaryCategory)
    .toBe("workflow_environment_toolchain");
});

test("a failed category judgment leaves dreaming to the fallback category instead of holding up apply", async () => {
  const { runtimeRoot, vaultRoot, projectId } = await fixture();
  const model: DreamModel = { ...fakeModel([]), categorize: () => Promise.reject(new Error("network")) };
  await addRun(runtimeRoot, projectId, "msdream_00000031-0000-4000-8000-000000000031", "2026-10-16T19:00:00.000Z",
    [{ id: "msdi_fallback", text: texts.globalTool, claimType: "workflow_process" }]);
  const [outcome] = (await applyCompletedRuns({ runtimeRoot, vaultRoot, now: "2026-10-17T00:00:00.000Z", model, timeZone: "Asia/Shanghai",
    preview: false, runId: "msdream_00000031-0000-4000-8000-000000000031" })).outcomes;
  expect(outcome).toMatchObject({ state: "written" });
  expect((await readCanonicalMemory({ vaultRoot, runtimeRoot, memoryId: String(outcome?.memoryId) }))?.memory.primaryCategory)
    .toBe("workflow_environment_toolchain");
});
