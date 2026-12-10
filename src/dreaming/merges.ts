import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";

import { MemStoreCommandError } from "../contracts/envelope.js";
import { dreamingPolicyVersion } from "../memories/origins.js";
import { maximumSemanticMemories, semanticRelations } from "../quality/relations.js";
import { readActiveIndex, readVectors } from "../retrieval/index-vectors.js";
import { openRuntimeDatabaseReadOnly } from "../runtime/database.js";
import { readCanonicalMemory, type CanonicalMemory } from "../vault/index.js";
import { missingMergeValues } from "./merge-check.js";
import type { DreamModel, MergeCheckInput, MergeDraft, MergeGroupInput, ModelUsage } from "./model.js";

/**
 * Merge suggestions (ADR-0200). Dreaming writes one statement per fact, so one topic often ends
 * up as several Memories (a dashboard's display rules, a tool's quirks) that compete for the same
 * injection slots while each says only part of it. Once a week a model looks at the themes of the
 * 3D palace that could be merged: every member agent-derived, not private and in one hall. For
 * each it decides whether the members are one topic and drafts the merged Memory. A declined
 * draft for the same members is never suggested again.
 *
 * Automatic merging (ADR-0201): each draft is checked by an independent model and a value match
 * (`checkMergeSuggestions`); a failed one is revised once and checked again. Drafts that pass are
 * merged without asking (operations/memory-merge.ts); the rest wait for the user.
 */

const scopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("global") }),
  z.object({ kind: z.literal("project"), projectId: z.string() })
]);
const memberSchema = z.object({ memoryId: z.string(), memoryRef: z.number().int(), revisionId: z.string() });
export type MergeMember = z.infer<typeof memberSchema>;
/** What the automatic check found in a draft (ADR-0201). */
const checkSchema = z.object({
  at: z.string(),
  /** 1 for the draft as made, 2 after its one revision. */
  round: z.number().int(),
  pass: z.boolean(),
  sameTopic: z.boolean(),
  verdict: z.enum(["accept", "minor_edits", "reject"]),
  /** Facts of the members the draft lacks, in the reviewer's words. */
  lost: z.array(z.string()),
  /** What the draft says that the members do not, including a widened scope. */
  added: z.array(z.string()),
  statementOk: z.boolean(),
  reason: z.string(),
  /** Values of the members (ports, flags, identifiers) missing verbatim from the draft. */
  missing: z.array(z.string())
});
export type MergeCheckRecord = z.infer<typeof checkSchema>;
const suggestionSchema = z.object({
  id: z.string(),
  scope: scopeSchema,
  /** The Memories to merge, as they were when drafted. */
  members: z.array(memberSchema).min(2),
  /** Members of the theme the draft leaves as they are. */
  others: z.array(memberSchema),
  title: z.string(),
  statement: z.string(),
  detail: z.string(),
  reason: z.string(),
  suggestedAt: z.string(),
  /** The latest automatic check of the draft as it stands. */
  check: checkSchema.optional()
});
export type MergeSuggestion = z.infer<typeof suggestionSchema>;
const judgmentSchema = z.object({
  at: z.string(),
  merge: z.boolean(),
  reason: z.string(),
  /** Memory ids the draft merges; empty when it does not. */
  members: z.array(z.string()),
  title: z.string(),
  statement: z.string(),
  detail: z.string(),
  /** The automatic check of the draft in its current text. */
  check: checkSchema.optional(),
  /** The draft was revised after a failed check; it is not revised again. */
  revised: z.boolean().optional()
});
const acceptedSchema = z.object({
  at: z.string(),
  memoryId: z.string(),
  /** Merged by the automatic check rather than by the user. */
  auto: z.boolean().optional(),
  title: z.string().optional(),
  /** The archived members, for undoing the merge. */
  members: z.array(memberSchema).optional(),
  /** When the merge was undone: members restored, merged Memory archived. */
  undoneAt: z.string().optional()
});
export type MergeAccepted = z.infer<typeof acceptedSchema>;
const stateSchema = z.object({
  version: z.literal(1),
  /** When the last weekly pass judged every theme; the next starts a week later. */
  cycleCompletedAt: z.string().optional(),
  failedInputKey: z.string().optional(),
  failedAt: z.string().optional(),
  failure: z.string().optional(),
  /** The automatic check's own failure record, so drafting and checking never reset each other's wait. */
  checkFailedInputKey: z.string().optional(),
  checkFailedAt: z.string().optional(),
  checkFailure: z.string().optional(),
  suggestions: z.array(suggestionSchema),
  /** Theme key (its members and their revisions) to the model's judgment of it. */
  judgments: z.record(z.string(), judgmentSchema),
  /** Sorted member ids of a declined draft to when the user declined it. */
  dismissed: z.record(z.string(), z.string()),
  /** Suggestion id to the Memory its acceptance wrote. */
  accepted: z.record(z.string(), acceptedSchema),
  /**
   * Suggestion id to the merged Memory of an acceptance that has started and not finished; a retry
   * writes that Memory if it is missing and archives the members not archived yet, never a second one.
   */
  accepting: z.record(z.string(), z.string()).default({})
});
export type MergeSuggestionState = z.infer<typeof stateSchema>;

const emptyState = (): MergeSuggestionState => ({ version: 1, suggestions: [], judgments: {}, dismissed: {}, accepted: {}, accepting: {} });

export const mergeRules = {
  /** A theme with more members is too broad to become one Memory. */
  maximumMembers: 12,
  /** Days between two weekly passes. */
  cycleDays: 7,
  /** Themes per model call. */
  groupsPerCall: 6,
  /** A theme with a longer member is left alone: the model must read every member whole. */
  memberCharacters: 1_200,
  /** Merges the automatic check may make in seven days; the rest wait for the next week or the user. */
  autoPerWeek: 10
} as const;
/** A failed call for the same themes is retried the next night, not on every step. */
const failureRetryMilliseconds = 20 * 3_600_000;

export function mergeSuggestionsPath(runtimeRoot: string): string {
  return join(runtimeRoot, "state", "merge-suggestions.json");
}

export async function readMergeSuggestions(runtimeRoot: string): Promise<MergeSuggestionState> {
  const text = await readFile(mergeSuggestionsPath(runtimeRoot), "utf8").catch(() => undefined);
  if (text === undefined) return emptyState();
  try {
    const parsed = stateSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : emptyState();
  } catch {
    return emptyState();
  }
}

async function writeMergeSuggestions(runtimeRoot: string, state: MergeSuggestionState): Promise<void> {
  const path = mergeSuggestionsPath(runtimeRoot);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  // Each writer its own temporary file, so two writers never rename the same one.
  const temporary = `${path}.${String(process.pid)}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 1)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

/** Reads the state, changes it and writes it back at once, so a long model call never overwrites what the user did meanwhile. */
export async function updateMergeSuggestions(runtimeRoot: string, change: (state: MergeSuggestionState) => MergeSuggestionState): Promise<MergeSuggestionState> {
  const next = change(await readMergeSuggestions(runtimeRoot));
  await writeMergeSuggestions(runtimeRoot, next);
  return next;
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
/** Identifies a set of Memories regardless of their revisions: what the user declined. */
export const memberSetKey = (memoryIds: readonly string[]): string => [...memoryIds].sort().join(",");

export interface MergeGroup {
  /** Hash of the members and their revisions: a new revision makes it a new group to judge. */
  readonly key: string;
  readonly scope: CanonicalMemory["scope"];
  readonly members: readonly (MergeMember & { readonly title: string; readonly text: string; readonly createdAt: string })[];
}

/**
 * Themes that could become one Memory: at least three members (the theme rule), at most
 * `maximumMembers`, all active dreaming Memory (agent-derived, dreaming's policy) that is not
 * private, starts `auto`, is neither pinned nor kept forever, is at most `memberCharacters` long
 * and lies in one scope. Human-authored Memory is never rewritten by an agent, and a member the
 * user set apart in any way keeps it, so such a theme is left alone. Read-only.
 */
export async function mergeCandidates(request: { readonly runtimeRoot: string; readonly vaultRoot: string }): Promise<{
  readonly groups: readonly MergeGroup[];
  readonly unavailable?: "no_active_index" | "too_many_memories";
}> {
  const database = await openRuntimeDatabaseReadOnly(request.runtimeRoot);
  let index: ReturnType<typeof readActiveIndex>;
  let catalog: Map<string, { readonly ref: number; readonly human: boolean; readonly private: boolean; readonly hall: string }>;
  try {
    index = readActiveIndex(database);
    catalog = new Map(database.prepare(
      `SELECT memory_id, memory_ref, authority, sensitivity, scope_kind, project_id FROM memory_catalog
       WHERE lifecycle = 'active' AND memory_ref IS NOT NULL`
    ).all().map((row) => [String(row.memory_id), {
      ref: Number(row.memory_ref),
      human: row.authority === "human_authored",
      private: row.sensitivity === "private",
      hall: row.scope_kind === "global" || typeof row.project_id !== "string" ? "global" : row.project_id
    }]));
  } finally {
    database.close();
  }
  if (index === undefined) return { groups: [], unavailable: "no_active_index" };
  const documents = index.documents.filter((document) => catalog.has(document.memoryId));
  if (documents.length > maximumSemanticMemories) return { groups: [], unavailable: "too_many_memories" };
  // Every active Memory takes part, so the themes are the ones the 3D palace shows.
  const relations = await semanticRelations(await readVectors(index, documents), index.dimensions,
    documents.map((document) => {
      const entry = catalog.get(document.memoryId);
      return { label: document.memoryId, hall: entry?.hall ?? "global", human: entry?.human ?? false };
    }), { themeLimit: Infinity });

  const groups: MergeGroup[] = [];
  for (const theme of relations.themes) {
    if (theme.halls !== 1 || theme.members.length > mergeRules.maximumMembers) continue;
    if (theme.members.some((memoryId) => catalog.get(memoryId)?.human !== false || catalog.get(memoryId)?.private !== false)) continue;
    const members: (MergeGroup["members"][number])[] = [];
    let scope: CanonicalMemory["scope"] | undefined;
    for (const memoryId of theme.members) {
      const loaded = await readCanonicalMemory({ runtimeRoot: request.runtimeRoot, vaultRoot: request.vaultRoot, memoryId }).catch(() => undefined);
      const memory = loaded?.memory;
      if (memory?.memoryRef === undefined || memory.lifecycle !== "active" || memory.authority !== "agent_derived" ||
          memory.sensitivity !== "normal" || memory.policyVersion !== dreamingPolicyVersion || memory.startup !== "auto" ||
          memory.lifecycleDetails.pinned === true || memory.lifecycleDetails.retainForever === true ||
          memory.body.trim().length > mergeRules.memberCharacters) break;
      scope ??= memory.scope;
      members.push({ memoryId, memoryRef: memory.memoryRef, revisionId: memory.revisionId, title: memory.applicability.summary,
        text: memory.body.trim(), createdAt: memory.createdAt });
    }
    if (scope === undefined || members.length !== theme.members.length) continue;
    groups.push({ key: sha256([...members].map((member) => `${member.memoryId}:${member.revisionId}`).sort().join("\n")), scope, members });
  }
  return { groups };
}

/** The model's view of a group: aliases instead of ids. */
export function mergeGroupInput(group: MergeGroup, alias: string): MergeGroupInput {
  return {
    id: alias,
    scope: group.scope.kind === "global" ? "全局" : "项目",
    members: group.members.map((member, position) => ({
      id: `A${String(position + 1)}`, written: member.createdAt.slice(0, 10), title: member.title, text: member.text
    }))
  };
}

/** A judgment from one model result, with member aliases resolved; a draft without content is no merge. */
export function judgmentOf(group: MergeGroup, result: Omit<MergeDraft, "id">, at: string): z.infer<typeof judgmentSchema> {
  const byAlias = new Map(group.members.map((member, position) => [`A${String(position + 1)}`, member.memoryId]));
  const members = [...new Set(result.members.flatMap((alias) => byAlias.get(alias.trim()) ?? []))];
  const merge = result.merge && members.length >= 2 && result.statement.trim() !== "";
  // The reason names members by their aliases; the user knows them by M: reference.
  const references = new Map(group.members.map((member, position) => [`A${String(position + 1)}`, `M:${String(member.memoryRef)}`]));
  const reason = result.reason.trim().replace(/\bA\d+\b/gu, (alias) => references.get(alias) ?? alias);
  return {
    at, merge, reason, members: merge ? members : [],
    title: merge ? result.title.trim() : "", statement: merge ? result.statement.trim() : "", detail: merge ? result.detail.trim() : ""
  };
}

export interface MergeRefresh {
  readonly state: MergeSuggestionState;
  /** "judged" after a model call; "current" when nothing needed judging; "not_due" within a week of the last pass. */
  readonly outcome: "judged" | "current" | "not_due" | "failed" | "waiting_after_failure" | "no_model" | "no_active_index" | "too_many_memories" |
    "unavailable";
  readonly usage?: ModelUsage;
}

/**
 * One step of the weekly pass: judges up to `groupsPerCall` themes not judged in their current
 * form (with `force`, all of them, now, whatever the week) and derives the open suggestions. A
 * failure is recorded, not thrown: it must never hold up a dream run.
 */
export async function refreshMergeSuggestions(request: {
  readonly runtimeRoot: string;
  readonly vaultRoot: string;
  readonly model: Pick<DreamModel, "draftMerges">;
  readonly now: string;
  readonly force?: boolean;
}): Promise<MergeRefresh> {
  const state = await readMergeSuggestions(request.runtimeRoot);
  const draft = request.model.draftMerges?.bind(request.model);
  if (draft === undefined) return { state, outcome: "no_model" };
  const force = request.force === true;
  if (!force && state.cycleCompletedAt !== undefined &&
      Date.parse(request.now) - Date.parse(state.cycleCompletedAt) < mergeRules.cycleDays * 86_400_000) {
    return { state, outcome: "not_due" };
  }
  let candidates: Awaited<ReturnType<typeof mergeCandidates>>;
  try {
    candidates = await mergeCandidates(request);
  } catch {
    // An unreadable index or Vault file waits for the next step; it must not fail the run.
    return { state, outcome: "unavailable" };
  }
  if (candidates.unavailable !== undefined) return { state, outcome: candidates.unavailable };

  const judgments = { ...state.judgments };
  let usage: ModelUsage | undefined;
  for (;;) {
    const batch = candidates.groups.filter((group) => judgments[group.key] === undefined).slice(0, mergeRules.groupsPerCall);
    if (batch.length === 0) break;
    const inputKey = sha256(batch.map((group) => group.key).join("\n"));
    if (!force && state.failedInputKey === inputKey && state.failedAt !== undefined &&
        Date.parse(request.now) - Date.parse(state.failedAt) < failureRetryMilliseconds) {
      return { state, outcome: "waiting_after_failure" };
    }
    let drafted: Awaited<ReturnType<typeof draft>>;
    try {
      drafted = await draft({ groups: batch.map((group, position) => mergeGroupInput(group, `G${String(position + 1)}`)) });
    } catch (error) {
      const failed = await updateMergeSuggestions(request.runtimeRoot, (latest) => ({ ...latest, judgments: { ...latest.judgments, ...judgments },
        failedInputKey: inputKey, failedAt: request.now, failure: error instanceof Error ? error.message.slice(0, 200) : "unknown" }));
      return { state: failed, outcome: "failed" };
    }
    usage = { tokens: (usage?.tokens ?? 0) + drafted.usage.tokens, seconds: (usage?.seconds ?? 0) + drafted.usage.seconds };
    batch.forEach((group, position) => {
      const result = drafted.results.find((entry) => entry.id.trim() === `G${String(position + 1)}`);
      // A group the model skipped counts as no merge until its members change.
      judgments[group.key] = judgmentOf(group, result ?? { merge: false, members: [], title: "", statement: "", detail: "",
        reason: "model gave no answer" }, request.now);
    });
    // In the nightly run each step makes one call and comes back for the rest.
    if (!force) break;
  }

  const current = new Set(candidates.groups.map((group) => group.key));
  const complete = candidates.groups.every((group) => judgments[group.key] !== undefined);
  // The model calls may have taken minutes: what the user declined or accepted meanwhile is read again.
  const next = await updateMergeSuggestions(request.runtimeRoot, (latest) => {
    const suggestions: MergeSuggestion[] = [];
    for (const group of candidates.groups) {
      const judgment = judgments[group.key];
      if (judgment?.merge !== true) continue;
      const id = group.key.slice(0, 12);
      if (latest.accepted[id] !== undefined || latest.accepting[id] !== undefined ||
          latest.dismissed[memberSetKey(judgment.members)] !== undefined) continue;
      const strip = ({ memoryId, memoryRef, revisionId }: MergeMember): MergeMember => ({ memoryId, memoryRef, revisionId });
      const earlier = latest.suggestions.find((suggestion) => suggestion.id === id);
      suggestions.push({
        id, scope: group.scope,
        members: group.members.filter((member) => judgment.members.includes(member.memoryId)).map(strip),
        others: group.members.filter((member) => !judgment.members.includes(member.memoryId)).map(strip),
        title: judgment.title, statement: judgment.statement, detail: judgment.detail, reason: judgment.reason,
        suggestedAt: earlier?.suggestedAt ?? judgment.at,
        ...(judgment.check === undefined ? {} : { check: judgment.check })
      });
    }
    // An acceptance still under way keeps its suggestion, so it can be finished.
    const unfinished = latest.suggestions.filter((suggestion) => latest.accepting[suggestion.id] !== undefined);
    return {
      version: 1,
      ...(complete ? { cycleCompletedAt: request.now } : latest.cycleCompletedAt === undefined ? {} : { cycleCompletedAt: latest.cycleCompletedAt }),
      ...(latest.checkFailedInputKey === undefined ? {} : { checkFailedInputKey: latest.checkFailedInputKey }),
      ...(latest.checkFailedAt === undefined ? {} : { checkFailedAt: latest.checkFailedAt }),
      ...(latest.checkFailure === undefined ? {} : { checkFailure: latest.checkFailure }),
      suggestions: [...unfinished, ...suggestions],
      // Only the themes that still exist in their current form keep a judgment.
      judgments: Object.fromEntries(Object.entries(judgments).filter(([key]) => current.has(key))),
      dismissed: latest.dismissed,
      accepted: latest.accepted,
      accepting: latest.accepting
    };
  });
  return { state: next, outcome: usage === undefined ? "current" : "judged", ...(usage === undefined ? {} : { usage }) };
}

function findSuggestion(state: MergeSuggestionState, id: string): MergeSuggestion {
  const suggestion = state.suggestions.find((entry) => entry.id === id.trim());
  if (suggestion === undefined) throw new MemStoreCommandError("suggestion_not_found", `No open merge suggestion ${id}.`);
  return suggestion;
}

/** The open suggestion `id`; throws `suggestion_not_found`. */
export async function readMergeSuggestion(runtimeRoot: string, id: string): Promise<MergeSuggestion> {
  return findSuggestion(await readMergeSuggestions(runtimeRoot), id);
}

/** `memstore merges dismiss <id>`: these members are never suggested for merging again. */
export async function dismissMergeSuggestion(request: { readonly runtimeRoot: string; readonly id: string; readonly now: string }): Promise<{
  readonly id: string; readonly members: readonly string[];
}> {
  const suggestion = findSuggestion(await readMergeSuggestions(request.runtimeRoot), request.id);
  const key = memberSetKey(suggestion.members.map((member) => member.memoryId));
  await updateMergeSuggestions(request.runtimeRoot, (state) => {
    if (state.accepting[suggestion.id] !== undefined) {
      throw new MemStoreCommandError("merge_in_progress", `Merge ${suggestion.id} has started; accept it again to finish it.`);
    }
    return {
      ...state,
      dismissed: { ...state.dismissed, [key]: state.dismissed[key] ?? request.now },
      suggestions: state.suggestions.filter((entry) => entry.id !== suggestion.id)
    };
  });
  return { id: suggestion.id, members: suggestion.members.map((member) => `M:${String(member.memoryRef)}`) };
}

/** Records that accepting `id` has started and will write `memoryId`, before anything is written. */
export async function recordMergeStarted(request: { readonly runtimeRoot: string; readonly id: string; readonly memoryId: string }): Promise<void> {
  await updateMergeSuggestions(request.runtimeRoot, (state) => {
    // Another acceptance (the nightly run, the CLI, the dashboard) got there first.
    if (state.accepting[request.id] !== undefined || state.accepted[request.id] !== undefined) {
      throw new MemStoreCommandError("merge_in_progress", `Merge ${request.id} has already started; accept it again to finish it.`);
    }
    return { ...state, accepting: { ...state.accepting, [request.id]: request.memoryId } };
  });
}

/**
 * Member sets the user turned down: drafts they declined and merges they undid. A draft sharing two
 * or more members with one is never merged automatically (ADR-0201); it waits for the user.
 */
export function declinedMemberSets(state: MergeSuggestionState): string[][] {
  return [
    ...Object.keys(state.dismissed).map((key) => key.split(",")),
    ...Object.values(state.accepted).flatMap((entry) => entry.undoneAt === undefined || entry.members === undefined ? [] : [entry.members.map((member) => member.memoryId)])
  ];
}

/** Whether `memberIds` shares two or more Memories with a set the user turned down. */
export function overlapsDeclined(state: MergeSuggestionState, memberIds: readonly string[]): boolean {
  const members = new Set(memberIds);
  return declinedMemberSets(state).some((set) => set.filter((memoryId) => members.has(memoryId)).length >= 2);
}

/** Records that `id` was accepted and wrote `memoryId`; the suggestion closes. */
export async function recordMergeAccepted(request: {
  readonly runtimeRoot: string; readonly id: string; readonly memoryId: string; readonly now: string;
  readonly auto?: boolean; readonly title: string; readonly members: readonly MergeMember[];
}): Promise<void> {
  const record: MergeAccepted = { at: request.now, memoryId: request.memoryId, ...(request.auto === true ? { auto: true } : {}),
    title: request.title, members: request.members.map(({ memoryId, memoryRef, revisionId }) => ({ memoryId, memoryRef, revisionId })) };
  await updateMergeSuggestions(request.runtimeRoot, (state) => ({
    ...state,
    accepted: { ...state.accepted, [request.id]: record },
    accepting: Object.fromEntries(Object.entries(state.accepting).filter(([id]) => id !== request.id)),
    suggestions: state.suggestions.filter((entry) => entry.id !== request.id)
  }));
}

/** Records that the merge `id` was undone; its members are never suggested for merging again. */
export async function recordMergeUndone(request: { readonly runtimeRoot: string; readonly id: string; readonly now: string }): Promise<void> {
  await updateMergeSuggestions(request.runtimeRoot, (state) => {
    const accepted = state.accepted[request.id];
    if (accepted === undefined) return state;
    const key = memberSetKey((accepted.members ?? []).map((member) => member.memoryId));
    return {
      ...state,
      accepted: { ...state.accepted, [request.id]: { ...accepted, undoneAt: accepted.undoneAt ?? request.now } },
      dismissed: key === "" ? state.dismissed : { ...state.dismissed, [key]: state.dismissed[key] ?? request.now }
    };
  });
}

// ---------- Automatic check (ADR-0201) ----------

/** A draft passes when the reviewer accepts it as it is, finds nothing lost or added, and no value is missing. */
export function mergeCheckPasses(check: Omit<MergeCheckRecord, "pass" | "at" | "round">): boolean {
  return check.verdict === "accept" && check.sameTopic && check.statementOk && check.lost.length === 0 && check.added.length === 0 &&
    check.missing.length === 0;
}

/** The judgment key of a suggestion: its id is the key's first twelve characters. */
function judgmentKey(state: MergeSuggestionState, id: string): string | undefined {
  return Object.keys(state.judgments).find((key) => key.slice(0, 12) === id);
}

/** The members' text as the draft read it, or undefined when one changed since (the weekly pass drafts it again). */
async function draftedMembers(request: { readonly runtimeRoot: string; readonly vaultRoot: string }, suggestion: MergeSuggestion):
  Promise<MergeCheckInput["members"] | undefined> {
  const members: { ref: string; text: string }[] = [];
  for (const member of suggestion.members) {
    const loaded = await readCanonicalMemory({ runtimeRoot: request.runtimeRoot, vaultRoot: request.vaultRoot, memoryId: member.memoryId }).catch(() => undefined);
    if (loaded?.memory.lifecycle !== "active" || loaded.memory.revisionId !== member.revisionId) return undefined;
    members.push({ ref: `M:${String(member.memoryRef)}`, text: loaded.memory.body.trim() });
  }
  return members;
}

export interface MergeCheckStep {
  readonly state: MergeSuggestionState;
  /** "checked" or "revised" after a model call; "current" when every open draft has its final check. */
  readonly outcome: "checked" | "revised" | "current" | "failed" | "waiting_after_failure" | "no_model";
  readonly usage?: ModelUsage;
}

type Judgment = z.infer<typeof judgmentSchema>;

/** Whether two versions of a draft have the same text. */
function sameText(left: Pick<Judgment, "title" | "statement" | "detail">, right: Pick<Judgment, "title" | "statement" | "detail">): boolean {
  return left.title === right.title && left.statement === right.statement && left.detail === right.detail;
}

/** A copy without its check: the text it was made for changed. */
function withoutCheck<T extends { readonly check?: MergeCheckRecord | undefined }>(value: T): T {
  const copy: { -readonly [Key in keyof T]: T[Key] } = { ...value };
  delete copy.check;
  return copy;
}

/** Writes changed judgments and mirrors their text and check into the open suggestions. */
function withJudgments(state: MergeSuggestionState, changed: ReadonlyMap<string, (judgment: Judgment) => Judgment>): MergeSuggestionState {
  const judgments = { ...state.judgments };
  for (const [key, change] of changed) {
    const judgment = judgments[key];
    if (judgment !== undefined) judgments[key] = change(judgment);
  }
  const suggestions = state.suggestions.map((suggestion) => {
    const key = [...changed.keys()].find((entry) => entry.slice(0, 12) === suggestion.id);
    const judgment = key === undefined ? undefined : judgments[key];
    // An acceptance under way keeps the text it started with.
    if (judgment === undefined || state.accepting[suggestion.id] !== undefined) return suggestion;
    return { ...withoutCheck(suggestion), title: judgment.title, statement: judgment.statement, detail: judgment.detail,
      ...(judgment.check === undefined ? {} : { check: judgment.check }) };
  });
  return { ...state, judgments, suggestions };
}

/**
 * One step of the automatic check: checks up to `groupsPerCall` open drafts not checked in their
 * current text, or, when none is left, revises up to `groupsPerCall` drafts that failed their first
 * check on the same topic. With `force`, every step at once. A failure is recorded, not thrown.
 */
export async function checkMergeSuggestions(request: {
  readonly runtimeRoot: string;
  readonly vaultRoot: string;
  readonly model: Pick<DreamModel, "checkMerges" | "reviseMerges">;
  readonly now: string;
  readonly force?: boolean;
}): Promise<MergeCheckStep> {
  let state = await readMergeSuggestions(request.runtimeRoot);
  const check = request.model.checkMerges?.bind(request.model);
  const revise = request.model.reviseMerges?.bind(request.model);
  if (check === undefined || revise === undefined) return { state, outcome: "no_model" };
  const force = request.force === true;
  let usage: ModelUsage | undefined;
  let outcome: MergeCheckStep["outcome"] = "current";
  for (;;) {
    const work: { key: string; judgment: Judgment; members: MergeCheckInput["members"]; kind: "check" | "revise" }[] = [];
    for (const suggestion of state.suggestions) {
      if (state.accepting[suggestion.id] !== undefined) continue;
      const key = judgmentKey(state, suggestion.id);
      const judgment = key === undefined ? undefined : state.judgments[key];
      if (key === undefined || judgment === undefined) continue;
      const kind = judgment.check === undefined ? "check"
        : !judgment.check.pass && judgment.check.sameTopic && judgment.revised !== true ? "revise" : undefined;
      if (kind === undefined) continue;
      const members = await draftedMembers(request, suggestion);
      if (members !== undefined) work.push({ key, judgment, members, kind });
    }
    // Checks first, so a revision is only made once the first round has been seen through.
    const kind = work.some((entry) => entry.kind === "check") ? "check" : work.length > 0 ? "revise" : undefined;
    if (kind === undefined) break;
    const batch = work.filter((entry) => entry.kind === kind).slice(0, mergeRules.groupsPerCall);
    const inputKey = sha256([`${kind}:`, ...batch.map((entry) => `${entry.key}:${entry.judgment.statement}`)].join("\n"));
    if (!force && state.checkFailedInputKey === inputKey && state.checkFailedAt !== undefined &&
        Date.parse(request.now) - Date.parse(state.checkFailedAt) < failureRetryMilliseconds) {
      return { state, outcome: "waiting_after_failure" };
    }
    const drafts = batch.map((entry, position) => ({ id: `D${String(position + 1)}`, members: entry.members,
      title: entry.judgment.title, statement: entry.judgment.statement, detail: entry.judgment.detail }));
    const changed = new Map<string, (judgment: Judgment) => Judgment>();
    try {
      if (kind === "check") {
        const result = await check({ drafts });
        usage = { tokens: (usage?.tokens ?? 0) + result.usage.tokens, seconds: (usage?.seconds ?? 0) + result.usage.seconds };
        batch.forEach((entry, position) => {
          // A draft the reviewer skipped does not pass; it waits for a revision or the user.
          const review = result.results.find((item) => item.id.trim() === `D${String(position + 1)}`) ??
            { same_topic: true, verdict: "minor_edits" as const, lost: [], added: [], statement_ok: true, reason: "核对模型没有给出结论" };
          const findings = {
            sameTopic: review.same_topic, verdict: review.verdict, lost: review.lost, added: review.added, statementOk: review.statement_ok,
            reason: review.reason.trim(), missing: missingMergeValues(entry.members.map((member) => member.text), entry.judgment)
          };
          const record: MergeCheckRecord = { at: request.now, round: entry.judgment.revised === true ? 2 : 1, pass: mergeCheckPasses(findings), ...findings };
          // Only for the text it read: a revision made meanwhile waits for its own check.
          changed.set(entry.key, (judgment) => sameText(judgment, entry.judgment) && judgment.check === undefined ? { ...judgment, check: record } : judgment);
        });
        outcome = "checked";
      } else {
        const result = await revise({ drafts: batch.map((entry, position) => {
          const found = entry.judgment.check;
          return { ...drafts[position] as MergeCheckInput, issues: { lost: found?.lost ?? [], added: found?.added ?? [],
            statement_ok: found?.statementOk ?? true, reason: found?.reason ?? "", missing_values: found?.missing ?? [] } };
        }) });
        usage = { tokens: (usage?.tokens ?? 0) + result.usage.tokens, seconds: (usage?.seconds ?? 0) + result.usage.seconds };
        batch.forEach((entry, position) => {
          const found = result.results.find((item) => item.id.trim() === `D${String(position + 1)}`);
          changed.set(entry.key, (judgment) => {
            if (!sameText(judgment, entry.judgment) || judgment.revised === true) return judgment;
            // Without a usable revision the failed check is final and the draft waits for the user.
            if (found === undefined || found.statement.trim() === "") {
              return { ...judgment, revised: true, ...(judgment.check === undefined ? {} : { check: { ...judgment.check, round: 2 } }) };
            }
            return { ...withoutCheck(judgment), title: found.title.trim() || judgment.title, statement: found.statement.trim(),
              detail: found.detail.trim(), revised: true };
          });
        });
        outcome = "revised";
      }
    } catch (error) {
      const failed = await updateMergeSuggestions(request.runtimeRoot, (latest) => ({ ...latest, checkFailedInputKey: inputKey,
        checkFailedAt: request.now, checkFailure: error instanceof Error ? error.message.slice(0, 200) : "unknown" }));
      return { state: failed, outcome: "failed", ...(usage === undefined ? {} : { usage }) };
    }
    // The call may have taken minutes: what the user did meanwhile is read again.
    state = await updateMergeSuggestions(request.runtimeRoot, (latest) => withJudgments(latest, changed));
    if (!force) break;
  }
  return { state, outcome, ...(usage === undefined ? {} : { usage }) };
}

const statementCharacters = 80;

/** Chat lines for suggestions, oldest first: the members, then the draft statement. */
export function mergeSuggestionLines(suggestions: readonly MergeSuggestion[]): string[] {
  const lines: string[] = [];
  for (const suggestion of [...suggestions].sort((left, right) => left.suggestedAt.localeCompare(right.suggestedAt) || left.id.localeCompare(right.id))) {
    const statement = suggestion.statement.replace(/\s+/gu, " ");
    lines.push(`- ${suggestion.id} 「${suggestion.title}」合并 ${suggestion.members.map((member) => `M:${String(member.memoryRef)}`).join("、")}`);
    lines.push(`  - ${statement.length <= statementCharacters ? statement : `${statement.slice(0, statementCharacters)}…`}`);
    const check = suggestion.check;
    if (check !== undefined) lines.push(check.pass ? "  - 自动核对通过" : `  - 自动核对没通过：${check.reason || "见草稿"}`);
  }
  return lines;
}
