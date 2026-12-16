import type { SourceBranch } from "./branches.js";

/** `suggest` only on items tiered while the user decided on their own rules (ADR-0191, superseded by ADR-0193). */
export type DreamTier = "inject" | "suggest" | "branch" | "pool" | "review" | "drop";

export interface TierInput {
  /** All evidence lies under paths of systems the user retired (ADR-0165). */
  readonly retiredOnly?: boolean;
  readonly verdict: string;
  readonly durability: "long_term" | "episodic";
  readonly branch: string;
  readonly explicitUser: boolean;
  readonly sessionCount: number;
  readonly sourceBranches: readonly SourceBranch[];
  /**
   * Repositories the item is about (from evidence, source paths and pre-search).
   * A workspace checked out on a feature branch says nothing about knowledge of a
   * nested repository on its baseline, so only these repositories' branches count.
   * When unknown, every source branch counts.
   */
  readonly relevantRepos?: readonly string[];
  /** Global knowledge (general tools) is not tied to any repository's branch. */
  readonly scope?: "project" | "global";
  /**
   * The verifier's reading of the user's own words behind a user-stated item. A
   * pasted task description or words the user never said do not count as the
   * user's rule; absent for items verified before this check existed.
   */
  readonly userSupport?: string;
  /** Where guidance the agent already reads states the item, judged apart from its truth ("" or absent when nowhere). */
  readonly documentedAt?: string;
  /**
   * The user asked to remember this material (`remember extract`): what survives verification is kept,
   * whatever the verifier's durability guess (ADR-0182).
   */
  readonly userRequested?: boolean;
  /** The Project is a catch-all root (see `isCatchAllRoot`): it keeps global knowledge only. */
  readonly catchAllProject?: boolean;
  /**
   * The appraisal, reading the item with the rest of its Session, judged it of lasting value
   * (ADR-0177). The verifier's durability guess on the lone claim does not override that (ADR-0179),
   * except for the user's own words, where both must find it lasting (ADR-0193).
   */
  readonly appraisedLasting?: boolean;
  /**
   * Plain-directory working-tree evidence with no independent backing (no Git commit,
   * host skill, R1 code, or document predating the Session's first event; ADR-0209).
   */
  readonly workingTreeSelfEvidence?: boolean;
}

/**
 * The home directory (or an ancestor) registered as a non-Git Project root becomes
 * the Project of every non-Git directory below it: app workspaces, downloads,
 * scratch folders. It is not one project, so nothing is kept as its knowledge.
 */
export function isCatchAllRoot(root: string, home: string): boolean {
  return root === home || root === "/" || home.startsWith(`${root}/`);
}

/**
 * Whether all of an item's evidence lies under paths of systems the user retired (ADR-0165):
 * code that still exists verifies as true, but no longer describes what is in use.
 */
export function retiredEvidence(evidence: readonly string[], prefixes: readonly string[]): boolean {
  if (evidence.length === 0 || prefixes.length === 0) return false;
  const under = (line: string): boolean => prefixes.some((prefix) => {
    const at = line.indexOf(prefix);
    return at >= 0 && (at === 0 || /[\s/\]]/u.test(line[at - 1] ?? ""));
  });
  return evidence.every(under);
}

/**
 * Local admission. Only repository-confirmed, user-stated or recurring knowledge
 * is injected automatically; knowledge from unmerged branches stays with its
 * branch unless the baseline confirms it; everything else remains searchable.
 * The user's own rules are admitted like the rest once the appraisal kept them,
 * without asking the user (ADR-0193).
 */
export function tierOf(input: TierInput): { readonly tier: DreamTier; readonly reason: string } {
  if (input.retiredOnly === true) return { tier: "drop", reason: "retired_subject" };
  const selfEvidenced = input.workingTreeSelfEvidence === true && input.verdict === "confirmed";
  const verdict = selfEvidenced ? "inconclusive" : input.verdict;
  // The user's own instruction for one task may still be a preference: keep it searchable instead of dropping it.
  const userTaskInstruction = input.explicitUser && input.userSupport === "user_task_instruction";
  // The verifier's durability guess on a lone claim yields to a judgment of lasting value: the appraisal's (ADR-0179),
  // or the user's own request to keep the material (ADR-0182), whose extraction already leaves out one-off state.
  // Written without the user's say, the user's own words need both the verifier and the appraisal (ADR-0193).
  const keptForGood = (input.appraisedLasting === true && !input.explicitUser) || input.userRequested === true;
  if (input.durability === "episodic" && !userTaskInstruction && !keptForGood) return { tier: "drop", reason: "episodic" };
  if (input.catchAllProject === true && input.scope !== "global") return { tier: "drop", reason: "catch_all_project" };
  if (verdict === "contradicted" || verdict === "stale") return { tier: "review", reason: verdict };
  if (verdict === "documented" || (input.documentedAt ?? "") !== "") return { tier: "drop", reason: "already_in_autoloaded_docs" };
  // Repeated across Sessions, it reads as a lasting preference after all; and the user may ask to keep it.
  if (userTaskInstruction && input.userRequested !== true) {
    return input.sessionCount >= 2 ? { tier: "inject", reason: "recurring" } : { tier: "pool", reason: "user_task_instruction" };
  }
  const relevant = input.scope === "global" ? []
    : input.relevantRepos !== undefined && input.relevantRepos.length > 0
      ? input.sourceBranches.filter((source) => input.relevantRepos?.includes(source.repo) === true)
      : input.sourceBranches;
  const unmerged = relevant.filter((source) => !source.mergedIntoBaseline);
  if (verdict === "branch_scoped") return { tier: "branch", reason: input.branch || unmerged[0]?.branch || "unknown_branch" };
  if (unmerged.length > 0 && verdict !== "confirmed") return { tier: "branch", reason: unmerged[0]?.branch ?? "unknown_branch" };
  if (verdict === "confirmed") return { tier: "inject", reason: "confirmed" };
  if (input.userRequested === true) return { tier: "inject", reason: "user_requested" };
  // Only the user's own lasting rule is admitted; an instruction for one task, a pasted task text or words the user never said are not.
  const userStated = input.explicitUser &&
    !["user_task_instruction", "pasted_task_instruction", "not_user_stated"].includes(input.userSupport ?? "");
  if (userStated) return { tier: "inject", reason: "explicit_user" };
  if (input.sessionCount >= 2) return { tier: "inject", reason: "recurring" };
  return { tier: "pool", reason: selfEvidenced ? "working_tree_self_evidence" : `single_session_${verdict}` };
}

/**
 * Prevents self-confirmation loops in plain directories (ADR-0209): a Session
 * writing its own HANDOFF/plan notes must not confirm its own single-session
 * claims. Triggers iff at least one `@working-tree` evidence line is present
 * and NO line provides independent backing (Git commit, host skill, R1 code,
 * or a working-tree file strictly older than `firstSeenDate` in UTC YYYY-MM-DD).
 * Rank and date are resolved deterministically on disk when `resolveOnDisk` is
 * supplied rather than trusting verifier-copied tags.
 */
export async function evaluateWorkingTreeSelfEvidence(
  evidence: readonly string[],
  firstSeenDate: string,
  resolveOnDisk?: (path: string) => Promise<{ readonly rank: string; readonly date: string } | undefined>
): Promise<boolean> {
  let hasWorkingTree = false;
  let hasIndependent = false;
  const validFirstSeen = /^\d{4}-\d{2}-\d{2}$/u.test(firstSeenDate);
  for (const raw of evidence) {
    const line = raw.trim();
    if (/^[^\s@[\]]+@[0-9a-f]{6,}\b/u.test(line) || /^host-skill\b/u.test(line)) {
      hasIndependent = true;
      continue;
    }
    if (!/^[^\s@[\]]+@working-tree\b/u.test(line)) continue;
    hasWorkingTree = true;
    const pathMatch = /^[^\s@[\]]+@working-tree\s+\[[^\]]*\]\s+([^:\s]+)/u.exec(line) ??
      /^[^\s@[\]]+@working-tree\s+([^:\s[\]]+)/u.exec(line);
    const parsedPath = pathMatch?.[1];
    let resolved = parsedPath !== undefined && resolveOnDisk !== undefined
      ? await resolveOnDisk(parsedPath)
      : undefined;
    if (resolved === undefined) {
      const bracket = /^[^\s@[\]]+@working-tree\s+\[([^\s\]]+)\s+([^\s\]]+)\]/u.exec(line);
      if (bracket?.[1] !== undefined && bracket[2] !== undefined) {
        resolved = { rank: bracket[1], date: bracket[2] };
      }
    }
    if (resolved === undefined) continue;
    if (resolved.rank.startsWith("R1-")) {
      hasIndependent = true;
    } else if (validFirstSeen && /^\d{4}-\d{2}-\d{2}$/u.test(resolved.date) && resolved.date < firstSeenDate) {
      hasIndependent = true;
    }
  }
  return hasWorkingTree && !hasIndependent;
}

/** Repository paths named by verifier evidence ("repo@sha …" or "repo@working-tree …"), routed source paths and pre-search hits. */
export function relevantRepositories(request: {
  readonly evidence: readonly string[];
  readonly sourcePathRepos: readonly string[];
  readonly presearch: readonly { readonly baseline: readonly string[]; readonly ownerBranches: readonly string[] }[];
}): string[] {
  // Most specific signal first: the verifier's evidence, then files the Session read, then identifier hits.
  const fromEvidence = request.evidence.flatMap((line) => {
    const match = /^([^\s@[\]]+)@(?:[0-9a-f]{6,}|working-tree)\b/u.exec(line.trim());
    return match?.[1] === undefined ? [] : [match[1]];
  });
  if (fromEvidence.length > 0) return [...new Set(fromEvidence)];
  if (request.sourcePathRepos.length > 0) return [...new Set(request.sourcePathRepos)];
  const fromPresearch = request.presearch.flatMap((fact) => [
    ...fact.baseline.map((hit) => hit.slice(0, hit.lastIndexOf(":"))),
    ...fact.ownerBranches.map((hit) => hit.slice(0, hit.indexOf("@")))
  ]);
  return [...new Set(fromPresearch)].filter((repo) => repo.length > 0);
}
