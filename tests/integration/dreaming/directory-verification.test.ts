import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";

import { guidanceContext, loadingAgents } from "../../../src/dreaming/coverage.js";
import { directoryImports } from "../../../src/dreaming/imports.js";
import { EvidenceReader } from "../../../src/dreaming/msverify.js";
import { presearch } from "../../../src/dreaming/presearch.js";
import { buildRepoMap, repoMapSchema, routePath } from "../../../src/dreaming/repo-map.js";
import { writeDreamReport } from "../../../src/dreaming/report.js";
import { openRuntimeDatabase } from "../../../src/runtime/database.js";

const execFileAsync = promisify(execFile);
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function initGitRepoWithOrigin(root: string, name: string, files: Record<string, string>): Promise<{ repo: string; remote: string }> {
  const remote = join(root, `${name}-remote.git`);
  const repo = join(root, name);
  await execFileAsync("git", ["init", "--bare", remote]);
  await execFileAsync("git", ["clone", remote, repo]);
  await execFileAsync("git", ["-C", repo, "config", "user.name", "Test"]);
  await execFileAsync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(repo, rel);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  await execFileAsync("git", ["-C", repo, "add", "."]);
  await execFileAsync("git", ["-C", repo, "commit", "-m", "init"]);
  await execFileAsync("git", ["-C", repo, "push", "-u", "origin", "HEAD"]);
  await execFileAsync("git", ["-C", repo, "remote", "set-head", "origin", "-a"]);
  return { repo, remote };
}

test("hybrid plain workspace maps directory '.' + nested Git baselines while pruning unmapped/worktree repos, secrets, venvs and escaping symlinks", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-dir-verify-"));
  dirs.push(root);
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  await mkdir(workspace, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "escape.md"), "OUTSIDE_SECRET_SENTINEL\n", "utf8");

  // 1. Nested Git repo WITH origin + uncommitted dirty file that must NEVER leak
  const { repo: nestedMain, remote } = await initGitRepoWithOrigin(workspace, "nested-main", {
    "src/lib.ts": "export const baselineToken = 'NESTED_BASELINE_OK';\n"
  });
  await writeFile(join(nestedMain, "src/lib.ts"), "export const baselineToken = 'NESTED_DIRTY_UNCOMMITTED';\n", "utf8");

  // 2. Duplicate remote clone (dropped by remote dedup) — its uncommitted file must NEVER leak into directory walk
  const dupClone = join(workspace, "deep", "dup-clone");
  await mkdir(join(workspace, "deep"), { recursive: true });
  await execFileAsync("git", ["clone", remote, dupClone]);
  await writeFile(join(dupClone, "uncommitted.txt"), "DUP_CLONE_UNCOMMITTED_LEAK\n", "utf8");

  // 3. Git worktree (`.git` is a file, not a directory!) — must be pruned by B1
  const wtDir = join(workspace, "wt", "feature-wt");
  await mkdir(join(workspace, "wt"), { recursive: true });
  await execFileAsync("git", ["-C", nestedMain, "worktree", "add", "-b", "wt-branch", wtDir]);
  await writeFile(join(wtDir, "wt-draft.txt"), "WORKTREE_UNCOMMITTED_LEAK\n", "utf8");

  // 4. Local-only Git repo (no origin -> no baseline) — must be pruned and noted in map()
  const localOnly = join(workspace, "local-only");
  await execFileAsync("git", ["init", localOnly]);
  await writeFile(join(localOnly, "draft.txt"), "LOCAL_ONLY_UNCOMMITTED_LEAK\n", "utf8");

  // 5. Plain-directory durable files, autoload docs, CLAUDE.md @import, skills symlink
  await mkdir(join(workspace, "docs", "sub"), { recursive: true });
  await writeFile(join(workspace, "docs", "sub", "guide.md"), "alpha123\nPLAIN_DOC_FACT\n", "utf8");
  const oldDate = new Date("2026-12-01T00:00:00Z");
  await utimes(join(workspace, "docs", "sub", "guide.md"), oldDate, oldDate);
  await writeFile(join(workspace, "AGENT.md"), "Rule imported from CLAUDE: IMPORTED_RULE_42\n", "utf8");
  await writeFile(join(workspace, "CLAUDE.md"), "@AGENT.md\n@../outside/escape.md\n@local-only/draft.txt\n", "utf8");
  await writeFile(join(workspace, "AGENTS.override.md"), "OVERRIDE_GUIDANCE_TOKEN\n", "utf8");
  await mkdir(join(workspace, ".agents", "skills", "demo"), { recursive: true });
  await writeFile(join(workspace, ".agents", "skills", "demo", "SKILL.md"), "SKILL_GUIDE_TOKEN\n", "utf8");
  await mkdir(join(workspace, ".claude", "skills"), { recursive: true });
  await symlink("../../.agents/skills/demo", join(workspace, ".claude", "skills", "demo"));
  await writeFile(join(workspace, ".claude", "settings.local.json"), "{\"secret\":\"CLAUDE_SETTINGS_LEAK\"}\n", "utf8");
  await mkdir(join(workspace, ".github", "workflows"), { recursive: true });
  await writeFile(join(workspace, ".github", "workflows", "ci.yml"), "name: CI_WORKFLOW_OK\n", "utf8");
  await writeFile(join(workspace, ".github", "secret.json"), "GITHUB_JSON_LEAK\n", "utf8");

  // 6. Noise, venvs, symlinks, binaries, large files and secrets
  await mkdir(join(workspace, "tmp"), { recursive: true });
  await writeFile(join(workspace, "tmp", "scratch.md"), "TMP_SCRATCH_LEAK\n", "utf8");
  await mkdir(join(workspace, ".venv-tts", "lib"), { recursive: true });
  await writeFile(join(workspace, ".venv-tts", "lib", "mod.py"), "VENV_HIDDEN_LEAK\n", "utf8");
  await mkdir(join(workspace, "custom-env", "lib"), { recursive: true });
  await writeFile(join(workspace, "custom-env", "pyvenv.cfg"), "home = /usr/bin\n", "utf8");
  await writeFile(join(workspace, "custom-env", "lib", "mod.py"), "PYVENV_LEAK\n", "utf8");
  await symlink(join(outside, "escape.md"), join(workspace, "escape-link.md"));
  await symlink(join(localOnly, "draft.txt"), join(workspace, "nested-git-link.txt"));
  await writeFile(join(workspace, ".env"), "API_KEY=ENV_SECRET_LEAK\n", "utf8");
  await writeFile(join(workspace, "capture.har"), "HAR_COOKIE_LEAK\n", "utf8");
  await writeFile(join(workspace, "pem-note.md"), "PEM_LEAK_MARKER\n-----BEGIN RSA PRIVATE KEY-----\nMIIE_BODY_LEAK\n-----END RSA PRIVATE KEY-----\n", "utf8");
  await writeFile(join(workspace, "mixed.md"), "SAFE_LINE_OK\nGITHUB_TOKEN=ghp_1234567890abcdef1234567890\nAWS=AKIAIOSFODNN7EXAMPLE\n", "utf8");
  await writeFile(join(workspace, "binary.dat"), Buffer.from([0x61, 0x00, 0x62, 0x63]));
  await writeFile(join(workspace, "mesh.glb"), "GLB_MARKER\n", "utf8");
  await writeFile(join(workspace, "huge.txt"), `${"A".repeat(600_000)}\nHUGE_FILE_LEAK\n`, "utf8");

  const map = await buildRepoMap([workspace], "2026-12-16T00:00:00.000Z", [], { allowTemporaryRoots: true });
  expect(map.repos.map((r) => [r.path, r.kind])).toEqual([
    ["nested-main", "nested"],
    [".", "directory"]
  ]);
  expect(map.notes.some((n) => n.includes("nested (no baseline): local-only"))).toBe(true);

  const reader = new EvidenceReader(map);
  expect(reader.map().join("\n")).toContain("working-tree");
  expect(reader.map().join("\n")).toContain("local-only");

  // Routing & baseline purity
  expect((await reader.grep("NESTED_BASELINE_OK")).join("\n")).toContain("nested-main@");
  expect((await reader.grep("NESTED_DIRTY_UNCOMMITTED")).join("\n")).toBe("no matches in any repository baseline");

  // B1 pruning & exclusions: none of these may ever appear in grep
  for (const leaked of [
    "DUP_CLONE_UNCOMMITTED_LEAK", "WORKTREE_UNCOMMITTED_LEAK", "LOCAL_ONLY_UNCOMMITTED_LEAK",
    "TMP_SCRATCH_LEAK", "VENV_HIDDEN_LEAK", "PYVENV_LEAK", "OUTSIDE_SECRET_SENTINEL",
    "CLAUDE_SETTINGS_LEAK", "GITHUB_JSON_LEAK", "ENV_SECRET_LEAK", "HAR_COOKIE_LEAK",
    "PEM_LEAK_MARKER", "MIIE_BODY_LEAK", "GLB_MARKER", "HUGE_FILE_LEAK"
  ]) {
    expect((await reader.grep(leaked)).join("\n"), leaked).toBe("no matches in any repository baseline");
  }

  // Allowed plain-dir reads, POSIX regex, pathspec prefix & cross-slash wildcard, and --path cannot bypass secrets
  expect((await reader.grep("[[:alpha:]]+123", { path: "docs" })).join("\n")).toContain(".@working-tree [R2-project-docs-or-skill 2026-12-01] docs/sub/guide.md:1:alpha123");
  expect((await reader.grep("PLAIN_DOC_FACT", { path: "docs/*.md" })).join("\n")).toContain("docs/sub/guide.md");
  expect((await reader.grep("CI_WORKFLOW_OK")).join("\n")).toContain(".github/workflows/ci.yml");
  expect((await reader.grep("ENV_SECRET_LEAK", { path: ".env" })).join("\n")).toBe("no matches in any repository baseline");

  // Line-level secret redaction & show() guards
  const mixedGrep = (await reader.grep("ghp_1234567890|AKIAIOSFODNN7EXAMPLE|SAFE_LINE_OK")).join("\n");
  expect(mixedGrep).toContain("SAFE_LINE_OK");
  expect(mixedGrep).toContain("[redacted: sensitive content]");
  expect(mixedGrep).not.toContain("ghp_1234567890");
  expect(mixedGrep).not.toContain("AKIAIOSFODNN7EXAMPLE");
  expect((await reader.show("pem-note.md")).join("\n")).toContain("file contains private key material");
  expect((await reader.show(".env")).join("\n")).toContain("excluded sensitive file");
  expect((await reader.show("capture.har")).join("\n")).toContain("excluded sensitive file");
  expect((await reader.show("escape-link.md")).join("\n")).toContain("symlink target outside project");
  expect((await reader.show("nested-git-link.txt")).join("\n")).toContain("symlink target inside excluded repository or virtualenv");

  // Autoload, directoryImports, coverage symlink resolution, presearch
  expect(await directoryImports(workspace)).toEqual(["AGENT.md"]);
  const autoloadHits = (await reader.grep("IMPORTED_RULE_42|OVERRIDE_GUIDANCE_TOKEN|SKILL_GUIDE_TOKEN", { autoload: true })).join("\n");
  expect(autoloadHits).toContain("AGENT.md");
  expect(autoloadHits).toContain("AGENTS.override.md");
  expect(autoloadHits).toContain(".agents/skills/demo/SKILL.md");
  const context = await guidanceContext(reader, []);
  expect(loadingAgents("AGENT.md", context)).toEqual(["claude"]);
  expect(loadingAgents("AGENTS.override.md", context)).toEqual(["codex"]);
  expect(loadingAgents(".agents/skills/demo/SKILL.md", context)).toEqual(["claude", "codex"]);

  const facts = await presearch(map, "Check `PLAIN_DOC_FACT` and `IMPORTED_RULE_42`", "2026-12-16T00:00:00.000Z", new Map(), reader);
  expect(facts.find((f) => f.identifier === "PLAIN_DOC_FACT")?.baseline).toEqual([".:1 files"]);
  expect(facts.find((f) => f.identifier === "IMPORTED_RULE_42")?.autoload).toContain("AGENT.md");
});

test("plain root nested inside an outer Git repo never reads outer Git baseline, single-char repos beat '.', multi plain roots skip directory, and legacy repomap parses", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-dir-edge-"));
  dirs.push(root);
  // B5: outer git repo containing a plain subdir
  const { repo: outer } = await initGitRepoWithOrigin(root, "outer", { "outer.txt": "OUTER_GIT_SECRET\n" });
  const innerPlain = join(outer, "inner-plain");
  await mkdir(innerPlain, { recursive: true });
  await writeFile(join(innerPlain, "local.md"), "INNER_LOCAL_OK\n", "utf8");

  const innerMap = await buildRepoMap([innerPlain], "2026-12-16T00:00:00.000Z", [], { allowTemporaryRoots: true });
  expect(innerMap.repos.map((r) => [r.path, r.kind])).toEqual([[".", "directory"]]);
  const innerReader = new EvidenceReader(innerMap);
  expect((await innerReader.grep("OUTER_GIT_SECRET")).join("\n")).toBe("no matches in any repository baseline");
  expect((await innerReader.grep("INNER_LOCAL_OK")).join("\n")).toContain("local.md");
  expect(await innerReader.pickaxe("INNER_LOCAL_OK")).toEqual(["no git history available (plain directory working-tree)"]);
  expect(await innerReader.branchGrep("INNER_LOCAL_OK", "2026-12-16T00:00:00.000Z")).toEqual(["no git history available (plain directory working-tree)"]);

  // Multi plain roots skip directory '.' and note it in map
  const plainA = join(root, "plain-a");
  const plainB = join(root, "plain-b");
  await Promise.all([mkdir(plainA), mkdir(plainB)]);
  const multiMap = await buildRepoMap([plainA, plainB], "2026-12-16T00:00:00.000Z", [], { allowTemporaryRoots: true });
  expect(multiMap.repos).toEqual([]);
  expect(multiMap.notes.some((n) => n.includes("multiple plain roots"))).toBe(true);

  // F9: single-char nested repo 'a' is never shadowed by '.'
  const routed = routePath({
    schemaVersion: 1,
    builtAt: "2026-12-16T00:00:00.000Z",
    hostSkillRoots: [],
    notes: [],
    repos: [
      { path: ".", kind: "directory", directory: plainA, clone: plainA, ref: "working-tree", sha: null, fetchedAt: null, docsOnly: false },
      { path: "a", kind: "nested", directory: join(plainA, "a"), clone: plainA, ref: "origin/main", sha: "1234567890abcdef", fetchedAt: null, docsOnly: false }
    ]
  }, "a/src/index.ts");
  expect(routed?.repo.path).toBe("a");

  // Legacy repomap.json without `notes` parses cleanly
  const legacy = repoMapSchema.parse({ schemaVersion: 1, builtAt: "2026-12-16T00:00:00.000Z", repos: [] });
  expect(legacy.notes).toEqual([]);
});

test("writeDreamReport redacts sensitive tokens in evidence and reason before writing to Vault", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-report-redact-"));
  dirs.push(root);
  const runtimeRoot = join(root, "runtime");
  const vaultRoot = join(root, "vault");
  const database = await openRuntimeDatabase(runtimeRoot);
  try {
    const now = "2026-12-16T00:00:00.000Z";
    const projectId = "msproj_11111111-1111-4111-8111-111111111111";
    const runId = "msdream_22222222-2222-4222-8222-222222222222";
    database.prepare("INSERT INTO projects(project_id, display_name, created_at, last_used_at) VALUES (?, ?, ?, ?)").run(projectId, "demo", now, now);
    database.prepare("INSERT INTO dream_runs(run_id, project_id, scheduled_for, mode, stage, window_end, created_at, updated_at) VALUES (?, ?, '2026-12-16', 'apply', 'completed', ?, ?, ?)")
      .run(runId, projectId, now, now, now);
    database.prepare(
      `INSERT INTO dream_items(item_id, run_id, statement, claim_type, scope, member_ids_json, session_ids_json, explicit_user, first_seen_at, check_hints_json, source_paths_json, verdict_json, tier, tier_reason)
       VALUES ('msdi_1', ?, 'Keep token config safe', 'code_state', 'project', '[]', '["s1"]', 0, ?, '[]', '[]', ?, 'review', 'contradicted')`
    ).run(runId, now, JSON.stringify({
      verdict: "contradicted",
      evidence: [".@working-tree [R2 2026-12-16] cfg.md:1 token=ghp_1234567890abcdef1234567890"],
      reason: "Conflicts with Authorization: Bearer supersecrettoken12345"
    }));
    const reportPath = await writeDreamReport({ database, vaultRoot, runId, projectId, timeZone: "Asia/Shanghai" });
    const markdown = await readFile(reportPath, "utf8");
    expect(markdown).toContain("mode: apply ·");
    expect(markdown).not.toContain("影子模式不写正式记忆");
    expect(markdown).not.toContain("ghp_1234567890abcdef1234567890");
    expect(markdown).not.toContain("supersecrettoken12345");
    expect(markdown).toContain("[redacted: sensitive content]");
  } finally {
    database.close();
  }
});
