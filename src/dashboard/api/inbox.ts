import { z } from "zod";

import { MemStoreCommandError } from "../../contracts/envelope.js";
import {
  dismissInstructionSuggestion,
  readInstructionSuggestions,
  type InstructionSuggestion
} from "../../dreaming/instructions.js";
import { readDreamingConfiguration } from "../../dreaming/config.js";
import {
  dismissMergeSuggestion, overlapsDeclined, readMergeSuggestion, readMergeSuggestions, type MergeSuggestion, type MergeSuggestionState
} from "../../dreaming/merges.js";
import { safetyImportanceTag } from "../../memories/categories.js";
import { findRuleSuggestion, type RuleSuggestion } from "../../dreaming/suggestions.js";
import { acceptMergeSuggestion, undoMergeSuggestion } from "../../operations/memory-merge.js";
import { SecretContentError, VaultRevisionConflictError } from "../../vault/index.js";
import { acceptRule, dismissRule, listRules } from "../../operations/rule-suggestions.js";
import type { DashboardContext } from "../context.js";
import { HttpError, type Route } from "../http.js";
import type { MemoryRecord } from "../store.js";
import { memorySummary, projectName, summaryLookups, type MemorySummary } from "./shared.js";

/** An open rule suggestion with the Project's dashboard name added. */
export interface InboxRule extends RuleSuggestion {
  readonly projectName: string;
}

export interface InboxInstruction extends InstructionSuggestion {
  /** Portable reference of the Global Memory, `M:123`. */
  readonly label: string;
}

export type MergeAutoState = "off" | "checking" | "revising" | "queued" | "safety" | "declined" | "failed" | "interrupted";

/** A merge suggestion (ADR-0200) whose members are all still as the draft saw them. */
export interface InboxMerge extends Omit<MergeSuggestion, "members" | "others"> {
  readonly scopeName: string;
  /** The Memories to merge, with their full text to compare with the draft. */
  readonly members: readonly (MemorySummary & { readonly body: string })[];
  /** Members of the theme the draft leaves out, still active. */
  readonly others: readonly MemorySummary[];
  /**
   * Where automatic merging (ADR-0201) stands: "off" when it is turned off; "checking" until the
   * check has run; "revising" after a first failed check; "queued" when it passed and the next run
   * merges it; "safety" when it passed but a member is safety-marked; "declined" when it passed but
   * shares members with a merge the user declined or undid; "failed" when it failed for good;
   * "interrupted" when an acceptance started and did not finish. Only "checking", "revising" and
   * "queued" are still the check's; the rest wait for the user.
   */
  readonly auto: MergeAutoState;
}

export interface OpenMergeEntry {
  readonly suggestion: MergeSuggestion;
  readonly members: readonly MemoryRecord[];
  readonly auto: MergeAutoState;
}

export function isAutomaticMergeEnabled(
  dreaming: Awaited<ReturnType<typeof readDreamingConfiguration>> | undefined
): boolean {
  return dreaming?.enabled === true && dreaming.merge_suggestions && dreaming.merge_auto;
}

export interface InboxParseError {
  readonly label: string;
  readonly path: string;
  readonly error: string;
  readonly lifecycle: MemoryRecord["lifecycle"];
}

interface MemoryLink {
  readonly id: string;
  readonly label: string;
}

/** Open conflicts, body-free: identities, scope and dates only. */
export type InboxConflict =
  | {
      readonly kind: "vault";
      readonly id: string;
      readonly memory: MemoryLink;
      readonly detectedAt: string;
    }
  | {
      readonly kind: "human";
      readonly id: string;
      readonly proposed: MemoryLink;
      readonly conflicting: readonly MemoryLink[];
      readonly scope: { readonly kind: string; readonly projectId: string | null; readonly projectName: string };
      readonly category: string;
      readonly sensitivity: string;
      readonly detectedBy: string;
      readonly createdAt: string;
    };

export interface InboxItems {
  readonly rules: readonly InboxRule[];
  readonly instructions: readonly InboxInstruction[];
  readonly merges: readonly InboxMerge[];
  readonly reviewDue: readonly MemorySummary[];
  readonly parseErrors: readonly InboxParseError[];
  readonly conflicts: readonly InboxConflict[];
}

const conflictLimit = 200;

function parseIdList(source: unknown): string[] {
  if (typeof source !== "string") return [];
  try {
    const parsed = z.array(z.string()).safeParse(JSON.parse(source));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

/**
 * Open merge suggestions whose members are all active at the revision the draft read (or already
 * archived into the merged Memory by an interrupted acceptance), with their ADR-0201 automatic
 * status. Shared with `GET /api/map/relations` (ADR-0208).
 */
export function resolveOpenMerges(
  state: MergeSuggestionState,
  records: readonly MemoryRecord[],
  automatic: boolean
): OpenMergeEntry[] {
  const byId = new Map(records.map((record) => [record.id, record]));
  const { suggestions, accepting } = state;
  const entries: OpenMergeEntry[] = [];
  for (const suggestion of suggestions) {
    const members = suggestion.members.map((member) => byId.get(member.memoryId));
    // A member an interrupted acceptance already archived counts, so the merge can be finished.
    const merged = accepting[suggestion.id];
    const current = members.every((record, position) => (record?.lifecycle === "active" &&
      record.revisionId === suggestion.members[position]?.revisionId) ||
      (merged !== undefined && record?.lifecycle === "archived" && record.memory?.successorMemoryId === merged));
    if (!current) continue;
    const resolved = members.filter((record): record is MemoryRecord => record !== undefined);
    const check = suggestion.check;
    const safety = resolved.some((record) => record.memory?.importanceTags.includes(safetyImportanceTag) === true);
    const auto: MergeAutoState = !automatic ? "off"
      : merged !== undefined ? "interrupted"
      : check === undefined ? "checking"
      : check.pass ? safety ? "safety" : overlapsDeclined(state, suggestion.members.map((member) => member.memoryId)) ? "declined" : "queued"
      : check.round === 1 && check.sameTopic ? "revising" : "failed";
    entries.push({ suggestion, members: resolved, auto });
  }
  return entries.sort((left, right) =>
    left.suggestion.suggestedAt.localeCompare(right.suggestion.suggestedAt) || left.suggestion.id.localeCompare(right.suggestion.id));
}

function openMerges(
  state: MergeSuggestionState,
  records: readonly MemoryRecord[],
  lookups: Awaited<ReturnType<typeof summaryLookups>>,
  automatic: boolean
): InboxMerge[] {
  const byId = new Map(records.map((record) => [record.id, record]));
  return resolveOpenMerges(state, records, automatic).map(({ suggestion, members, auto }) => ({
    ...suggestion,
    auto,
    scopeName: suggestion.scope.kind === "global" ? "全局" : projectName(lookups.projects, suggestion.scope.projectId),
    members: members.map((record) => ({ ...memorySummary(record, lookups), body: record.memory?.body ?? "" })),
    others: suggestion.others.flatMap((member) => {
      const record = byId.get(member.memoryId);
      return record?.lifecycle === "active" ? [memorySummary(record, lookups)] : [];
    })
  }));
}

async function collectInbox(context: DashboardContext): Promise<InboxItems> {
  const [rules, instructionState, mergeState, records, lookups, dreaming] = await Promise.all([
    listRules({ runtimeRoot: context.runtimeRoot }),
    readInstructionSuggestions(context.runtimeRoot),
    readMergeSuggestions(context.runtimeRoot),
    context.store.all(),
    summaryLookups(context),
    readDreamingConfiguration(context.runtimeRoot).catch(() => undefined)
  ]);
  const labels = new Map(records.map((record) => [record.id, record.label]));
  const link = (id: string): MemoryLink => ({ id, label: labels.get(id) ?? id });

  const conflicts = await context.read((database): InboxConflict[] => {
    const vault = database.prepare(
      `SELECT conflict_id, memory_id, detected_at FROM vault_conflicts
       WHERE state = 'open' ORDER BY detected_at DESC LIMIT ${String(conflictLimit)}`
    ).all().map((row): InboxConflict => ({
      kind: "vault",
      id: String(row.conflict_id),
      memory: link(String(row.memory_id)),
      detectedAt: String(row.detected_at)
    }));
    const human = database.prepare(
      `SELECT conflict_id, proposed_memory_id, conflicting_memory_ids_json, scope_kind, project_id,
              category, sensitivity, detected_by, created_at
       FROM human_memory_conflicts WHERE state = 'open' ORDER BY created_at DESC LIMIT ${String(conflictLimit)}`
    ).all().map((row): InboxConflict => {
      const projectId = typeof row.project_id === "string" ? row.project_id : null;
      return {
        kind: "human",
        id: String(row.conflict_id),
        proposed: link(String(row.proposed_memory_id)),
        conflicting: parseIdList(row.conflicting_memory_ids_json).map(link),
        scope: {
          kind: String(row.scope_kind),
          projectId,
          projectName: row.scope_kind === "global" ? "全局" : projectName(lookups.projects, projectId)
        },
        category: String(row.category),
        sensitivity: String(row.sensitivity),
        detectedBy: String(row.detected_by),
        createdAt: String(row.created_at)
      };
    });
    return [...human, ...vault];
  });

  return {
    rules: rules.suggestions
      .filter((suggestion) => suggestion.state === "open")
      .map((suggestion) => ({ ...suggestion, projectName: projectName(lookups.projects, suggestion.projectId) })),
    // Dismissing removes a suggestion from the list and records it; a dismissed Memory is never pending.
    instructions: instructionState.suggestions
      .filter((suggestion) => instructionState.dismissed[suggestion.memoryId] === undefined)
      .sort((left, right) => left.firstSuggestedAt.localeCompare(right.firstSuggestedAt) || left.memoryRef - right.memoryRef)
      .map((suggestion) => ({ ...suggestion, label: `M:${String(suggestion.memoryRef)}` })),
    merges: openMerges(mergeState, records, lookups, isAutomaticMergeEnabled(dreaming)),
    reviewDue: records
      .filter((record) => record.lifecycle === "active" &&
        (record.memory?.validity.state === "review_due" || record.memory?.validity.state === "invalid"))
      .map((record) => memorySummary(record, lookups)),
    parseErrors: records
      .filter((record): record is MemoryRecord & { readonly parseError: string } =>
        record.parseError !== undefined && record.lifecycle !== "tombstone")
      .map((record) => ({ label: record.label, path: record.path, error: record.parseError, lifecycle: record.lifecycle })),
    conflicts
  };
}

/** Drafts the automatic check is still handling (ADR-0201). */
export const mergeStillAutomatic: ReadonlySet<InboxMerge["auto"]> = new Set(["checking", "revising", "queued"]);

function counts(items: InboxItems) {
  const summary = {
    rules: items.rules.length,
    instructions: items.instructions.length,
    // A draft the automatic check is still handling is not the user's to do yet (ADR-0201).
    merges: items.merges.filter((merge) => !mergeStillAutomatic.has(merge.auto)).length,
    reviewDue: items.reviewDue.length,
    parseErrors: items.parseErrors.length,
    conflicts: items.conflicts.length
  };
  // Rule suggestions are history: dreaming stopped proposing them on 2026-12-03 (ADR-0193) and the
  // user chose to leave the remaining ones as they are, so they are listed but do not raise the badge.
  return { total: summary.instructions + summary.merges + summary.reviewDue + summary.parseErrors + summary.conflicts, ...summary };
}

/** Maps "not found" from the operations to 404; other command errors stay 422. */
async function notFoundAs404<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof MemStoreCommandError && (error.code === "suggestion_not_found" || error.code === "memory_not_found")) {
      throw new HttpError(404, error.code, error.message);
    }
    if (error instanceof MemStoreCommandError && error.code === "undo_unavailable") throw new HttpError(409, error.code, error.message);
    if (error instanceof MemStoreCommandError && error.code === "suggestion_stale") {
      throw new HttpError(409, error.code, "这组记忆在起草之后有改动或被归档了，下次每周整理会按现在的内容重新起草。");
    }
    throw error;
  }
}

const acceptBodySchema = z.object({
  text: z.string().trim().min(1, "text must not be empty.").max(4_000).optional(),
  scope: z.enum(["project", "global"]).optional(),
  apply: z.boolean()
}).strict();

const applyBodySchema = z.object({ apply: z.boolean() }).strict();

/** Accepting a merge draft, optionally corrected by the user first. */
const mergeAcceptBodySchema = z.object({
  title: z.string().trim().min(1).max(60).optional(),
  statement: z.string().trim().min(1, "statement must not be empty.").max(600).optional(),
  detail: z.string().max(6_000).optional(),
  apply: z.boolean()
}).strict();

function memoryReference(raw: string): number {
  const match = /^(?:M:)?([1-9][0-9]{0,9})$/u.exec(raw.trim());
  if (match?.[1] === undefined) throw new HttpError(400, "invalid_request", "Give the Memory as M:<number>.");
  return Number(match[1]);
}

export const routes: readonly Route[] = [
  {
    method: "GET",
    pattern: "/api/inbox/summary",
    name: "inbox.summary",
    // The sidebar badge asks on every page load.
    handler: (_request, context) => context.cached("inbox.summary", 30_000, async () => counts(await collectInbox(context)))
  },
  {
    method: "GET",
    pattern: "/api/inbox",
    name: "inbox.list",
    handler: async (_request, context) => collectInbox(context)
  },
  {
    method: "POST",
    pattern: "/api/rules/:id/accept",
    name: "rules.accept",
    handler: async (request, context) => {
      const body = acceptBodySchema.parse(request.body);
      const result = await notFoundAs404(() => acceptRule({
        runtimeRoot: context.runtimeRoot,
        vaultRoot: context.vaultRoot,
        id: request.params.id ?? "",
        ...(body.text === undefined ? {} : { text: body.text }),
        ...(body.scope === undefined ? {} : { scope: body.scope }),
        now: context.now(),
        preview: !body.apply
      }));
      // The portable reference of the Memory now holding the rule, so the page can link to it.
      const memoryId = result.memory_id;
      const memoryLabel = typeof memoryId === "string"
        ? await context.read((database) => {
          const reference = database.prepare("SELECT memory_ref FROM memory_catalog WHERE memory_id = ?").get(memoryId)?.memory_ref;
          return typeof reference === "number" ? `M:${String(reference)}` : null;
        })
        : null;
      return { dryRun: !body.apply, ...result, ...(memoryLabel === null ? {} : { memoryLabel }) };
    }
  },
  {
    method: "POST",
    pattern: "/api/rules/:id/dismiss",
    name: "rules.dismiss",
    handler: async (request, context) => {
      const body = applyBodySchema.parse(request.body);
      const id = request.params.id ?? "";
      if (body.apply) {
        return { dryRun: false, ...await notFoundAs404(() => dismissRule({ runtimeRoot: context.runtimeRoot, id, now: context.now() })) };
      }
      const suggestion = await notFoundAs404(() => context.read((database) => findRuleSuggestion(database, id)));
      if (suggestion.state === "accepted") {
        throw new MemStoreCommandError("suggestion_closed", `Suggestion ${suggestion.id} was accepted; archive its Memory instead.`);
      }
      return {
        dryRun: true,
        suggestion: suggestion.id,
        state: suggestion.state,
        text: suggestion.text,
        scope: suggestion.scope,
        project: suggestion.projectLabel,
        wouldDismiss: suggestion.state === "open",
        effect: suggestion.state === "open"
          ? "The suggestion is marked dismissed; no Memory is written and dreaming does not suggest it again."
          : `The suggestion is already ${suggestion.state}; nothing changes.`
      };
    }
  },
  {
    method: "POST",
    pattern: "/api/merges/:id/accept",
    name: "merges.accept",
    handler: async (request, context) => {
      const body = mergeAcceptBodySchema.parse(request.body);
      const edits = {
        ...(body.title === undefined ? {} : { title: body.title }),
        ...(body.statement === undefined ? {} : { statement: body.statement }),
        ...(body.detail === undefined ? {} : { detail: body.detail })
      };
      const result = await notFoundAs404(async () => {
        try {
          return await acceptMergeSuggestion({
            runtimeRoot: context.runtimeRoot, vaultRoot: context.vaultRoot, id: request.params.id ?? "", now: context.now(), preview: !body.apply, edits
          });
        } catch (error) {
          if (error instanceof SecretContentError) throw new HttpError(422, "secret_content", "内容像是密钥或密码，不能写入记忆。");
          if (error instanceof VaultRevisionConflictError) {
            throw new HttpError(409, "vault_conflict", "有一条记忆文件在合并时被改过（可能刚在 Obsidian 里编辑）。刷新页面后再试。");
          }
          throw error;
        }
      });
      return { ...result, mergedLabel: result.merged?.memoryRef ?? null };
    }
  },
  {
    method: "POST",
    pattern: "/api/merges/:id/dismiss",
    name: "merges.dismiss",
    handler: async (request, context) => {
      const body = applyBodySchema.parse(request.body);
      const id = request.params.id ?? "";
      if (body.apply) return { dryRun: false, ...await notFoundAs404(() => dismissMergeSuggestion({ runtimeRoot: context.runtimeRoot, id, now: context.now() })) };
      const suggestion = await notFoundAs404(() => readMergeSuggestion(context.runtimeRoot, id));
      return {
        dryRun: true,
        id: suggestion.id,
        members: suggestion.members.map((member) => `M:${String(member.memoryRef)}`),
        effect: "The suggestion is closed and these Memories are never suggested for merging together again. Nothing is written to them."
      };
    }
  },
  {
    method: "POST",
    pattern: "/api/merges/:id/undo",
    name: "merges.undo",
    handler: async (request, context) => {
      const body = applyBodySchema.parse(request.body);
      return await notFoundAs404(async () => {
        try {
          return await undoMergeSuggestion({
            runtimeRoot: context.runtimeRoot, vaultRoot: context.vaultRoot, id: request.params.id ?? "", now: context.now(), preview: !body.apply
          });
        } catch (error) {
          if (error instanceof VaultRevisionConflictError) {
            throw new HttpError(409, "vault_conflict", "有一条记忆文件在撤销时被改过（可能刚在 Obsidian 里编辑）。刷新页面后再试。");
          }
          throw error;
        }
      });
    }
  },
  {
    method: "POST",
    pattern: "/api/instructions/:ref/dismiss",
    name: "instructions.dismiss",
    handler: async (request, context) => {
      const body = applyBodySchema.parse(request.body);
      const memoryRef = memoryReference(request.params.ref ?? "");
      if (body.apply) {
        const result = await notFoundAs404(() => dismissInstructionSuggestion({ runtimeRoot: context.runtimeRoot, memoryRef, now: context.now() }));
        return { dryRun: false, label: `M:${String(memoryRef)}`, ...result };
      }
      const memoryId = await context.read((database) => {
        const row = database.prepare("SELECT memory_id FROM memory_catalog WHERE memory_ref = ?").get(memoryRef);
        return row === undefined ? undefined : String(row.memory_id);
      });
      if (memoryId === undefined) throw new HttpError(404, "memory_not_found", `No Memory M:${String(memoryRef)}.`);
      const state = await readInstructionSuggestions(context.runtimeRoot);
      const suggestion = state.suggestions.find((entry) => entry.memoryId === memoryId);
      const alreadyDismissed = state.dismissed[memoryId] !== undefined;
      return {
        dryRun: true,
        label: `M:${String(memoryRef)}`,
        memoryId,
        statement: suggestion?.statement ?? null,
        files: suggestion?.files.map((file) => file.path) ?? [],
        alreadyDismissed,
        wouldDismiss: !alreadyDismissed,
        effect: alreadyDismissed
          ? "This Memory is already dismissed; nothing changes."
          : "The suggestion is removed and this Memory is never suggested for the instruction files again. No file is edited."
      };
    }
  }
];
