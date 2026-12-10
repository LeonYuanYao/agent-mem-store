import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import type { DashboardServer } from "../../../src/dashboard/server.js";
import { mergeSuggestionsPath, readMergeSuggestions, type MergeSuggestionState } from "../../../src/dreaming/merges.js";
import { openRuntimeDatabaseReadOnly } from "../../../src/runtime/database.js";
import {
  callDashboard,
  createDashboardFixture,
  fixtureNow,
  fixtureProjects,
  startFixtureDashboard,
  type DashboardFixture
} from "../../helpers/dashboard-fixture.js";

// ADR-0200: merge suggestions are listed in 待处理 and accepted or declined there. The state file is
// written directly here; tests/integration/dreaming/merges.test.ts covers how dreaming drafts it.
let fixture: DashboardFixture;
let server: DashboardServer;

async function revisionOf(memoryId: string): Promise<string> {
  const database = await openRuntimeDatabaseReadOnly(fixture.runtimeRoot);
  try {
    return String(database.prepare("SELECT current_revision_id FROM memory_catalog WHERE memory_id = ?").get(memoryId)?.current_revision_id);
  } finally {
    database.close();
  }
}

beforeAll(async () => {
  fixture = await createDashboardFixture();
  const member = async (index: number, revision?: string) => ({
    memoryId: fixture.memoryIds[index] ?? "", memoryRef: index + 1, revisionId: revision ?? await revisionOf(fixture.memoryIds[index] ?? "")
  });
  const state: MergeSuggestionState = {
    version: 1,
    cycleCompletedAt: fixtureNow,
    judgments: {},
    dismissed: {},
    accepted: {},
    accepting: {},
    suggestions: [
      {
        id: "aaaabbbbcccc", scope: { kind: "project", projectId: fixtureProjects.alpha.id },
        members: [await member(1), await member(2)], others: [await member(7)],
        title: "alpha 提交与 worker", statement: "alpha-app: typecheck before committing; the worker needs a lease to write.",
        detail: "- Run pnpm typecheck before committing.\n- The worker must never write the database without a lease.",
        reason: "同一个项目的开发约定", suggestedAt: fixtureNow
      },
      {
        // Drafted from a revision M:4 no longer has: stale, so not listed.
        id: "ddddeeeeffff", scope: { kind: "project", projectId: fixtureProjects.beta.id },
        members: [await member(3, "msrev_123e4567-e89b-42d3-a456-426614179999"), await member(1)], others: [],
        title: "stale", statement: "stale", detail: "", reason: "", suggestedAt: fixtureNow
      }
    ]
  };
  const path = mergeSuggestionsPath(fixture.runtimeRoot);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(state));
  server = await startFixtureDashboard(fixture);
});

afterAll(async () => {
  await server.close();
  await fixture.cleanup();
});

interface InboxMerge {
  id: string;
  scopeName: string;
  title: string;
  members: { label: string; body: string }[];
  others: { label: string }[];
}

describe("merge suggestions in the inbox", () => {
  test("lists current suggestions with the members' text and counts them", async () => {
    const merges = ((await callDashboard(server, "/api/inbox")).body.result as { merges: InboxMerge[] }).merges;
    expect(merges.map((merge) => merge.id)).toEqual(["aaaabbbbcccc"]);
    expect(merges[0]).toMatchObject({ scopeName: "alpha-app", title: "alpha 提交与 worker", others: [{ label: "M:8" }] });
    expect(merges[0]?.members.map((member) => member.label)).toEqual(["M:2", "M:3"]);
    expect(merges[0]?.members[0]?.body).toContain("pnpm typecheck");
    expect(((await callDashboard(server, "/api/inbox/summary")).body.result as { merges: number }).merges).toBe(1);
  });

  test("accepting previews, then writes the merged memory and archives the members", async () => {
    const preview = await callDashboard(server, "/api/merges/aaaabbbbcccc/accept", { body: { apply: false } });
    expect(preview.status, JSON.stringify(preview.body.error)).toBe(200);
    expect(preview.body.result).toMatchObject({ dryRun: true, state: "preview", members: ["M:2", "M:3"], mergedLabel: null });

    expect((await callDashboard(server, "/api/merges/aaaabbbbcccc/accept", { body: { statement: " ", apply: true } })).status).toBe(400);
    // The user corrected the statement before accepting.
    const applied = await callDashboard(server, "/api/merges/aaaabbbbcccc/accept",
      { body: { statement: "alpha-app: run pnpm typecheck before committing; the worker writes only with a lease.", apply: true } });
    expect(applied.status, JSON.stringify(applied.body.error)).toBe(200);
    const result = applied.body.result as { state: string; mergedLabel: string };
    expect(result.state).toBe("merged");
    expect(result.mergedLabel).toBe("M:9");
    const merged = (await callDashboard(server, `/api/memories/${result.mergedLabel}`)).body.result as { lifecycle: string; body: string; title: string; provenance: { kind: string }[] };
    expect(merged.lifecycle).toBe("active");
    expect(merged.title).toBe("alpha 提交与 worker");
    expect(merged.body).toBe("alpha-app: run pnpm typecheck before committing; the worker writes only with a lease.\n\n" +
      "- Run pnpm typecheck before committing.\n- The worker must never write the database without a lease.");
    expect(merged.provenance.filter((entry) => entry.kind === "merged_from")).toHaveLength(2);
    const member = (await callDashboard(server, "/api/memories/M:2")).body.result as { lifecycle: string; successor: { label: string } };
    expect(member).toMatchObject({ lifecycle: "archived", successor: { label: "M:9" } });
    expect(((await callDashboard(server, "/api/inbox")).body.result as { merges: InboxMerge[] }).merges).toEqual([]);
  });

  test("declining and unknown or stale suggestions", async () => {
    expect((await callDashboard(server, "/api/merges/aaaabbbbcccc/accept", { body: { apply: false } })).status).toBe(404);
    const stale = await callDashboard(server, "/api/merges/ddddeeeeffff/accept", { body: { apply: false } });
    expect([stale.status, stale.body.error?.code]).toEqual([409, "suggestion_stale"]);
    const dismissPreview = await callDashboard(server, "/api/merges/ddddeeeeffff/dismiss", { body: { apply: false } });
    expect(dismissPreview.body.result).toMatchObject({ dryRun: true, members: ["M:4", "M:2"] });
    const dismissed = await callDashboard(server, "/api/merges/ddddeeeeffff/dismiss", { body: { apply: true } });
    expect(dismissed.body.result).toMatchObject({ dryRun: false, id: "ddddeeeeffff" });
    const state = await readMergeSuggestions(fixture.runtimeRoot);
    expect(state.suggestions).toEqual([]);
    expect(Object.keys(state.dismissed)).toHaveLength(1);
    expect((await callDashboard(server, "/api/merges/ddddeeeeffff/dismiss", { body: { apply: true } })).status).toBe(404);
  });
});

describe("a merge in 最近整理 and its undo (ADR-0201)", () => {
  interface RecentMerge { id: string; auto: boolean; undoable: boolean; undoneAt: string | null; members: string[]; merged: { label: string } | null }
  const recentMerges = async () => ((await callDashboard(server, "/api/dreams/recent?hours=168")).body.result as { merges: RecentMerge[] }).merges;

  test("the accepted merge is listed with its members and can be undone", async () => {
    const [listed] = await recentMerges();
    expect(listed).toMatchObject({ id: "aaaabbbbcccc", auto: false, undoable: true, undoneAt: null, members: ["M:2", "M:3"], merged: { label: "M:9" } });
    const preview = await callDashboard(server, "/api/merges/aaaabbbbcccc/undo", { body: { apply: false } });
    expect(preview.body.result).toMatchObject({ dryRun: true, state: "preview", merged: "M:9", members: ["M:2", "M:3"] });
    expect(((await callDashboard(server, "/api/memories/M:2")).body.result as { lifecycle: string }).lifecycle).toBe("archived");

    const undone = await callDashboard(server, "/api/merges/aaaabbbbcccc/undo", { body: { apply: true } });
    expect(undone.status, JSON.stringify(undone.body.error)).toBe(200);
    expect(undone.body.result).toMatchObject({ dryRun: false, state: "undone" });
    for (const label of ["M:2", "M:3"]) {
      expect(((await callDashboard(server, `/api/memories/${label}`)).body.result as { lifecycle: string }).lifecycle).toBe("active");
    }
    expect(((await callDashboard(server, "/api/memories/M:9")).body.result as { lifecycle: string }).lifecycle).toBe("archived");
    expect((await recentMerges())[0]).toMatchObject({ id: "aaaabbbbcccc", undoable: false, undoneAt: fixtureNow });
    expect((await callDashboard(server, "/api/merges/nosuchmerge/undo", { body: { apply: false } })).status).toBe(404);
  });
});
