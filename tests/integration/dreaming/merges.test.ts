import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";

import {
  dismissMergeSuggestion,
  memberSetKey,
  mergeCandidates,
  mergeSuggestionsPath,
  readMergeSuggestions,
  recordMergeStarted,
  refreshMergeSuggestions,
  updateMergeSuggestions
} from "../../../src/dreaming/merges.js";
import type { DreamModel, MergeDraft } from "../../../src/dreaming/model.js";
import { dreamingPolicyVersion } from "../../../src/memories/origins.js";
import { acceptMergeSuggestion } from "../../../src/operations/memory-merge.js";
import { buildRetrievalIndex, type EmbeddingAdapter } from "../../../src/retrieval/index.js";
import { openRuntimeDatabase } from "../../../src/runtime/database.js";
import { readCanonicalMemory, writeCanonicalMemory, type CanonicalMemory } from "../../../src/vault/index.js";
import { makeCanonicalMemory } from "../../helpers/canonical-memory.js";

// ADR-0200: themes of agent-derived fragments in one hall get a weekly merge draft; the user accepts or declines it.
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const project = "msproj_123e4567-e89b-42d3-a456-426614178000";
const now = "2026-12-10T03:00:00.000Z";

/**
 * Texts carry a tag like `[q2]`: the letter picks a base axis (q 0, d 4, s 8) and the digit a small
 * extra axis, so members of one letter are about 0.99 alike and different letters are orthogonal.
 */
const taggedEmbedding: EmbeddingAdapter = {
  identity: { adapterVersion: "merge-test-v1", modelIdentity: "merge-test", artifactSha256: "f".repeat(64), dimensions: 12, normalization: "l2" },
  embed: (texts) => Promise.resolve(texts.map((text) => {
    const vector = Array.from({ length: 12 }, () => 0);
    const tag = /\[([qds])(\d)\]/u.exec(text);
    const bases: Readonly<Record<string, number>> = { q: 0, d: 4, s: 8 };
    const base = bases[tag?.[1] ?? ""] ?? 11;
    vector[base] = 1;
    vector[base + 1 + Number(tag?.[2] ?? 0) % 3] = 0.1;
    const length = Math.hypot(...vector);
    return vector.map((value) => value / length);
  }))
};

function memory(index: number, body: string, options: { authority?: CanonicalMemory["authority"]; category?: CanonicalMemory["primaryCategory"] } = {}): CanonicalMemory {
  const suffix = String(index).padStart(2, "0");
  return {
    ...makeCanonicalMemory({
      memoryId: `msmem_123e4567-e89b-42d3-a456-4266141780${suffix}`,
      revisionId: `msrev_123e4567-e89b-42d3-a456-4266141781${suffix}`,
      body,
      authority: options.authority ?? "agent_derived",
      primaryCategory: (options.category ?? "workflow_environment_toolchain") as Exclude<CanonicalMemory["primaryCategory"], "tombstone">,
      scope: { kind: "project", projectId: project },
      applicability: { summary: "Codex quota board", conditions: [] }
    }),
    provenance: [`session:merge-test-${suffix}`],
    ...(options.authority === "human_authored" ? {} : { policyVersion: dreamingPolicyVersion })
  };
}

const quota = [
  memory(1, "[q0] The quota board shows only the remaining quota."),
  memory(2, "[q1] The quota board shows percentages with the time they were fetched."),
  memory(3, "[q2] The quota board refreshes every Tuesday at 21:30.", { category: "durable_reference" })
];
// A theme with a Human-authored member is never merged.
const deploy = [
  memory(4, "[d0] Deploys need the cache directory resolved first."),
  memory(5, "[d1] Deploys fail when the cache directory is a symlink."),
  memory(6, "[d2] Always resolve the cache directory before deploying.", { authority: "human_authored" })
];
const single = memory(7, "[s0] Unrelated note about a different tool.");

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "memstore-merges-"));
  directories.push(root);
  const runtimeRoot = join(root, "runtime");
  const vaultRoot = join(root, "vault");
  await mkdir(runtimeRoot, { recursive: true });
  await mkdir(vaultRoot, { recursive: true });
  await writeFile(join(runtimeRoot, "config.toml"), "schema_version = 1\n");
  for (const entry of [...quota, ...deploy, single]) {
    await writeCanonicalMemory({ vaultRoot, runtimeRoot, actor: entry.authority === "human_authored" ? "human" : "agent", memory: entry });
  }
  await buildRetrievalIndex({ runtimeRoot, vaultRoot, adapter: taggedEmbedding, builtAt: now });
  return { runtimeRoot, vaultRoot };
}

/** Merges every member it is given, with a draft that names each. */
function draftingModel(calls: string[][], options: { fail?: boolean; merge?: boolean } = {}): Pick<DreamModel, "draftMerges"> {
  return {
    draftMerges: (request) => {
      calls.push(request.groups.flatMap((group) => group.members.map((member) => member.text)));
      if (options.fail === true) return Promise.reject(new Error("network down"));
      const results: MergeDraft[] = request.groups.map((group) => ({
        id: group.id, merge: options.merge ?? true, members: group.members.map((member) => member.id),
        title: "Codex 额度看板", statement: "The quota board shows remaining quota as percentages with fetch time.",
        detail: "- Refreshes every Tuesday at 21:30.", reason: "A1、A2 and A3 describe one board"
      }));
      return Promise.resolve({ results, usage: { tokens: 42, seconds: 3 } });
    }
  };
}

test("only themes of agent-derived memories in one hall are candidates", async () => {
  const { runtimeRoot, vaultRoot } = await fixture();
  const { groups } = await mergeCandidates({ runtimeRoot, vaultRoot });
  expect(groups).toHaveLength(1);
  expect(groups[0]?.scope).toEqual({ kind: "project", projectId: project });
  expect(groups[0]?.members.map((member) => member.memoryId).sort()).toEqual(quota.map((entry) => entry.memoryId).sort());
});

test("drafts once a week, records failures, and suggests what the model would merge", async () => {
  const { runtimeRoot, vaultRoot } = await fixture();
  const calls: string[][] = [];

  const failed = await refreshMergeSuggestions({ runtimeRoot, vaultRoot, model: draftingModel(calls, { fail: true }), now });
  expect(failed.outcome).toBe("failed");
  // The same themes are not retried within the day.
  expect((await refreshMergeSuggestions({ runtimeRoot, vaultRoot, model: draftingModel(calls), now })).outcome).toBe("waiting_after_failure");

  const later = "2026-12-11T03:00:00.000Z";
  const judged = await refreshMergeSuggestions({ runtimeRoot, vaultRoot, model: draftingModel(calls), now: later });
  expect(judged.outcome).toBe("judged");
  expect(judged.usage?.tokens).toBe(42);
  expect(calls).toHaveLength(2);
  expect(calls[1]?.some((text) => text.includes("[d"))).toBe(false);
  const [suggestion] = judged.state.suggestions;
  expect(suggestion).toMatchObject({ title: "Codex 额度看板", scope: { kind: "project", projectId: project }, others: [] });
  // Aliases in the reason become the members' references.
  expect(suggestion?.reason).toMatch(/^M:\d+、M:\d+ and M:\d+ describe one board$/u);
  expect(suggestion?.members.map((member) => member.memoryId).sort()).toEqual(quota.map((entry) => entry.memoryId).sort());
  expect(judged.state.cycleCompletedAt).toBe(later);

  // Within the week nothing runs; a forced refresh finds nothing new to judge.
  expect((await refreshMergeSuggestions({ runtimeRoot, vaultRoot, model: draftingModel(calls), now: "2026-12-15T03:00:00.000Z" })).outcome).toBe("not_due");
  expect((await refreshMergeSuggestions({ runtimeRoot, vaultRoot, model: draftingModel(calls), now: later, force: true })).outcome).toBe("current");
  expect(calls).toHaveLength(2);
  expect(JSON.parse(await readFile(mergeSuggestionsPath(runtimeRoot), "utf8"))).toMatchObject({ version: 1 });
});

test("a theme the model would not merge is not suggested", async () => {
  const { runtimeRoot, vaultRoot } = await fixture();
  const refreshed = await refreshMergeSuggestions({ runtimeRoot, vaultRoot, model: draftingModel([], { merge: false }), now });
  expect(refreshed.outcome).toBe("judged");
  expect(refreshed.state.suggestions).toEqual([]);
  expect(Object.values(refreshed.state.judgments)).toEqual([expect.objectContaining({ merge: false, members: [] })]);
});

test("accepting writes one dreaming memory and archives the members pointing at it", async () => {
  const { runtimeRoot, vaultRoot } = await fixture();
  const { state } = await refreshMergeSuggestions({ runtimeRoot, vaultRoot, model: draftingModel([]), now });
  const id = state.suggestions[0]?.id ?? "";

  const preview = await acceptMergeSuggestion({ runtimeRoot, vaultRoot, id, now, preview: true });
  expect(preview).toMatchObject({ dryRun: true, state: "preview", title: "Codex 额度看板" });
  expect(preview.members).toHaveLength(3);
  for (const entry of quota) {
    expect((await readCanonicalMemory({ runtimeRoot, vaultRoot, memoryId: entry.memoryId }))?.memory.lifecycle).toBe("active");
  }

  const applied = await acceptMergeSuggestion({ runtimeRoot, vaultRoot, id, now, preview: false });
  expect(applied.state).toBe("merged");
  const mergedId = applied.merged?.memoryId ?? "";
  const merged = (await readCanonicalMemory({ runtimeRoot, vaultRoot, memoryId: mergedId }))?.memory;
  expect(merged).toMatchObject({
    lifecycle: "active", authority: "agent_derived", policyVersion: dreamingPolicyVersion, scope: { kind: "project", projectId: project },
    // Two of the three members were filed under workflow.
    primaryCategory: "workflow_environment_toolchain",
    applicability: { summary: "Codex 额度看板", conditions: [] },
    body: "The quota board shows remaining quota as percentages with fetch time.\n\n- Refreshes every Tuesday at 21:30."
  });
  expect(merged?.semanticContract.claims).toEqual(["The quota board shows remaining quota as percentages with fetch time.", "Refreshes every Tuesday at 21:30."]);
  expect(merged?.provenance.filter((entry) => entry.startsWith("merged-from:")).sort())
    .toEqual(quota.map((entry) => `merged-from:${entry.memoryId}`).sort());
  for (const entry of quota) {
    const member = (await readCanonicalMemory({ runtimeRoot, vaultRoot, memoryId: entry.memoryId }))?.memory;
    expect(member).toMatchObject({ lifecycle: "archived", successorMemoryId: mergedId });
    expect(member?.lifecycleDetails.reason).toBe(`merged:${id}`);
  }
  const database = await openRuntimeDatabase(runtimeRoot);
  try {
    expect(database.prepare("SELECT created_run_id FROM dream_memories WHERE memory_id = ?").get(mergedId)).toEqual({ created_run_id: `merge:${id}` });
  } finally {
    database.close();
  }
  const after = await readMergeSuggestions(runtimeRoot);
  expect(after.suggestions).toEqual([]);
  expect(after.accepted[id]?.memoryId).toBe(mergedId);
  await expect(acceptMergeSuggestion({ runtimeRoot, vaultRoot, id, now, preview: false })).rejects.toMatchObject({ code: "suggestion_not_found" });
});

test("a member changed after the draft refuses the merge", async () => {
  const { runtimeRoot, vaultRoot } = await fixture();
  const { state } = await refreshMergeSuggestions({ runtimeRoot, vaultRoot, model: draftingModel([]), now });
  const loaded = await readCanonicalMemory({ runtimeRoot, vaultRoot, memoryId: quota[0]?.memoryId ?? "" });
  if (loaded === undefined) throw new Error("fixture memory missing");
  await writeCanonicalMemory({ runtimeRoot, vaultRoot, actor: "agent", expectedContentIdentity: loaded.contentIdentity,
    memory: { ...loaded.memory, revisionId: "msrev_123e4567-e89b-42d3-a456-426614178199", predecessorRevisionId: loaded.memory.revisionId,
      revisedAt: now, body: "[q0] The quota board shows only the remaining quota, in green." } });
  await expect(acceptMergeSuggestion({ runtimeRoot, vaultRoot, id: state.suggestions[0]?.id ?? "", now, preview: true }))
    .rejects.toMatchObject({ code: "suggestion_stale" });
  for (const entry of quota) {
    expect((await readCanonicalMemory({ runtimeRoot, vaultRoot, memoryId: entry.memoryId }))?.memory.lifecycle).toBe("active");
  }
});

test("declined members are not suggested together again, even after they change", async () => {
  const { runtimeRoot, vaultRoot } = await fixture();
  const { state } = await refreshMergeSuggestions({ runtimeRoot, vaultRoot, model: draftingModel([]), now });
  const dismissed = await dismissMergeSuggestion({ runtimeRoot, id: state.suggestions[0]?.id ?? "", now });
  expect(dismissed.members).toHaveLength(3);
  expect((await readMergeSuggestions(runtimeRoot)).suggestions).toEqual([]);

  const loaded = await readCanonicalMemory({ runtimeRoot, vaultRoot, memoryId: quota[2]?.memoryId ?? "" });
  if (loaded === undefined) throw new Error("fixture memory missing");
  await writeCanonicalMemory({ runtimeRoot, vaultRoot, actor: "agent", expectedContentIdentity: loaded.contentIdentity,
    memory: { ...loaded.memory, revisionId: "msrev_123e4567-e89b-42d3-a456-426614178198", predecessorRevisionId: loaded.memory.revisionId, revisedAt: now } });
  const calls: string[][] = [];
  const again = await refreshMergeSuggestions({ runtimeRoot, vaultRoot, model: draftingModel(calls), now, force: true });
  // The changed theme is judged again, but the same members stay declined.
  expect(calls).toHaveLength(1);
  expect(again.state.suggestions).toEqual([]);
});

test("a member the user set apart keeps its theme out of the candidates", async () => {
  const { runtimeRoot, vaultRoot } = await fixture();
  const loaded = await readCanonicalMemory({ runtimeRoot, vaultRoot, memoryId: quota[1]?.memoryId ?? "" });
  if (loaded === undefined) throw new Error("fixture memory missing");
  await writeCanonicalMemory({ runtimeRoot, vaultRoot, actor: "agent", expectedContentIdentity: loaded.contentIdentity,
    memory: { ...loaded.memory, revisionId: "msrev_123e4567-e89b-42d3-a456-426614178197", predecessorRevisionId: loaded.memory.revisionId,
      revisedAt: now, startup: "never" } });
  expect((await mergeCandidates({ runtimeRoot, vaultRoot })).groups).toEqual([]);
});

test("a dismissal made while the model is drafting is kept", async () => {
  const { runtimeRoot, vaultRoot } = await fixture();
  const model: Pick<DreamModel, "draftMerges"> = {
    draftMerges: async (request) => {
      // The user declines these members in the dashboard while the call runs.
      await updateMergeSuggestions(runtimeRoot, (state) => ({ ...state, dismissed: { ...state.dismissed, [memberSetKey(quota.map((entry) => entry.memoryId))]: now } }));
      return draftingModel([]).draftMerges?.(request) ?? Promise.reject(new Error("no model"));
    }
  };
  const refreshed = await refreshMergeSuggestions({ runtimeRoot, vaultRoot, model, now });
  expect(refreshed.outcome).toBe("judged");
  expect(refreshed.state.suggestions).toEqual([]);
  expect(Object.keys((await readMergeSuggestions(runtimeRoot)).dismissed)).toHaveLength(1);
});

test("an acceptance interrupted after it started finishes with the same merged memory", async () => {
  const { runtimeRoot, vaultRoot } = await fixture();
  const { state } = await refreshMergeSuggestions({ runtimeRoot, vaultRoot, model: draftingModel([]), now });
  const id = state.suggestions[0]?.id ?? "";
  // The identity was recorded, then the process stopped before writing anything.
  const planned = "msmem_123e4567-e89b-42d3-a456-426614178555";
  await recordMergeStarted({ runtimeRoot, id, memoryId: planned });
  await expect(dismissMergeSuggestion({ runtimeRoot, id, now })).rejects.toMatchObject({ code: "merge_in_progress" });
  const applied = await acceptMergeSuggestion({ runtimeRoot, vaultRoot, id, now, preview: false });
  expect(applied.merged?.memoryId).toBe(planned);
  for (const entry of quota) {
    expect((await readCanonicalMemory({ runtimeRoot, vaultRoot, memoryId: entry.memoryId }))?.memory).toMatchObject({ lifecycle: "archived", successorMemoryId: planned });
  }
  const after = await readMergeSuggestions(runtimeRoot);
  expect(after.accepting).toEqual({});
  expect(after.accepted[id]?.memoryId).toBe(planned);
});

test("an acceptance that archived some members resumes without writing a second merged memory", async () => {
  const { runtimeRoot, vaultRoot } = await fixture();
  const { state } = await refreshMergeSuggestions({ runtimeRoot, vaultRoot, model: draftingModel([]), now });
  const id = state.suggestions[0]?.id ?? "";
  const first = await acceptMergeSuggestion({ runtimeRoot, vaultRoot, id, now, preview: false });
  const mergedId = first.merged?.memoryId ?? "";
  // Put the run back to the moment after the first member was archived: restore the other two
  // and reopen the acceptance, as if archiving the second member had failed.
  for (const entry of quota.slice(1)) {
    const loaded = await readCanonicalMemory({ runtimeRoot, vaultRoot, memoryId: entry.memoryId });
    if (loaded === undefined) throw new Error("fixture memory missing");
    const rest: CanonicalMemory = { ...loaded.memory };
    delete (rest as { successorMemoryId?: string }).successorMemoryId;
    await writeCanonicalMemory({ runtimeRoot, vaultRoot, actor: "agent", expectedContentIdentity: loaded.contentIdentity,
      memory: { ...rest, revisionId: entry.revisionId.replace("4266141781", "4266141782"), predecessorRevisionId: loaded.memory.revisionId,
        revisedAt: now, lifecycle: "active", lifecycleDetails: {} } });
  }
  const reopened = await updateMergeSuggestions(runtimeRoot, (latest) => ({
    ...latest, accepted: {}, accepting: { [id]: mergedId },
    suggestions: state.suggestions.map((suggestion) => ({ ...suggestion, members: suggestion.members.map((member, position) =>
      position === 0 ? member : { ...member, revisionId: member.revisionId.replace("4266141781", "4266141782") }) }))
  }));
  expect(reopened.suggestions).toHaveLength(1);

  const resumed = await acceptMergeSuggestion({ runtimeRoot, vaultRoot, id, now, preview: false });
  expect(resumed.merged?.memoryId).toBe(mergedId);
  const database = await openRuntimeDatabase(runtimeRoot);
  try {
    // One merged memory, recorded once for dreaming.
    expect(database.prepare("SELECT COUNT(*) AS count FROM memory_catalog WHERE lifecycle = 'active' AND memory_id NOT IN (" +
      [...deploy, single].map(() => "?").join(",") + ")").get(...[...deploy, single].map((entry) => entry.memoryId))).toEqual({ count: 1 });
    expect(database.prepare("SELECT COUNT(*) AS count FROM dream_memories WHERE memory_id = ?").get(mergedId)).toEqual({ count: 1 });
  } finally {
    database.close();
  }
  for (const entry of quota) {
    expect((await readCanonicalMemory({ runtimeRoot, vaultRoot, memoryId: entry.memoryId }))?.memory).toMatchObject({ lifecycle: "archived", successorMemoryId: mergedId });
  }
});

test("a member whose file changed without the catalog catching up is refused before anything is written", async () => {
  const { runtimeRoot, vaultRoot } = await fixture();
  const { state } = await refreshMergeSuggestions({ runtimeRoot, vaultRoot, model: draftingModel([]), now });
  const database = await openRuntimeDatabase(runtimeRoot);
  try {
    // As if the file was edited in Obsidian and the Worker has not reconciled it yet.
    database.prepare("UPDATE memory_catalog SET content_identity = ? WHERE memory_id = ?").run("0".repeat(64), quota[2]?.memoryId ?? "");
  } finally {
    database.close();
  }
  await expect(acceptMergeSuggestion({ runtimeRoot, vaultRoot, id: state.suggestions[0]?.id ?? "", now, preview: false }))
    .rejects.toMatchObject({ code: "suggestion_stale" });
  const after = await readMergeSuggestions(runtimeRoot);
  expect(after.accepting).toEqual({});
  for (const entry of quota) {
    expect((await readCanonicalMemory({ runtimeRoot, vaultRoot, memoryId: entry.memoryId }))?.memory.lifecycle).toBe("active");
  }
});
