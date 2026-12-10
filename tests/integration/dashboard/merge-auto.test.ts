import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { afterAll, beforeAll, expect, test } from "vitest";

import type { DashboardServer } from "../../../src/dashboard/server.js";
import { mergeSuggestionsPath, type MergeCheckRecord, type MergeSuggestionState } from "../../../src/dreaming/merges.js";
import { openRuntimeDatabaseReadOnly } from "../../../src/runtime/database.js";
import {
  callDashboard,
  createDashboardFixture,
  fixtureNow,
  fixtureProjects,
  startFixtureDashboard,
  type DashboardFixture
} from "../../helpers/dashboard-fixture.js";

// ADR-0201: with automatic merging on, 待处理 lists every open draft with where the check stands,
// and counts only those left to the user.
let fixture: DashboardFixture;
let server: DashboardServer;

const check = (overrides: Partial<MergeCheckRecord>): MergeCheckRecord => ({
  at: fixtureNow, round: 1, pass: true, sameTopic: true, verdict: "accept", lost: [], added: [], statementOk: true, reason: "完整", missing: [],
  ...overrides
});

beforeAll(async () => {
  fixture = await createDashboardFixture();
  const configPath = join(fixture.runtimeRoot, "config.toml");
  const config = await readFile(configPath, "utf8").catch(() => "schema_version = 1\n");
  await writeFile(configPath, `${config.trimEnd()}\n\n[dreaming]\nenabled = true\n`);
  const database = await openRuntimeDatabaseReadOnly(fixture.runtimeRoot);
  const revision = (index: number) => String(database.prepare("SELECT current_revision_id FROM memory_catalog WHERE memory_id = ?")
    .get(fixture.memoryIds[index] ?? "")?.current_revision_id);
  const member = (index: number) => ({ memoryId: fixture.memoryIds[index] ?? "", memoryRef: index + 1, revisionId: revision(index) });
  const suggestion = (id: string, extra: object) => ({
    id, scope: { kind: "project" as const, projectId: fixtureProjects.alpha.id }, members: [member(1), member(2)], others: [],
    title: id, statement: "alpha-app: typecheck before committing.", detail: "", reason: "", suggestedAt: fixtureNow, ...extra
  });
  const state: MergeSuggestionState = {
    version: 1, cycleCompletedAt: fixtureNow, judgments: {}, dismissed: {}, accepted: {}, accepting: {},
    suggestions: [
      suggestion("checking0000", {}),
      suggestion("revising0000", { check: check({ pass: false, verdict: "minor_edits", lost: ["the lease rule"] }) }),
      suggestion("queued000000", { check: check({}) }),
      suggestion("failed000000", { check: check({ round: 2, pass: false, verdict: "minor_edits", missing: ["17891"] }) })
    ]
  };
  database.close();
  const path = mergeSuggestionsPath(fixture.runtimeRoot);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(state));
  server = await startFixtureDashboard(fixture);
});

afterAll(async () => {
  await server.close();
  await fixture.cleanup();
});

test("each draft says where the automatic check stands; only failed ones count as the user's", async () => {
  const merges = ((await callDashboard(server, "/api/inbox")).body.result as { merges: { id: string; auto: string; check?: MergeCheckRecord }[] }).merges;
  expect(Object.fromEntries(merges.map((merge) => [merge.id, merge.auto]))).toEqual({
    checking0000: "checking", revising0000: "revising", queued000000: "queued", failed000000: "failed"
  });
  expect(merges.find((merge) => merge.id === "failed000000")?.check?.missing).toEqual(["17891"]);
  expect(((await callDashboard(server, "/api/inbox/summary")).body.result as { merges: number }).merges).toBe(1);
});
