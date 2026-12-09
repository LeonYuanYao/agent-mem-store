import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

import { MemStoreCommandError } from "../contracts/envelope.js";
import { openRuntimeDatabaseReadOnly } from "../runtime/database.js";
import { readCanonicalMemory } from "../vault/index.js";
import { hostImports } from "./imports.js";
import type { DreamModel, InstructionJudgment, ModelUsage } from "./model.js";

/**
 * Suggestions to write a Global rule into the user-wide instruction files (ADR-0181).
 * Injection recalls a Memory by its similarity to the prompt, so a rule that holds in
 * every session ("reply in Chinese", "never touch the proxy") is rarely recalled; a
 * user-wide instruction file (`host_instruction_files`, such as an agent's global
 * CLAUDE.md or AGENTS.md) is loaded by every session instead. A judge model decides which Global Memories are such rules and
 * whether each file already states them. MemStore only suggests; it never edits those files.
 *
 * Each rule is judged once per text (ADR-0198): refiling it under another category does not reopen it. An edit to an instruction file is the
 * user's own decision, so it reopens only the rules still suggested for that file (to see
 * whether the edit wrote them), never a rule already found covered or not universal.
 */

const suggestionSchema = z.object({
  memoryId: z.string(), memoryRef: z.number().int(), revisionId: z.string(), statement: z.string(), reason: z.string(),
  files: z.array(z.object({ path: z.string(), mergeInto: z.string(), text: z.string() })),
  firstSuggestedAt: z.string()
});
/** One rule to write: its Memory, and per instruction file the existing entry to merge into ("" for none) and the text. */
export type InstructionSuggestion = z.infer<typeof suggestionSchema>;
/** A rule's verdict for one instruction file, and the hash of the file text it was judged against. */
const fileVerdictSchema = z.object({ hash: z.string(), covered: z.boolean(), mergeInto: z.string(), text: z.string() });
const judgmentSchema = z.object({
  /** Hash of the rule text the judge read. */
  textHash: z.string(),
  appliesEverywhere: z.boolean(),
  reason: z.string(),
  /** Instruction file path to its verdict; empty when the rule does not hold in every session. */
  files: z.record(z.string(), fileVerdictSchema)
});
type Judgment = z.infer<typeof judgmentSchema>;
const stateSchema = z.object({
  version: z.literal(1),
  judgedAt: z.string().optional(),
  failedInputKey: z.string().optional(),
  failedAt: z.string().optional(),
  failure: z.string().optional(),
  suggestions: z.array(suggestionSchema),
  /** Memory id to when the user dismissed its suggestion; never suggested again. */
  dismissed: z.record(z.string(), z.string()),
  /** Memory id to when it was first suggested, so a re-judgment does not announce it again. */
  firstSeen: z.record(z.string(), z.string()),
  /** Memory id to the latest judgment of its current text; state written before ADR-0198 has none. */
  judgments: z.record(z.string(), judgmentSchema).default({})
});
export type InstructionSuggestionState = z.infer<typeof stateSchema>;

const emptyState = (): InstructionSuggestionState => ({ version: 1, suggestions: [], dismissed: {}, firstSeen: {}, judgments: {} });
const ruleCharacters = 800;
const fileCharacters = 40_000;
/** A failed judgment of the same inputs is retried the next night, not on every step. */
const failureRetryMilliseconds = 20 * 3_600_000;

export function instructionSuggestionsPath(runtimeRoot: string): string {
  return join(runtimeRoot, "state", "instruction-suggestions.json");
}

export async function readInstructionSuggestions(runtimeRoot: string): Promise<InstructionSuggestionState> {
  const text = await readFile(instructionSuggestionsPath(runtimeRoot), "utf8").catch(() => undefined);
  if (text === undefined) return emptyState();
  try {
    const parsed = stateSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : emptyState();
  } catch {
    return emptyState();
  }
}

async function writeInstructionSuggestions(runtimeRoot: string, state: InstructionSuggestionState): Promise<void> {
  const path = instructionSuggestionsPath(runtimeRoot);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(`${path}.tmp`, `${JSON.stringify(state, null, 1)}\n`, { mode: 0o600 });
  await rename(`${path}.tmp`, path);
}

const expandHome = (path: string): string => path.replace(/^~(?=\/|$)/u, homedir());
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

interface GlobalRule { readonly memoryId: string; readonly memoryRef: number; readonly revisionId: string; readonly text: string; readonly textHash: string }

/** Active Global Memories that are not private, with their compact statement. */
async function globalRules(runtimeRoot: string, vaultRoot: string): Promise<GlobalRule[]> {
  const database = await openRuntimeDatabaseReadOnly(runtimeRoot);
  let ids: string[];
  try {
    ids = database.prepare(
      "SELECT memory_id FROM memory_catalog WHERE lifecycle = 'active' AND scope_kind = 'global' AND sensitivity = 'normal' ORDER BY memory_ref"
    ).all().map((row) => String(row.memory_id));
  } finally {
    database.close();
  }
  const rules: GlobalRule[] = [];
  for (const memoryId of ids) {
    const loaded = await readCanonicalMemory({ runtimeRoot, vaultRoot, memoryId }).catch(() => undefined);
    if (loaded?.memory.memoryRef === undefined) continue;
    const text = (loaded.memory.representations.compact.text.trim() || loaded.memory.body.trim()).slice(0, ruleCharacters);
    if (text !== "") rules.push({ memoryId, memoryRef: loaded.memory.memoryRef, revisionId: loaded.memory.revisionId, text, textHash: sha256(text) });
  }
  return rules;
}

export interface InstructionRefresh {
  readonly state: InstructionSuggestionState;
  /** "judged" after a model call, "current" when no rule needed judging. */
  readonly outcome: "judged" | "current" | "failed" | "waiting_after_failure" | "no_files";
  readonly usage?: ModelUsage;
}

/**
 * Judges the Global rules that need it (or, with `force`, every rule again) and derives the
 * suggestions. A rule needs judging when it is new or its text changed, when a configured file was never
 * judged for it, or when a file it is still suggested for has changed (ADR-0198). A failure is
 * recorded, not thrown: it must never hold up a dream run.
 */
export async function refreshInstructionSuggestions(request: {
  readonly runtimeRoot: string;
  readonly vaultRoot: string;
  readonly files: readonly string[];
  readonly model: Pick<DreamModel, "judgeInstructions">;
  readonly now: string;
  readonly force?: boolean;
}): Promise<InstructionRefresh> {
  const state = await readInstructionSuggestions(request.runtimeRoot);
  const judge = request.model.judgeInstructions?.bind(request.model);
  if (request.files.length === 0 || judge === undefined) return { state, outcome: "no_files" };
  // A file's text includes what it imports with `@path`, which its agent loads with it (ADR-0185).
  const files = await Promise.all(request.files.map(async (path, index) => {
    const imported = await hostImports([expandHome(path)]);
    const parts = [await readFile(expandHome(path), "utf8").catch(() => ""),
      ...await Promise.all(imported.map(async (file) => `\n\n（以下内容由 @ 引用加载：${file}）\n${await readFile(file, "utf8").catch(() => "")}`))];
    const text = parts.join("").slice(0, fileCharacters);
    return { id: `F${String(index + 1)}`, path, text, hash: sha256(text) };
  }));
  const rules = (await globalRules(request.runtimeRoot, request.vaultRoot)).filter((rule) => state.dismissed[rule.memoryId] === undefined);

  // Per rule, the files to judge it for: every file, or only those it lacks or is still suggested for and that changed.
  const pending = new Map<string, readonly string[] | "all">();
  for (const rule of rules) {
    const prior = request.force === true ? undefined : state.judgments[rule.memoryId];
    if (prior?.textHash !== rule.textHash) {
      pending.set(rule.memoryId, "all");
      continue;
    }
    if (!prior.appliesEverywhere) continue;
    const stale = files.filter((file) => {
      const verdict = prior.files[file.path];
      return verdict === undefined || (!verdict.covered && verdict.hash !== file.hash);
    }).map((file) => file.path);
    if (stale.length > 0) pending.set(rule.memoryId, stale);
  }
  const judging = rules.filter((rule) => pending.has(rule.memoryId));
  const judgments: Record<string, Judgment> = {};
  for (const rule of rules) {
    const prior = state.judgments[rule.memoryId];
    if (prior?.textHash === rule.textHash) judgments[rule.memoryId] = prior;
  }

  let usage: ModelUsage | undefined;
  let judgedAt = state.judgedAt;
  if (judging.length > 0) {
    const inputKey = sha256(JSON.stringify([
      judging.map((rule) => `${rule.memoryId}:${rule.textHash}`),
      files.map((file) => `${file.path}:${file.hash}`)
    ]));
    if (request.force !== true && state.failedInputKey === inputKey && state.failedAt !== undefined &&
        Date.parse(request.now) - Date.parse(state.failedAt) < failureRetryMilliseconds) {
      return { state, outcome: "waiting_after_failure" };
    }
    let judged: { readonly results: readonly InstructionJudgment[]; readonly usage: ModelUsage };
    try {
      judged = await judge({
        rules: judging.map((rule, index) => ({ id: `G${String(index + 1)}`, text: rule.text })),
        files: files.map(({ id, path, text }) => ({ id, path, text }))
      });
    } catch (error) {
      const failed: InstructionSuggestionState = { ...state, failedInputKey: inputKey, failedAt: request.now,
        failure: error instanceof Error ? error.message.slice(0, 200) : "unknown" };
      await writeInstructionSuggestions(request.runtimeRoot, failed);
      return { state: failed, outcome: "failed" };
    }
    usage = judged.usage;
    judgedAt = request.now;
    const byAlias = new Map(judging.map((rule, index) => [`G${String(index + 1)}`, rule]));
    for (const result of judged.results) {
      const rule = byAlias.get(result.id);
      const scope = rule === undefined ? undefined : pending.get(rule.memoryId);
      if (rule === undefined || scope === undefined) continue;
      const verdicts: Record<string, z.infer<typeof fileVerdictSchema>> = {};
      for (const file of files) {
        if (scope !== "all" && !scope.includes(file.path)) continue;
        const entry = result.files.find((candidate) => candidate.file === file.id);
        const text = entry?.proposal.trim() ?? "";
        const covered = !result.applies_everywhere || entry === undefined || entry.covered || text === "";
        verdicts[file.path] = { hash: file.hash, covered, mergeInto: covered ? "" : entry.merge_into.trim(), text: covered ? "" : text };
      }
      const prior = judgments[rule.memoryId];
      // A rule reopened for some files keeps its other verdicts; one found not universal is covered everywhere.
      judgments[rule.memoryId] = scope === "all" || prior === undefined
        ? { textHash: rule.textHash, appliesEverywhere: result.applies_everywhere, reason: result.reason,
            files: result.applies_everywhere ? verdicts : {} }
        : { ...prior, files: { ...prior.files, ...verdicts } };
    }
  }

  const firstSeen = { ...state.firstSeen };
  const suggestions: InstructionSuggestion[] = [];
  for (const rule of rules) {
    const judgment = judgments[rule.memoryId];
    if (judgment?.appliesEverywhere !== true) continue;
    const missing = files.flatMap((file) => {
      const verdict = judgment.files[file.path];
      return verdict === undefined || verdict.covered ? [] : [{ path: file.path, mergeInto: verdict.mergeInto, text: verdict.text }];
    });
    if (missing.length === 0) continue;
    const first = firstSeen[rule.memoryId] ?? request.now;
    firstSeen[rule.memoryId] = first;
    suggestions.push({ memoryId: rule.memoryId, memoryRef: rule.memoryRef, revisionId: rule.revisionId, statement: rule.text,
      reason: judgment.reason, files: missing, firstSuggestedAt: first });
  }
  const next: InstructionSuggestionState = { version: 1, ...(judgedAt === undefined ? {} : { judgedAt }), suggestions,
    dismissed: state.dismissed, firstSeen, judgments };
  if (usage === undefined && JSON.stringify(next) === JSON.stringify(state)) return { state, outcome: "current" };
  await writeInstructionSuggestions(request.runtimeRoot, next);
  return { state: next, outcome: usage === undefined ? "current" : "judged", ...(usage === undefined ? {} : { usage }) };
}

/** `memstore instructions dismiss M:<id>`: the Memory is never suggested again. */
export async function dismissInstructionSuggestion(request: {
  readonly runtimeRoot: string;
  readonly memoryRef: number;
  readonly now: string;
}): Promise<{ readonly memoryId: string; readonly dismissed: boolean }> {
  const state = await readInstructionSuggestions(request.runtimeRoot);
  const database = await openRuntimeDatabaseReadOnly(request.runtimeRoot);
  let memoryId: string | undefined;
  try {
    const row = database.prepare("SELECT memory_id FROM memory_catalog WHERE memory_ref = ?").get(request.memoryRef);
    memoryId = row === undefined ? undefined : String(row.memory_id);
  } finally {
    database.close();
  }
  if (memoryId === undefined) throw new MemStoreCommandError("memory_not_found", `No Memory M:${String(request.memoryRef)}.`);
  const dismissed = state.dismissed[memoryId] === undefined;
  await writeInstructionSuggestions(request.runtimeRoot, {
    ...state,
    dismissed: { ...state.dismissed, [memoryId]: state.dismissed[memoryId] ?? request.now },
    suggestions: state.suggestions.filter((suggestion) => suggestion.memoryId !== memoryId)
  });
  return { memoryId, dismissed };
}

const statementCharacters = 80;

/** Chat lines for suggestions, oldest first: the rule, then where each file would take it. */
export function instructionSuggestionLines(suggestions: readonly InstructionSuggestion[]): string[] {
  const lines: string[] = [];
  for (const suggestion of [...suggestions].sort((left, right) => left.firstSuggestedAt.localeCompare(right.firstSuggestedAt) || left.memoryRef - right.memoryRef)) {
    const statement = suggestion.statement.replace(/\s+/gu, " ");
    lines.push(`- M:${String(suggestion.memoryRef)} ${statement.length <= statementCharacters ? statement : `${statement.slice(0, statementCharacters)}…`}`);
    for (const file of suggestion.files) {
      lines.push(`  - 写进 \`${file.path}\`${file.mergeInto === "" ? "" : `（并入「${file.mergeInto}」）`}：${file.text}`);
    }
  }
  return lines;
}
