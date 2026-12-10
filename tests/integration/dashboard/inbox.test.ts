import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import type { DashboardServer } from "../../../src/dashboard/server.js";
import { readInstructionSuggestions, refreshInstructionSuggestions } from "../../../src/dreaming/instructions.js";
import type { InstructionJudgment } from "../../../src/dreaming/model.js";
import { openRuntimeDatabase, openRuntimeDatabaseReadOnly } from "../../../src/runtime/database.js";
import {
  callDashboard,
  createDashboardFixture,
  fixtureMemories,
  fixtureNow,
  fixtureProjects,
  startFixtureDashboard,
  type DashboardFixture
} from "../../helpers/dashboard-fixture.js";

// Rule suggestions are dream items in the `suggest` tier of a completed run (ADR-0191), seeded the way
// tests/integration/dreaming/apply.test.ts seeds them. Instruction suggestions come from
// refreshInstructionSuggestions with a fake judge, as in tests/integration/dreaming/instructions.test.ts.
const ruleKeep = { itemId: "msdi_aaaa1111-0000-4000-8000-000000000001", id: "aaaa1111", text: "提交前先跑 pnpm typecheck 和 lint。" };
const ruleDrop = { itemId: "msdi_bbbb2222-0000-4000-8000-000000000002", id: "bbbb2222", text: "周报每条只写一个核心数字。" };

let fixture: DashboardFixture;
let server: DashboardServer;
let instructionFile: string;

async function seed(): Promise<void> {
  const database = await openRuntimeDatabase(fixture.runtimeRoot);
  try {
    const insertItem = database.prepare(
      `INSERT INTO dream_items(item_id, run_id, statement, claim_type, scope, member_ids_json, session_ids_json, explicit_user,
         first_seen_at, check_hints_json, source_paths_json, verdict_json, tier, tier_reason, detail)
       VALUES (?, ?, ?, 'preference', 'project', '[]', '["session-1"]', 1, ?, '[]', '[]', ?, 'suggest', 'explicit_user', NULL)`
    );
    const verdict = JSON.stringify({ verdict: "confirmed", user_support: "user_stated_rule", detail_check: "none" });
    for (const rule of [ruleKeep, ruleDrop]) insertItem.run(rule.itemId, fixture.dreamRunIds[0] ?? "", rule.text, fixtureNow, verdict);
    database.prepare(
      `INSERT INTO vault_conflicts(conflict_id, memory_id, expected_content_identity, observed_content_identity, detected_at, state)
       VALUES ('msvaultconflict_fixture', ?, 'sha256:expected', 'sha256:observed', ?, 'open')`
    ).run(fixture.memoryIds[1] ?? "", fixtureNow);
    database.prepare(
      `INSERT INTO human_memory_conflicts(conflict_id, operation_id, source_identity, proposed_memory_id, conflicting_memory_ids_json,
         scope_kind, project_id, assertion_body, category, sensitivity, state, detected_by, created_at, resolved_at)
       VALUES ('mshconflict_fixture', 'msop_fixture', 'remember.assert', ?, ?, 'project', ?, 'SECRET-BODY-TEXT', 'durable_reference',
         'normal', 'open', 'semantic_assessment', ?, NULL)`
    ).run(fixture.memoryIds[6] ?? "", JSON.stringify([fixture.memoryIds[3]]), fixtureProjects.beta.id, fixtureNow);
    // A canonical file that no longer parses.
    const path = database.prepare("SELECT canonical_path FROM memory_catalog WHERE memory_id = ?").get(fixture.memoryIds[5] ?? "")?.canonical_path;
    await writeFile(String(path), "this file lost its frontmatter\n");
  } finally {
    database.close();
  }
  instructionFile = join(fixture.root, "CLAUDE.md");
  await writeFile(instructionFile, "# 全局规则\n\n不要碰代理配置。\n");
  const judgeInstructions = (request: { readonly rules: readonly { readonly id: string; readonly text: string }[]; readonly files: readonly { readonly id: string }[] }) => {
    const results: InstructionJudgment[] = request.rules.map((rule) => {
      const missing = rule.text.includes("中文");
      return { id: rule.id, applies_everywhere: true, reason: "每个会话都适用",
        files: request.files.map((file) => ({ file: file.id, covered: !missing, merge_into: "", proposal: missing ? "默认用中文回复。" : "" })) };
    });
    return Promise.resolve({ results, usage: { tokens: 10, seconds: 1 } });
  };
  const refreshed = await refreshInstructionSuggestions({
    runtimeRoot: fixture.runtimeRoot, vaultRoot: fixture.vaultRoot, files: [instructionFile], model: { judgeInstructions }, now: fixtureNow
  });
  expect(refreshed.state.suggestions.map((suggestion) => suggestion.memoryRef)).toEqual([1]);
}

beforeAll(async () => {
  fixture = await createDashboardFixture();
  await seed();
  server = await startFixtureDashboard(fixture);
});

afterAll(async () => {
  await server.close();
  await fixture.cleanup();
});

interface Inbox {
  rules: { id: string; itemId: string; text: string; scope: string; projectId: string; projectName: string; state: string }[];
  instructions: { label: string; memoryRef: number; statement: string; files: { path: string; text: string }[] }[];
  reviewDue: { label: string; validity: string }[];
  parseErrors: { label: string; path: string; error: string }[];
  conflicts: Record<string, unknown>[];
}

async function inbox(): Promise<Inbox> {
  const response = await callDashboard(server, "/api/inbox");
  expect(response.status).toBe(200);
  return response.body.result as Inbox;
}

async function summary(): Promise<Record<string, number>> {
  return (await callDashboard(server, "/api/inbox/summary")).body.result as Record<string, number>;
}

describe("inbox API", () => {
  test("lists every kind of pending item and counts them", async () => {
    const result = await inbox();
    expect(result.rules.map((rule) => [rule.id, rule.text, rule.scope, rule.projectName])).toEqual([
      [ruleKeep.id, ruleKeep.text, "project", "alpha-app"],
      [ruleDrop.id, ruleDrop.text, "project", "alpha-app"]
    ]);
    expect(result.instructions).toEqual([expect.objectContaining({
      label: "M:1", memoryRef: 1, statement: "回复用户时默认使用中文。",
      files: [{ path: instructionFile, mergeInto: "", text: "默认用中文回复。" }]
    })]);
    // The fixture's one review-due Memory.
    expect(result.reviewDue.map((memory) => [memory.label, memory.validity])).toEqual([["M:8", "review_due"]]);
    expect(result.parseErrors).toEqual([expect.objectContaining({ label: "M:6", lifecycle: "archived" })]);
    expect(result.conflicts).toEqual([
      expect.objectContaining({
        kind: "human", id: "mshconflict_fixture", proposed: { id: fixture.memoryIds[6], label: "M:7" },
        conflicting: [{ id: fixture.memoryIds[3], label: "M:4" }],
        scope: { kind: "project", projectId: fixtureProjects.beta.id, projectName: "beta-service" }
      }),
      expect.objectContaining({ kind: "vault", id: "msvaultconflict_fixture", memory: { id: fixture.memoryIds[1], label: "M:2" } })
    ]);
    // Conflicts stay body-free.
    expect(JSON.stringify(result.conflicts)).not.toContain("SECRET-BODY-TEXT");

    expect(await summary()).toEqual({ total: 5, rules: 2, instructions: 1, merges: 0, reviewDue: 1, parseErrors: 1, conflicts: 2 });
  });

  test("accepting a rule previews without writing, then writes a Human-authored Memory", async () => {
    const preview = await callDashboard(server, `/api/rules/${ruleKeep.id}/accept`, { body: { scope: "global", apply: false } });
    expect(preview.status).toBe(200);
    expect(preview.body.result).toMatchObject({
      dryRun: true, suggestion: ruleKeep.id, text: ruleKeep.text, scope: "global",
      remember: { dry_run: true, would_accept: true, authority: "human_authored", scope: { kind: "global" } }
    });
    expect((await inbox()).rules).toHaveLength(2);

    const edited = "提交前先跑 pnpm typecheck、lint 和单元测试。";
    const applied = await callDashboard(server, `/api/rules/${ruleKeep.id}/accept`, { body: { text: edited, apply: true } });
    expect(applied.status).toBe(200);
    const result = applied.body.result as { dryRun: boolean; state: string; memory_id: string; scope: string };
    expect(result).toMatchObject({ dryRun: false, state: "accepted", scope: "project", text: edited, memoryLabel: `M:${String(fixtureMemories.length + 1)}` });

    const database = await openRuntimeDatabaseReadOnly(fixture.runtimeRoot);
    try {
      expect(database.prepare("SELECT authority, scope_kind, project_id, lifecycle FROM memory_catalog WHERE memory_id = ?").get(result.memory_id))
        .toMatchObject({ authority: "human_authored", scope_kind: "project", project_id: fixtureProjects.alpha.id, lifecycle: "active" });
      expect(database.prepare("SELECT apply_state FROM dream_items WHERE item_id = ?").get(ruleKeep.itemId)).toMatchObject({ apply_state: "accepted" });
    } finally {
      database.close();
    }
    expect((await inbox()).rules.map((rule) => rule.id)).toEqual([ruleDrop.id]);
    expect(await summary()).toMatchObject({ total: 5, rules: 1 });

    // A closed suggestion cannot be accepted again.
    const again = await callDashboard(server, `/api/rules/${ruleKeep.id}/accept`, { body: { apply: false } });
    expect(again.status).toBe(422);
    expect(again.body.error?.code).toBe("suggestion_closed");
  });

  test("dismissing a rule previews what happens, then records the dismissal", async () => {
    const preview = await callDashboard(server, `/api/rules/${ruleDrop.id}/dismiss`, { body: { apply: false } });
    expect(preview.body.result).toMatchObject({ dryRun: true, suggestion: ruleDrop.id, state: "open", wouldDismiss: true, text: ruleDrop.text });
    expect((await inbox()).rules).toHaveLength(1);

    const applied = await callDashboard(server, `/api/rules/${ruleDrop.id}/dismiss`, { body: { apply: true } });
    expect(applied.body.result).toMatchObject({ dryRun: false, suggestion: ruleDrop.id, state: "dismissed" });
    expect((await inbox()).rules).toEqual([]);

    const after = await callDashboard(server, `/api/rules/${ruleDrop.id}/dismiss`, { body: { apply: false } });
    expect(after.body.result).toMatchObject({ state: "dismissed", wouldDismiss: false });
  });

  test("dismissing an instruction suggestion previews, then removes it for good", async () => {
    const preview = await callDashboard(server, "/api/instructions/M:1/dismiss", { body: { apply: false } });
    expect(preview.body.result).toMatchObject({
      dryRun: true, label: "M:1", memoryId: fixture.memoryIds[0], statement: "回复用户时默认使用中文。",
      files: [instructionFile], alreadyDismissed: false, wouldDismiss: true
    });
    expect((await inbox()).instructions).toHaveLength(1);

    const applied = await callDashboard(server, `/api/instructions/${encodeURIComponent("M:1")}/dismiss`, { body: { apply: true } });
    expect(applied.body.result).toMatchObject({ dryRun: false, memoryId: fixture.memoryIds[0], dismissed: true });
    expect((await inbox()).instructions).toEqual([]);
    const state = await readInstructionSuggestions(fixture.runtimeRoot);
    expect(state.dismissed[fixture.memoryIds[0] ?? ""]).toBe(fixtureNow);
    expect(await summary()).toEqual({ total: 4, rules: 0, instructions: 0, merges: 0, reviewDue: 1, parseErrors: 1, conflicts: 2 });
  });

  test("validates write requests and reports unknown items as 404", async () => {
    const cases: readonly [string, unknown, number, string][] = [
      ["/api/rules/aaaa1111/accept", {}, 400, "invalid_request"],
      ["/api/rules/aaaa1111/accept", { apply: "yes" }, 400, "invalid_request"],
      ["/api/rules/aaaa1111/accept", { text: "  ", apply: false }, 400, "invalid_request"],
      ["/api/rules/aaaa1111/accept", { scope: "team", apply: false }, 400, "invalid_request"],
      ["/api/rules/aaaa1111/dismiss", { apply: true, extra: 1 }, 400, "invalid_request"],
      ["/api/rules/deadbeef/accept", { apply: false }, 404, "suggestion_not_found"],
      ["/api/rules/deadbeef/dismiss", { apply: false }, 404, "suggestion_not_found"],
      ["/api/rules/deadbeef/dismiss", { apply: true }, 404, "suggestion_not_found"],
      ["/api/instructions/M:999/dismiss", { apply: false }, 404, "memory_not_found"],
      ["/api/instructions/M:999/dismiss", { apply: true }, 404, "memory_not_found"],
      ["/api/instructions/abc/dismiss", { apply: false }, 400, "invalid_request"]
    ];
    for (const [path, body, status, code] of cases) {
      const response = await callDashboard(server, path, { body });
      expect([path, response.status, response.body.error?.code]).toEqual([path, status, code]);
    }
    // Writes need the dashboard header like every other POST.
    const forged = await callDashboard(server, "/api/rules/aaaa1111/dismiss", { body: { apply: true }, headers: { "X-MemStore-Dashboard": "0" } });
    expect(forged.status).toBe(403);
  });
});
