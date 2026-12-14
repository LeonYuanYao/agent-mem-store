/**
 * Deterministic prompt-echo suppression for automatic user-prompt injection (ADR-0206).
 *
 * Scheduled-task and detailed instruction prompts often repeat rules that dreaming
 * previously extracted from earlier runs of the same task. Injecting a Memory whose
 * compact and full text are already stated in the current prompt wastes context and
 * Jev candidate slots without adding actionable information.
 */

export const PROMPT_ECHO_MINIMUM_PROMPT_CHARS = 100;
export const PROMPT_ECHO_MINIMUM_MEMORY_UNITS = 12;
export const PROMPT_ECHO_CONTAINMENT_THRESHOLD = 0.45;

const englishStopTokens = new Set([
  "the", "and", "for", "with", "that", "this", "from", "not",
  "are", "but", "you", "all", "can", "use", "only"
]);

const latinTokenPattern = /[a-z0-9][a-z0-9_./:-]+/gu;
const hanRunPattern = /[\p{Script=Han}]+/gu;

/**
 * Extracts normalized lexical units (Latin/code/numeric tokens >= 2 chars and CJK
 * character bigrams) used to measure whether a Memory is already stated in a prompt.
 */
export function extractOverlapUnits(text: string): ReadonlySet<string> {
  const lowered = text.toLocaleLowerCase("en-US");
  const units = new Set<string>();
  for (const match of lowered.matchAll(latinTokenPattern)) {
    const token = match[0];
    if (!englishStopTokens.has(token)) units.add(token);
  }
  for (const match of lowered.matchAll(hanRunPattern)) {
    const run = match[0];
    for (let index = 0; index + 1 < run.length; index += 1) {
      units.add(run.slice(index, index + 2));
    }
  }
  return units;
}

/** Fraction of `memoryUnits` present in `promptUnits`, in [0, 1]. */
export function containmentRatio(
  memoryUnits: ReadonlySet<string>,
  promptUnits: ReadonlySet<string>
): number {
  if (memoryUnits.size === 0) return 0;
  let matched = 0;
  for (const unit of memoryUnits) {
    if (promptUnits.has(unit)) matched += 1;
  }
  return matched / memoryUnits.size;
}

/**
 * Returns true when both the Memory's compact text and its full standard text are
 * largely contained in the current prompt (ADR-0206). Requiring both avoids dropping
 * a Memory whose compact summary echoes the prompt while its fuller body carries
 * extra commands, paths, or caveats.
 */
export function isMemoryAlreadyInPrompt(
  promptUnits: ReadonlySet<string>,
  compactText: string,
  standardText?: string
): boolean {
  const compactUnits = extractOverlapUnits(compactText);
  if (compactUnits.size < PROMPT_ECHO_MINIMUM_MEMORY_UNITS) return false;
  const compactContainment = containmentRatio(compactUnits, promptUnits);
  if (compactContainment < PROMPT_ECHO_CONTAINMENT_THRESHOLD) return false;
  if (standardText !== undefined && standardText.trim() !== "" && standardText.trim() !== compactText.trim()) {
    const standardUnits = extractOverlapUnits(standardText);
    if (standardUnits.size > 0 && containmentRatio(standardUnits, promptUnits) < PROMPT_ECHO_CONTAINMENT_THRESHOLD) {
      return false;
    }
  }
  return true;
}
