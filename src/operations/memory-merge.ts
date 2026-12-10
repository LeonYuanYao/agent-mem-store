import { randomUUID } from "node:crypto";

import { MemStoreCommandError } from "../contracts/envelope.js";
import { representationsFor, statementKey } from "../dreaming/apply.js";
import {
  mergeRules, overlapsDeclined, readMergeSuggestions, recordMergeAccepted, recordMergeStarted, recordMergeUndone, type MergeSuggestion
} from "../dreaming/merges.js";
import { archiveLifecycleDetails, loadArchiveRetentionMonths } from "../lifecycle/archive-retention.js";
import { safetyImportanceTag } from "../memories/categories.js";
import { dreamingPolicyVersion } from "../memories/origins.js";
import { formatMemoryReference } from "../memories/reference.js";
import { openRuntimeDatabase, openRuntimeDatabaseReadOnly } from "../runtime/database.js";
import { readCanonicalMemory, writeCanonicalMemory, type CanonicalMemory } from "../vault/index.js";
import { restoredLifecycleDetails } from "./memory-lifecycle.js";

/**
 * Accepting a merge suggestion (ADR-0200): the drafted Memory is written as dreaming Memory in
 * the members' scope, then every member is archived pointing at it. As with rescope the new
 * Memory comes first, so an interruption leaves the members active rather than the knowledge
 * gone. Nothing is deleted: archiving the merged Memory and restoring the members undoes it.
 *
 * The draft was made from the members as they were; if any changed or left since, or the catalog
 * has not caught up with an edit to its file, the merge is refused before anything is written
 * (`suggestion_stale`) and the next weekly pass drafts it again from what they are now. The new
 * Memory's identity is recorded before it is written, so accepting again after an interruption
 * finishes the same merge: it writes that Memory if it is missing and archives the members not
 * yet archived, and never writes a second one.
 *
 * Drafts that pass the automatic check are accepted the same way without asking (ADR-0201), and
 * any merge can be undone in one step (`undoMergeSuggestion`).
 */

const provenanceLimit = 24;

export interface MemoryMergeResult {
  readonly schemaVersion: 1;
  readonly dryRun: boolean;
  readonly state: "preview" | "merged";
  readonly suggestion: string;
  readonly scope: CanonicalMemory["scope"];
  readonly title: string;
  readonly statement: string;
  readonly detail: string;
  /** References of the Memories merged, and archived once applied. */
  readonly members: readonly string[];
  /** The Memory that holds the merged knowledge; set once applied. */
  readonly merged?: { readonly memoryId: string; readonly memoryRef: string; readonly revisionId: string };
}

interface CurrentMember {
  readonly memory: CanonicalMemory;
  readonly contentIdentity: string;
  /** Archived into `merged` by an earlier, interrupted acceptance. */
  readonly done: boolean;
}

/**
 * The members as the draft saw them: active at the drafted revision, with the catalog agreeing with
 * the file (an Agent revision needs that), or already archived into `merged` by an earlier attempt.
 */
async function currentMembers(
  request: { readonly runtimeRoot: string; readonly vaultRoot: string },
  suggestion: MergeSuggestion,
  merged: string | undefined
): Promise<CurrentMember[]> {
  const database = await openRuntimeDatabaseReadOnly(request.runtimeRoot);
  const catalog = (memoryId: string) => database.prepare("SELECT current_revision_id, content_identity FROM memory_catalog WHERE memory_id = ?").get(memoryId);
  try {
    const members: CurrentMember[] = [];
    for (const member of suggestion.members) {
      const loaded = await readCanonicalMemory({ runtimeRoot: request.runtimeRoot, vaultRoot: request.vaultRoot, memoryId: member.memoryId });
      if (merged !== undefined && loaded?.memory.lifecycle === "archived" && loaded.memory.successorMemoryId === merged) {
        members.push({ memory: loaded.memory, contentIdentity: loaded.contentIdentity, done: true });
        continue;
      }
      const row = catalog(member.memoryId);
      if (loaded === undefined || loaded.memory.lifecycle !== "active" || loaded.memory.revisionId !== member.revisionId ||
          row?.current_revision_id !== member.revisionId || row.content_identity !== loaded.contentIdentity) {
        throw new MemStoreCommandError("suggestion_stale",
          `M:${String(member.memoryRef)} changed or was archived after the draft was made; the next weekly pass drafts it again.`);
      }
      members.push({ memory: loaded.memory, contentIdentity: loaded.contentIdentity, done: false });
    }
    return members;
  } finally {
    database.close();
  }
}

/** The members' most common category, the first member's on a tie; kept safety-marked if any member was. */
function filing(members: readonly CanonicalMemory[]): Pick<CanonicalMemory, "primaryCategory" | "categoryTags" | "importanceTags"> {
  const counts = new Map<CanonicalMemory["categoryTags"][number], number>();
  for (const member of members) {
    if (member.primaryCategory !== "tombstone") counts.set(member.primaryCategory, (counts.get(member.primaryCategory) ?? 0) + 1);
  }
  let category: CanonicalMemory["categoryTags"][number] = "durable_reference";
  let best = 0;
  for (const [candidate, count] of counts) {
    if (count > best) {
      category = candidate;
      best = count;
    }
  }
  return {
    primaryCategory: category,
    categoryTags: [category],
    importanceTags: members.some((member) => member.importanceTags.includes(safetyImportanceTag)) ? [safetyImportanceTag] : []
  };
}

function mergedMemory(suggestion: MergeSuggestion, members: readonly CanonicalMemory[], now: string, memoryId: string): CanonicalMemory {
  const revisionId = `msrev_${randomUUID()}`;
  const body = suggestion.detail === "" ? suggestion.statement : `${suggestion.statement}\n\n${suggestion.detail}`;
  const facts = suggestion.detail.split("\n").map((line) => line.replace(/^\s*[-*]\s*/u, "").trim()).filter((line) => line !== "");
  const inherited = members.flatMap((member) => member.provenance.filter((entry) => !entry.startsWith("merged-from:")));
  return {
    schemaVersion: 1,
    memoryId,
    revisionId,
    scope: suggestion.scope,
    authority: "agent_derived",
    originKind: "model_extraction",
    sensitivity: "normal",
    lifecycle: "active",
    lifecycleDetails: {},
    ...filing(members),
    startup: "auto",
    applicability: { summary: suggestion.title, conditions: [] },
    validity: { state: "valid" },
    createdAt: now,
    revisedAt: now,
    // Every fact is a claim, so dreaming's reconciliation compares new knowledge with all of them.
    semanticContract: { schemaVersion: 1, claims: [suggestion.statement, ...facts], conditions: [], exclusions: [], preservedNegations: [] },
    representations: representationsFor(suggestion.statement, revisionId, body),
    provenance: [...new Set([...members.map((member) => `merged-from:${member.memoryId}`), ...inherited])].slice(0, provenanceLimit),
    injectionReceiptIds: [],
    relationships: [],
    contentIdentity: "0".repeat(64),
    // Dreaming Memory, so automatic injection admits it as it admitted the members (ADR-0148).
    policyVersion: dreamingPolicyVersion,
    body
  };
}

function requireReference(memory: CanonicalMemory): number {
  if (memory.memoryRef === undefined) throw new Error("The merged Memory has no M: reference yet.");
  return memory.memoryRef;
}

function result(suggestion: MergeSuggestion, dryRun: boolean): Omit<MemoryMergeResult, "state"> {
  return {
    schemaVersion: 1, dryRun, suggestion: suggestion.id, scope: suggestion.scope, title: suggestion.title,
    statement: suggestion.statement, detail: suggestion.detail,
    members: suggestion.members.map((member) => formatMemoryReference(member.memoryRef))
  };
}

/** The user's corrections to a draft before accepting it. */
export interface MergeEdits {
  readonly title?: string;
  readonly statement?: string;
  readonly detail?: string;
}

/** `memstore merges accept <id> [--preview]`; `edits` replace parts of the draft (from the dashboard). */
export async function acceptMergeSuggestion(request: {
  readonly runtimeRoot: string;
  readonly vaultRoot: string;
  readonly id: string;
  readonly now: string;
  readonly preview: boolean;
  readonly edits?: MergeEdits;
  /** Accepted by the automatic check rather than the user. */
  readonly auto?: boolean;
}): Promise<MemoryMergeResult> {
  const state = await readMergeSuggestions(request.runtimeRoot);
  const drafted = state.suggestions.find((entry) => entry.id === request.id.trim());
  if (drafted === undefined) throw new MemStoreCommandError("suggestion_not_found", `No open merge suggestion ${request.id}.`);
  /** The merged Memory of an acceptance that started and did not finish. */
  const resumed = state.accepting[drafted.id];
  const edits = request.edits ?? {};
  const suggestion: MergeSuggestion = {
    ...drafted,
    ...(edits.title === undefined ? {} : { title: edits.title.trim() }),
    ...(edits.statement === undefined ? {} : { statement: edits.statement.trim() }),
    ...(edits.detail === undefined ? {} : { detail: edits.detail.trim() })
  };
  if (suggestion.statement === "") throw new MemStoreCommandError("invalid_request", "The merged statement must not be empty.");
  const members = await currentMembers(request, suggestion, resumed);
  if (request.preview) return { ...result(suggestion, true), state: "preview" };

  const memoryId = resumed ?? `msmem_${randomUUID()}`;
  if (resumed === undefined) await recordMergeStarted({ runtimeRoot: request.runtimeRoot, id: suggestion.id, memoryId });
  const existing = resumed === undefined ? undefined
    : await readCanonicalMemory({ runtimeRoot: request.runtimeRoot, vaultRoot: request.vaultRoot, memoryId: resumed });
  const written = existing === undefined
    ? await writeCanonicalMemory({ runtimeRoot: request.runtimeRoot, vaultRoot: request.vaultRoot, actor: "agent",
        memory: mergedMemory(suggestion, members.map((member) => member.memory), request.now, memoryId) })
    : { memoryId: existing.memory.memoryId, memoryRef: requireReference(existing.memory), revisionId: existing.memory.revisionId };

  // Dreaming knows the merged Memory as its own from now on, so new knowledge on the topic is
  // reconciled with it even if archiving a member fails below.
  const database = await openRuntimeDatabase(request.runtimeRoot);
  try {
    database.prepare(
      `INSERT OR IGNORE INTO dream_memories(memory_id, statement_key, scope_kind, project_id, created_run_id, updated_run_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(written.memoryId, statementKey(suggestion.statement), suggestion.scope.kind,
      suggestion.scope.kind === "project" ? suggestion.scope.projectId : null, `merge:${suggestion.id}`, `merge:${suggestion.id}`, request.now, request.now);
  } finally {
    database.close();
  }

  const retention = await loadArchiveRetentionMonths(request);
  for (const { memory: member, contentIdentity, done } of members) {
    if (done) continue;
    const archivedRevision = `msrev_${randomUUID()}`;
    await writeCanonicalMemory({
      runtimeRoot: request.runtimeRoot, vaultRoot: request.vaultRoot, actor: "agent", expectedContentIdentity: contentIdentity,
      memory: {
        ...member,
        revisionId: archivedRevision,
        predecessorRevisionId: member.revisionId,
        revisedAt: request.now,
        lifecycle: "archived",
        lifecycleDetails: archiveLifecycleDetails({ previous: member.lifecycleDetails, archivedAt: request.now,
          reason: `merged:${suggestion.id}`, archiveRetentionMonths: retention }),
        successorMemoryId: written.memoryId,
        representations: {
          ...(member.representations.identity === undefined ? {} : { identity: { ...member.representations.identity, sourceRevisionId: archivedRevision } }),
          compact: { ...member.representations.compact, sourceRevisionId: archivedRevision },
          standard: { ...member.representations.standard, sourceRevisionId: archivedRevision }
        }
      }
    });
  }

  await recordMergeAccepted({ runtimeRoot: request.runtimeRoot, id: suggestion.id, memoryId: written.memoryId, now: request.now,
    ...(request.auto === true ? { auto: true } : {}), title: suggestion.title, members: suggestion.members });
  return { ...result(suggestion, false), state: "merged",
    merged: { memoryId: written.memoryId, memoryRef: formatMemoryReference(written.memoryRef), revisionId: written.revisionId } };
}

// ---------- Automatic merging and undo (ADR-0201) ----------

export interface AutoMergeResult {
  readonly merged: readonly MemoryMergeResult[];
  /** Drafts that passed the check and were left for the user, with why. */
  readonly held: readonly { readonly id: string; readonly reason: "safety" | "declined_before" | "weekly_limit" | "stale" | "failed" }[];
}

/** Whether any member carries the safety mark: such knowledge is merged only by the user. */
async function touchesSafety(request: { readonly runtimeRoot: string; readonly vaultRoot: string }, suggestion: MergeSuggestion): Promise<boolean> {
  for (const member of suggestion.members) {
    const loaded = await readCanonicalMemory({ runtimeRoot: request.runtimeRoot, vaultRoot: request.vaultRoot, memoryId: member.memoryId });
    if (loaded?.memory.importanceTags.includes(safetyImportanceTag) === true) return true;
  }
  return false;
}

/**
 * Merges every open draft that passed the automatic check, at most `autoPerWeek` in seven days,
 * leaving to the user drafts with a safety-marked member and drafts sharing two or more members
 * with a merge the user declined or undid. An automatic merge that was interrupted is finished
 * first. A draft that cannot be merged (its members changed) is skipped; the others still go ahead.
 */
export async function autoAcceptMergeSuggestions(request: { readonly runtimeRoot: string; readonly vaultRoot: string; readonly now: string }):
  Promise<AutoMergeResult> {
  const state = await readMergeSuggestions(request.runtimeRoot);
  const weekAgo = Date.parse(request.now) - 7 * 86_400_000;
  let used = Object.values(state.accepted).filter((entry) => entry.auto === true && Date.parse(entry.at) >= weekAgo).length;
  const merged: MemoryMergeResult[] = [];
  const held: { id: string; reason: AutoMergeResult["held"][number]["reason"] }[] = [];
  // Interrupted merges first: they already wrote, or were about to write, the merged Memory.
  const ordered = [...state.suggestions].sort((left, right) =>
    Number(state.accepting[right.id] !== undefined) - Number(state.accepting[left.id] !== undefined));
  for (const suggestion of ordered) {
    if (suggestion.check?.pass !== true) continue;
    if (overlapsDeclined(state, suggestion.members.map((member) => member.memoryId))) {
      held.push({ id: suggestion.id, reason: "declined_before" });
      continue;
    }
    if (used >= mergeRules.autoPerWeek && state.accepting[suggestion.id] === undefined) {
      held.push({ id: suggestion.id, reason: "weekly_limit" });
      continue;
    }
    if (await touchesSafety(request, suggestion)) {
      held.push({ id: suggestion.id, reason: "safety" });
      continue;
    }
    try {
      merged.push(await acceptMergeSuggestion({ ...request, id: suggestion.id, preview: false, auto: true }));
      used += 1;
    } catch (error) {
      held.push({ id: suggestion.id, reason: error instanceof MemStoreCommandError && error.code === "suggestion_stale" ? "stale" : "failed" });
    }
  }
  return { merged, held };
}

export interface MergeUndoResult {
  readonly schemaVersion: 1;
  readonly dryRun: boolean;
  readonly state: "preview" | "undone" | "already_undone";
  readonly suggestion: string;
  readonly title: string;
  /** The merged Memory, archived once applied. */
  readonly merged: string;
  /** The members, restored once applied. */
  readonly members: readonly string[];
}

/**
 * `memstore merges undo <id>`: restores the members a merge archived, then archives the merged
 * Memory, and never suggests merging those members again. Members first, so an interruption leaves
 * the knowledge active twice rather than not at all; undoing again finishes it. Knowledge a later
 * dreaming run added to the merged Memory stays with it in the archive.
 */
export async function undoMergeSuggestion(request: {
  readonly runtimeRoot: string;
  readonly vaultRoot: string;
  readonly id: string;
  readonly now: string;
  readonly preview: boolean;
}): Promise<MergeUndoResult> {
  const id = request.id.trim();
  const accepted = (await readMergeSuggestions(request.runtimeRoot)).accepted[id];
  if (accepted === undefined) throw new MemStoreCommandError("suggestion_not_found", `No merge ${id} to undo.`);
  if (accepted.members === undefined) {
    throw new MemStoreCommandError("undo_unavailable", `Merge ${id} did not record its members; restore them with \`memstore restore\`.`);
  }
  const mergedMemory = await readCanonicalMemory({ runtimeRoot: request.runtimeRoot, vaultRoot: request.vaultRoot, memoryId: accepted.memoryId });
  const base = {
    schemaVersion: 1 as const, suggestion: id, title: accepted.title ?? "",
    merged: mergedMemory?.memory.memoryRef === undefined ? accepted.memoryId : formatMemoryReference(mergedMemory.memory.memoryRef),
    members: accepted.members.map((member) => formatMemoryReference(member.memoryRef))
  };
  if (accepted.undoneAt !== undefined) return { ...base, dryRun: request.preview, state: "already_undone" };
  // Every member must come back before the merged Memory goes: one purged, or archived since for
  // another reason, would leave its knowledge only in the merged Memory.
  const members = await Promise.all(accepted.members.map(async (member) => ({
    member, loaded: await readCanonicalMemory({ runtimeRoot: request.runtimeRoot, vaultRoot: request.vaultRoot, memoryId: member.memoryId })
  })));
  const lost = members.filter(({ loaded }) => loaded?.memory.lifecycle !== "active" &&
    (loaded?.memory.lifecycle !== "archived" || loaded.memory.successorMemoryId !== accepted.memoryId));
  if (lost.length > 0) {
    throw new MemStoreCommandError("undo_unavailable", `${lost.map(({ member }) => formatMemoryReference(member.memoryRef)).join(", ")} ` +
      "can no longer be restored (purged, or archived for another reason); the merged Memory stays.");
  }
  if (request.preview) return { ...base, dryRun: true, state: "preview" };

  for (const { loaded } of members) {
    // Restored by an earlier attempt: left as it is.
    if (loaded?.memory.lifecycle !== "archived") continue;
    const revisionId = `msrev_${randomUUID()}`;
    // The successor pointer stays, as with `memstore restore`: the Vault keeps owned values a revision omits.
    const restored: CanonicalMemory = {
      ...loaded.memory,
      revisionId,
      predecessorRevisionId: loaded.memory.revisionId,
      revisedAt: request.now,
      lifecycle: "active",
      lifecycleDetails: restoredLifecycleDetails(loaded.memory.lifecycleDetails),
      representations: {
        ...(loaded.memory.representations.identity === undefined ? {} : { identity: { ...loaded.memory.representations.identity, sourceRevisionId: revisionId } }),
        compact: { ...loaded.memory.representations.compact, sourceRevisionId: revisionId },
        standard: { ...loaded.memory.representations.standard, sourceRevisionId: revisionId }
      }
    };
    await writeCanonicalMemory({ runtimeRoot: request.runtimeRoot, vaultRoot: request.vaultRoot, actor: "agent",
      expectedContentIdentity: loaded.contentIdentity, memory: restored });
  }

  if (mergedMemory?.memory.lifecycle === "active") {
    const revisionId = `msrev_${randomUUID()}`;
    const current = mergedMemory.memory;
    await writeCanonicalMemory({
      runtimeRoot: request.runtimeRoot, vaultRoot: request.vaultRoot, actor: "agent", expectedContentIdentity: mergedMemory.contentIdentity,
      memory: {
        ...current,
        revisionId,
        predecessorRevisionId: current.revisionId,
        revisedAt: request.now,
        lifecycle: "archived",
        lifecycleDetails: archiveLifecycleDetails({ previous: current.lifecycleDetails, archivedAt: request.now,
          reason: `merge_undone:${id}`, archiveRetentionMonths: await loadArchiveRetentionMonths(request) }),
        representations: {
          ...(current.representations.identity === undefined ? {} : { identity: { ...current.representations.identity, sourceRevisionId: revisionId } }),
          compact: { ...current.representations.compact, sourceRevisionId: revisionId },
          standard: { ...current.representations.standard, sourceRevisionId: revisionId }
        }
      }
    });
  }
  await recordMergeUndone({ runtimeRoot: request.runtimeRoot, id, now: request.now });
  return { ...base, dryRun: false, state: "undone" };
}
