import { homedir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

import {
  evaluateWorkingTreeSelfEvidence,
  isCatchAllRoot,
  relevantRepositories,
  retiredEvidence,
  tierOf,
  type TierInput
} from "../../../src/dreaming/tier.js";
import { identifiersOf } from "../../../src/dreaming/presearch.js";
import { codexArguments, failureCode } from "../../../src/dreaming/model.js";

const base: TierInput = {
  verdict: "inconclusive", durability: "long_term", branch: "", explicitUser: false, sessionCount: 1, sourceBranches: []
};

test("only confirmed, user-stated or recurring knowledge is admitted", () => {
  expect(tierOf({ ...base, verdict: "confirmed" })).toEqual({ tier: "inject", reason: "confirmed" });
  // The user's own words are admitted without asking the user (ADR-0193).
  expect(tierOf({ ...base, explicitUser: true })).toEqual({ tier: "inject", reason: "explicit_user" });
  expect(tierOf({ ...base, sessionCount: 2 })).toEqual({ tier: "inject", reason: "recurring" });
  expect(tierOf(base)).toEqual({ tier: "pool", reason: "single_session_inconclusive" });
  expect(tierOf({ ...base, verdict: "not_repo_verifiable" }).tier).toBe("pool");
});

test("negative, redundant and episodic knowledge never reaches injection", () => {
  expect(tierOf({ ...base, verdict: "contradicted", explicitUser: true }).tier).toBe("review");
  expect(tierOf({ ...base, verdict: "stale" }).tier).toBe("review");
  expect(tierOf({ ...base, verdict: "documented", sessionCount: 3 })).toEqual({ tier: "drop", reason: "already_in_autoloaded_docs" });
  // A true claim that guidance already states is redundant, whatever the verdict says about its truth.
  expect(tierOf({ ...base, verdict: "confirmed", documentedAt: "tteh/AGENTS.md:81" })).toEqual({ tier: "drop", reason: "already_in_autoloaded_docs" });
  expect(tierOf({ ...base, verdict: "contradicted", documentedAt: "AGENTS.md:3" }).tier).toBe("review");
  expect(tierOf({ ...base, verdict: "confirmed", durability: "episodic" })).toEqual({ tier: "drop", reason: "episodic" });
});

test("an item the appraisal kept is not dropped on the verifier's durability guess", () => {
  expect(tierOf({ ...base, verdict: "confirmed", durability: "episodic", appraisedLasting: true })).toEqual({ tier: "inject", reason: "confirmed" });
  expect(tierOf({ ...base, verdict: "not_repo_verifiable", durability: "episodic", appraisedLasting: true }).tier).toBe("pool");
  // Other drops still apply.
  expect(tierOf({ ...base, verdict: "confirmed", durability: "episodic", appraisedLasting: true, documentedAt: "AGENTS.md:3" }).tier).toBe("drop");
  // Written without the user's say, the user's own words need the verifier to find them lasting as well (ADR-0193).
  expect(tierOf({ ...base, explicitUser: true, userSupport: "user_stated_rule", durability: "episodic", appraisedLasting: true }))
    .toEqual({ tier: "drop", reason: "episodic" });
  expect(tierOf({ ...base, explicitUser: true, userSupport: "user_stated_rule", appraisedLasting: true }))
    .toEqual({ tier: "inject", reason: "explicit_user" });
});

test("a user-stated item is admitted only when the user's own words support it", () => {
  expect(tierOf({ ...base, explicitUser: true, userSupport: "user_stated_rule" })).toEqual({ tier: "inject", reason: "explicit_user" });
  expect(tierOf({ ...base, explicitUser: true, userSupport: "pasted_task_instruction" })).toEqual({ tier: "pool", reason: "single_session_inconclusive" });
  expect(tierOf({ ...base, explicitUser: true, userSupport: "not_user_stated" }).tier).toBe("pool");
  // The user's instruction for one task stays searchable even when judged one-off, and is injected once it recurs.
  expect(tierOf({ ...base, explicitUser: true, userSupport: "user_task_instruction", durability: "episodic" }))
    .toEqual({ tier: "pool", reason: "user_task_instruction" });
  expect(tierOf({ ...base, explicitUser: true, userSupport: "user_task_instruction", sessionCount: 2 })).toEqual({ tier: "inject", reason: "recurring" });
  expect(tierOf({ ...base, explicitUser: true, userSupport: "pasted_task_instruction", durability: "episodic" }).tier).toBe("drop");
  expect(tierOf({ ...base, explicitUser: true, userSupport: "not_user_stated", sessionCount: 2 })).toEqual({ tier: "inject", reason: "recurring" });
  // Items verified before the source check keep their earlier admission.
  expect(tierOf({ ...base, explicitUser: true }).tier).toBe("inject");
});

test("rules of the user's own are admitted like other knowledge, never left to the user (ADR-0193)", () => {
  expect(tierOf({ ...base, explicitUser: true, userSupport: "user_stated_rule", verdict: "not_repo_verifiable" }))
    .toEqual({ tier: "inject", reason: "explicit_user" });
  // A rule the appraisal read from the user's corrections needs the usual admission.
  expect(tierOf({ ...base, verdict: "confirmed", appraisedLasting: true })).toEqual({ tier: "inject", reason: "confirmed" });
  expect(tierOf({ ...base, sessionCount: 2, appraisedLasting: true })).toEqual({ tier: "inject", reason: "recurring" });
  expect(tierOf({ ...base, appraisedLasting: true })).toEqual({ tier: "pool", reason: "single_session_inconclusive" });
  expect(tierOf({ ...base, explicitUser: true, userSupport: "user_stated_rule", documentedAt: "~/.claude/CLAUDE.md:5" }).tier).toBe("drop");
  for (const item of [{ verdict: "confirmed" }, { explicitUser: true }, { sessionCount: 2 }, { explicitUser: true, userSupport: "user_stated_rule" }]) {
    expect(tierOf({ ...base, ...item }).tier).not.toBe("suggest");
  }
  // The user already decided when asking to remember the material.
  expect(tierOf({ ...base, explicitUser: true, userSupport: "user_stated_rule", userRequested: true })).toEqual({ tier: "inject", reason: "user_requested" });
});

test("material the user asked to remember is injected once it survives verification", () => {
  expect(tierOf({ ...base, verdict: "not_repo_verifiable", userRequested: true })).toEqual({ tier: "inject", reason: "user_requested" });
  // The user asked to keep it; the verifier's one-off guess on the lone claim does not drop it (ADR-0182).
  expect(tierOf({ ...base, verdict: "not_repo_verifiable", durability: "episodic", userRequested: true })).toEqual({ tier: "inject", reason: "user_requested" });
  expect(tierOf({ ...base, verdict: "confirmed", durability: "episodic", userRequested: true, documentedAt: "AGENTS.md:3" }).tier).toBe("drop");
  expect(tierOf({ ...base, verdict: "contradicted", durability: "episodic", userRequested: true }).tier).toBe("review");
  expect(tierOf({ ...base, verdict: "contradicted", userRequested: true }).tier).toBe("review");
  expect(tierOf({ ...base, verdict: "documented", userRequested: true }).tier).toBe("drop");
  expect(tierOf({ ...base, verdict: "branch_scoped", branch: "feat/x", userRequested: true }).tier).toBe("branch");
  // Asked to keep it, the user's own instruction counts as their rule.
  expect(tierOf({ ...base, explicitUser: true, userSupport: "user_task_instruction", userRequested: true }))
    .toEqual({ tier: "inject", reason: "user_requested" });
});

test("a catch-all home-directory Project keeps global knowledge only", () => {
  expect(tierOf({ ...base, verdict: "confirmed", catchAllProject: true })).toEqual({ tier: "drop", reason: "catch_all_project" });
  expect(tierOf({ ...base, explicitUser: true, catchAllProject: true }).tier).toBe("drop");
  expect(tierOf({ ...base, explicitUser: true, scope: "global", catchAllProject: true })).toEqual({ tier: "inject", reason: "explicit_user" });
  expect(isCatchAllRoot("/Users/owner", "/Users/owner")).toBe(true);
  expect(isCatchAllRoot("/Users", "/Users/owner")).toBe(true);
  expect(isCatchAllRoot("/Users/owner/projects/app", "/Users/owner")).toBe(false);
  expect(isCatchAllRoot("/Users/owner2", "/Users/owner")).toBe(false);
});

test("knowledge from an unmerged branch stays with the branch unless the baseline confirms it", () => {
  const sourceBranches = [{ repo: "tteh", branch: "yaoyuan/opt/feature", mergedIntoBaseline: false }];
  expect(tierOf({ ...base, explicitUser: true, sourceBranches })).toEqual({ tier: "branch", reason: "yaoyuan/opt/feature" });
  expect(tierOf({ ...base, sessionCount: 2, sourceBranches }).tier).toBe("branch");
  expect(tierOf({ ...base, verdict: "confirmed", sourceBranches })).toEqual({ tier: "inject", reason: "confirmed" });
  expect(tierOf({ ...base, verdict: "branch_scoped", branch: "feat/x" })).toEqual({ tier: "branch", reason: "feat/x" });
  const merged = [{ repo: "tteh", branch: "develop", mergedIntoBaseline: true }];
  expect(tierOf({ ...base, explicitUser: true, sourceBranches: merged }).tier).toBe("inject");
});

test("pre-search identifiers come from code spans and identifier-shaped words", () => {
  expect(identifiersOf("`eh.preview.setVideo` reloads; use `start_preview_record` not recordStart")).toEqual(
    ["eh.preview.setVideo", "start_preview_record", "setVideo", "recordStart"]);
  expect(identifiersOf("用户偏好先做轻量化尝试")).toEqual([]);
});

test("verification keeps the command tools Codex needs; extraction disables them", () => {
  const common = { effort: "high", work: "/w", schemaPath: "/w/s.json", outputPath: "/w/o.json", codexHome: "/w/codex-home" };
  const verify = codexArguments({ ...common, shell: true });
  const extract = codexArguments({ ...common, shell: false });
  for (const feature of ["shell_tool", "unified_exec", "code_mode_host"]) {
    expect(verify.join(" ")).not.toContain(`--disable ${feature}`);
    expect(extract.join(" ")).toContain(`--disable ${feature}`);
  }
  expect(verify).toEqual(expect.arrayContaining(["--sandbox", "read-only", "--ignore-user-config"]));
  expect(verify.join(" ")).toContain("--disable plugins");
});

test("dreaming calls stay ephemeral only in the user's own Codex home (ADR-0189)", () => {
  const common = { effort: "high", shell: false, work: "/w", schemaPath: "/w/s.json", outputPath: "/w/o.json" };
  expect(codexArguments({ ...common, codexHome: join(homedir(), ".codex") })).toContain("--ephemeral");
  expect(codexArguments({ ...common, codexHome: join(homedir(), ".codex-eval") })).not.toContain("--ephemeral");
});

test("only the branches of repositories the item is about scope it", () => {
  const sourceBranches = [
    { repo: ".", branch: "merge/feat-runner", mergedIntoBaseline: false },
    { repo: "tteh", branch: "develop", mergedIntoBaseline: true }
  ];
  const relevantRepos = relevantRepositories({
    evidence: ["tteh@8b9c210dcd [R1-implementation 2026-09-25] src/preview.ts:3 setVideo", "host-skill [R2-host-skill] ~/x.md:1:y"],
    sourcePathRepos: [],
    presearch: [{ baseline: ["tteh/src/OrionSDK:2 files"], ownerBranches: [] }]
  });
  expect(relevantRepos).toEqual(["tteh"]);
  expect(relevantRepositories({ evidence: [], sourcePathRepos: [], presearch: [{ baseline: [".:1 files"], ownerBranches: ["tteh@feat/x"] }] }))
    .toEqual([".", "tteh"]);
  expect(tierOf({ ...base, explicitUser: true, scope: "global", sourceBranches }).tier).toBe("inject");
  expect(tierOf({ ...base, explicitUser: true, sourceBranches, relevantRepos })).toEqual({ tier: "inject", reason: "explicit_user" });
  expect(tierOf({ ...base, explicitUser: true, sourceBranches }).tier).toBe("branch");
  expect(tierOf({ ...base, explicitUser: true, sourceBranches, relevantRepos: ["."] }).tier).toBe("branch");
});

test("a failed Codex call is classified by its output, connection failures first", () => {
  // Recorded while offline: Codex reconnects, waits for the network, and mentions account endpoints on the way.
  const offline = [
    "ERROR codex_api::endpoint::responses_websocket: failed to connect to websocket: IO error: Connection refused (os error 61)",
    "ERROR rmcp::transport::worker: http/request failed: error sending request for url (https://chatgpt.com/backend-api/ps/mcp)",
    "account/rateLimits/read failed", "ERROR: Reconnecting... waiting for network"
  ].join("\n");
  expect(failureCode("", offline)).toBe("network");
  expect(failureCode("", "ERROR: You've hit your usage limit. Try again later.")).toBe("rate_limited");
  expect(failureCode("", "unexpected status 401 Unauthorized")).toBe("authentication");
  expect(failureCode("", "error: failed to parse output schema")).toBe("process_failed");
  // A path or a tool name containing "auth" is not an authentication failure.
  expect(failureCode("", "reading src/auth/session.ts failed: invalid JSON")).toBe("process_failed");
});

// ADR-0165: code of a retired system still verifies as true; its items are dropped.
test("an item whose evidence lies only under retired paths is dropped", () => {
  const retired = ["src/ask-ai/src/", "src/ask-ai/scripts/"];
  expect(retiredEvidence(["tteh@0d5d854696 [R1 2026-10-08] src/ask-ai/src/mcp-server/projectTools.ts:10 edit"], retired)).toBe(true);
  expect(retiredEvidence(["tteh/src/ask-ai/scripts/sync.cjs:18 check"], retired)).toBe(true);
  // PTC lives beside Classic; one live source keeps the item.
  expect(retiredEvidence(["tteh@abc1234 [R1] src/ask-ai/ptc/src/server/tools/x.ts:1"], retired)).toBe(false);
  expect(retiredEvidence(["tteh@abc1234 [R1] src/ask-ai/src/tools/x.ts:1", "tteh@abc1234 [R1] src/ask-ai/ptc/src/x.ts:1"], retired)).toBe(false);
  expect(retiredEvidence([], retired)).toBe(false);
  expect(tierOf({ retiredOnly: true, verdict: "confirmed", durability: "long_term", branch: "", explicitUser: false, scope: "project", sessionCount: 3, sourceBranches: [] }))
    .toEqual({ tier: "drop", reason: "retired_subject" });
});

// ADR-0209: working-tree evidence routing and deterministic self-evidence guard.
test("working-tree evidence routes to '.' and blocks single-session doc self-confirmation", async () => {
  expect(relevantRepositories({
    evidence: [".@working-tree [R2-project-docs-or-skill 2026-12-16] HANDOFF.md:10 note"],
    sourcePathRepos: [],
    presearch: []
  })).toEqual(["."]);

  // Same-day R2 doc with no independent evidence triggers self-evidence guard.
  expect(await evaluateWorkingTreeSelfEvidence(
    [".@working-tree [R2-project-docs-or-skill 2026-12-16] HANDOFF.md:10 note"],
    "2026-12-16"
  )).toBe(true);

  // Malformed extra line does not count as independent evidence.
  expect(await evaluateWorkingTreeSelfEvidence(
    [".@working-tree [R2-project-docs-or-skill 2026-12-16] HANDOFF.md:10 note", "unparsed garbage line"],
    "2026-12-16"
  )).toBe(true);

  // Disk resolver overrides verifier-spoofed rank and date.
  expect(await evaluateWorkingTreeSelfEvidence(
    [".@working-tree [R1-implementation 2020-01-01] HANDOFF.md:10 spoofed"],
    "2026-12-16",
    () => Promise.resolve({ rank: "R2-project-docs-or-skill", date: "2026-12-16" })
  )).toBe(true);

  // Independent evidence clears the guard: R1 code, older doc, Git baseline, or host-skill.
  expect(await evaluateWorkingTreeSelfEvidence(
    [".@working-tree [R1-implementation 2026-12-16] src/app.ts:4 fn"],
    "2026-12-16"
  )).toBe(false);
  expect(await evaluateWorkingTreeSelfEvidence(
    [".@working-tree [R2-project-docs-or-skill 2026-12-10] docs/spec.md:5 rule"],
    "2026-12-16"
  )).toBe(false);
  expect(await evaluateWorkingTreeSelfEvidence(
    [".@working-tree [R2-project-docs-or-skill 2026-12-16] HANDOFF.md:10", "MemStore@abcdef1234 [R1-implementation 2026-12-16] src/a.ts:1"],
    "2026-12-16"
  )).toBe(false);
  expect(await evaluateWorkingTreeSelfEvidence([], "2026-12-16")).toBe(false);

  // Self-evidenced single-session claim goes to pool (not branch even when a nested repo has an unmerged branch).
  const nestedUnmerged = [{ repo: "MemStore", branch: "feat/x", mergedIntoBaseline: false }];
  expect(tierOf({
    ...base,
    verdict: "confirmed",
    workingTreeSelfEvidence: true,
    sourceBranches: nestedUnmerged,
    relevantRepos: ["."]
  })).toEqual({ tier: "pool", reason: "working_tree_self_evidence" });

  // Explicit user rules, recurring facts, and user-requested runs still enter inject.
  expect(tierOf({ ...base, verdict: "confirmed", workingTreeSelfEvidence: true, explicitUser: true }))
    .toEqual({ tier: "inject", reason: "explicit_user" });
  expect(tierOf({ ...base, verdict: "confirmed", workingTreeSelfEvidence: true, sessionCount: 2 }))
    .toEqual({ tier: "inject", reason: "recurring" });
  expect(tierOf({ ...base, verdict: "confirmed", workingTreeSelfEvidence: true, userRequested: true }))
    .toEqual({ tier: "inject", reason: "user_requested" });
});
