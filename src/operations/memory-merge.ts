import { randomUUID } from "node:crypto";

import { MemStoreCommandError } from "../contracts/envelope.js";
import { representationsFor, statementKey } from "../dreaming/apply.js";
import { readMergeSuggestions, recordMergeAccepted, recordMergeStarted, type MergeSuggestion } from "../dreaming/merges.js";
import { archiveLifecycleDetails, loadArchiveRetentionMonths } from "../lifecycle/archive-retention.js";
import { safetyImportanceTag } from "../memories/categories.js";
import { dreamingPolicyVersion } from "../memories/origins.js";
import { formatMemoryReference } from "../memories/reference.js";
import { openRuntimeDatabase, openRuntimeDatabaseReadOnly } from "../runtime/database.js";
import { readCanonicalMemory, writeCanonicalMemory, type CanonicalMemory } from "../vault/index.js";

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

  await recordMergeAccepted({ runtimeRoot: request.runtimeRoot, id: suggestion.id, memoryId: written.memoryId, now: request.now });
  return { ...result(suggestion, false), state: "merged",
    merged: { memoryId: written.memoryId, memoryRef: formatMemoryReference(written.memoryRef), revisionId: written.revisionId } };
}
