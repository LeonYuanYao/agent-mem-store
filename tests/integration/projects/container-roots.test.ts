import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";

import { projectRegister, projectRelinkRoot } from "../../../src/operations/project.js";
import { inspectProject, resolveProject } from "../../../src/projects/index.js";
import { openRuntimeDatabase } from "../../../src/runtime/database.js";

const execFileAsync = promisify(execFile);
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function writeProjectsConfig(runtimeRoot: string, containerRoots: readonly string[]): Promise<void> {
  await mkdir(runtimeRoot, { recursive: true });
  const lines = containerRoots.map((root) => JSON.stringify(root)).join(", ");
  await writeFile(join(runtimeRoot, "config.toml"), `schema_version = 1\n[projects]\ncontainer_roots = [${lines}]\n`, "utf8");
}

test("container_roots auto-registers direct non-Git child projects above a catch-all ancestor while preserving Git, deeper roots, hidden skips and read-only inspect", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-container-roots-"));
  dirs.push(root);
  const runtimeRoot = join(root, "runtime");
  const fakeHome = join(root, "home");
  const container = join(fakeHome, "projects");
  const nestedContainer = join(container, "team");
  const appSub = join(container, "menu-app", "src");
  const hiddenDir = join(container, ".cache", "sub");
  const wrapperRepo = join(container, "wrapper", "inner-repo");
  const deeperSub = join(container, "monodir", "subproj");
  const deeperOther = join(container, "monodir", "other");
  const externalTarget = join(root, "external-data");
  await Promise.all([
    mkdir(appSub, { recursive: true }),
    mkdir(hiddenDir, { recursive: true }),
    mkdir(wrapperRepo, { recursive: true }),
    mkdir(deeperSub, { recursive: true }),
    mkdir(deeperOther, { recursive: true }),
    mkdir(join(nestedContainer, "team-app"), { recursive: true }),
    mkdir(externalTarget, { recursive: true })
  ]);
  await symlink(externalTarget, join(container, "linked-dir"));
  await execFileAsync("git", ["init", wrapperRepo]);

  await writeProjectsConfig(runtimeRoot, [container, nestedContainer]);

  // Register fakeHome as enclosing non-Git root (simulating catch-all `/Users/...`).
  const enclosing = await resolveProject({ path: fakeHome, runtimeRoot, allowTemporaryRoots: true });
  expect(enclosing.status).toBe("resolved");
  if (enclosing.status !== "resolved") return;

  // inspectProject stays strictly read-only and marks container_child.
  const countRows = async () => {
    const db = await openRuntimeDatabase(runtimeRoot);
    try {
      return Number(db.prepare("SELECT count(*) AS n FROM projects").get()?.n ?? 0);
    } finally {
      db.close();
    }
  };
  const beforeCount = await countRows();
  const inspected = await inspectProject({ path: appSub, runtimeRoot, allowTemporaryRoots: true });
  expect(inspected).toEqual({
    status: "unresolved",
    reason: "unregistered_project",
    root: await realpath(join(container, "menu-app")),
    candidate: "container_child",
    globalMemoryAvailable: true
  });
  expect(await countRows()).toBe(beforeCount);

  // resolveProject registers the direct child `menu-app`, NOT `menu-app/src`.
  const resolvedApp = await resolveProject({ path: appSub, runtimeRoot, allowTemporaryRoots: true });
  expect(resolvedApp.status).toBe("resolved");
  if (resolvedApp.status === "resolved") {
    expect(resolvedApp.root).toBe(await realpath(join(container, "menu-app")));
    expect(resolvedApp.displayName).toBe("menu-app");
    expect(resolvedApp.projectId).not.toBe(enclosing.projectId);
  }

  // Container root itself and hidden children fall back to enclosing root.
  const atContainer = await resolveProject({ path: container, runtimeRoot, allowTemporaryRoots: true });
  const atHidden = await resolveProject({ path: hiddenDir, runtimeRoot, allowTemporaryRoots: true });
  const atSymlinkOutside = await resolveProject({ path: join(container, "linked-dir"), runtimeRoot, allowTemporaryRoots: true });
  expect(atContainer.status === "resolved" && atContainer.projectId).toBe(enclosing.projectId);
  expect(atHidden.status === "resolved" && atHidden.projectId).toBe(enclosing.projectId);
  expect(atSymlinkOutside.status === "resolved" && atSymlinkOutside.root).toBe(await realpath(externalTarget));

  // Nested container picks longest container (`team/team-app`).
  const teamApp = await resolveProject({ path: join(nestedContainer, "team-app"), runtimeRoot, allowTemporaryRoots: true });
  expect(teamApp.status === "resolved" && teamApp.root).toBe(await realpath(join(nestedContainer, "team-app")));

  // Git repo inside wrapper ALWAYS resolves via Git without creating `wrapper`; directly opening `wrapper` registers `wrapper`.
  const gitInspect = await inspectProject({ path: wrapperRepo, runtimeRoot, allowTemporaryRoots: true });
  expect(gitInspect).toMatchObject({ status: "unresolved", reason: "unregistered_project", candidate: "git" });
  const gitRes = await resolveProject({ path: wrapperRepo, runtimeRoot, allowTemporaryRoots: true });
  expect(gitRes.status === "resolved" && gitRes.source).toBe("git");
  const wrapperInspect = await inspectProject({ path: join(container, "wrapper"), runtimeRoot, allowTemporaryRoots: true });
  expect(wrapperInspect).toMatchObject({ status: "unresolved", reason: "unregistered_project", candidate: "container_child" });

  // Manually registered deeper subdirectory wins over container child, while sibling registers container child.
  const regDeep = await projectRegister({ runtimeRoot, path: deeperSub, name: "Deep Sub", preview: false, allowTemporaryRoots: true });
  expect(regDeep.dry_run).toBe(false);
  const fromDeep = await inspectProject({ path: deeperSub, runtimeRoot, allowTemporaryRoots: true });
  expect(fromDeep.status === "resolved" && fromDeep.displayName).toBe("Deep Sub");
  const fromOther = await resolveProject({ path: deeperOther, runtimeRoot, allowTemporaryRoots: true });
  expect(fromOther.status === "resolved" && fromOther.root).toBe(await realpath(join(container, "monodir")));

  // projectRegister allows unregistered container_child with custom --name and rejects Git dirs.
  const namedDir = join(container, "custom-proj");
  await mkdir(namedDir, { recursive: true });
  const regNamed = await projectRegister({ runtimeRoot, path: namedDir, name: "Custom Label", preview: false, allowTemporaryRoots: true });
  expect(regNamed.dry_run).toBe(false);
  const resolvedNamed = await resolveProject({ path: namedDir, runtimeRoot, allowTemporaryRoots: true });
  expect(resolvedNamed.status === "resolved" && resolvedNamed.displayName).toBe("Custom Label");
  await expect(projectRegister({ runtimeRoot, path: wrapperRepo, preview: false, allowTemporaryRoots: true })).rejects.toThrow(/register_not_applicable|Only a non-Git/u);
});

test("malformed or unsafe [projects] config fails safe without throwing, and projectRegister rejects when DB is missing", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-container-failsafe-"));
  dirs.push(root);
  const runtimeRoot = join(root, "runtime");
  const child = join(root, "projects", "demo");
  await mkdir(child, { recursive: true });
  await mkdir(runtimeRoot, { recursive: true });

  // Without DB, projectRegister throws registry_unavailable.
  await expect(projectRegister({ runtimeRoot, path: child, preview: false, allowTemporaryRoots: true })).rejects.toThrow(/unavailable/u);

  // Corrupt TOML & unsafe roots (~, /, temp without allowTemporaryRoots) never throw.
  await writeFile(join(runtimeRoot, "config.toml"), "schema_version = 1\n[projects]\ncontainer_roots = [unclosed\n", "utf8");
  expect((await inspectProject({ path: child, runtimeRoot })).status).toBe("unresolved");

  await writeProjectsConfig(runtimeRoot, ["~", "/", join(root, "projects")]);
  // Without allowTemporaryRoots, temp path is dropped as unsafe.
  const inspected = await inspectProject({ path: child, runtimeRoot });
  expect(inspected).toMatchObject({ status: "unresolved", candidate: "plain" });
});

test("concurrent resolveProject calls reuse one Project for both plain and Git roots, git init preserves Project ID, and relink-root allows de-gitted roots", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-project-race-"));
  dirs.push(root);
  const runtimeRoot = join(root, "runtime");
  const plainDir = join(root, "new-plain");
  const gitDir = join(root, "new-git");
  const movedPlain = join(root, "moved-plain");
  await Promise.all([mkdir(plainDir, { recursive: true }), mkdir(gitDir, { recursive: true }), mkdir(movedPlain, { recursive: true })]);
  await execFileAsync("git", ["init", gitDir]);

  // B6: concurrent plain registrations produce identical projectId and 1 row.
  const [p1, p2] = await Promise.all([
    resolveProject({ path: plainDir, runtimeRoot }),
    resolveProject({ path: plainDir, runtimeRoot })
  ]);
  expect(p1.status).toBe("resolved");
  expect(p2.status).toBe("resolved");
  if (p1.status === "resolved" && p2.status === "resolved") {
    expect(p1.projectId).toBe(p2.projectId);
  }

  // B6: concurrent Git registrations produce identical projectId and no orphan Project row.
  const [g1, g2] = await Promise.all([
    resolveProject({ path: gitDir, runtimeRoot }),
    resolveProject({ path: gitDir, runtimeRoot })
  ]);
  expect(g1.status).toBe("resolved");
  expect(g2.status).toBe("resolved");
  if (g1.status === "resolved" && g2.status === "resolved") {
    expect(g1.projectId).toBe(g2.projectId);
  }
  const db = await openRuntimeDatabase(runtimeRoot);
  try {
    expect(Number(db.prepare("SELECT count(*) AS n FROM projects").get()?.n ?? 0)).toBe(2);
  } finally {
    db.close();
  }

  // B13: `git init` inside an already-registered plain directory keeps its original Project ID.
  await execFileAsync("git", ["init", plainDir]);
  const afterGitInit = await resolveProject({ path: plainDir, runtimeRoot });
  expect(afterGitInit.status).toBe("resolved");
  if (p1.status === "resolved" && afterGitInit.status === "resolved") {
    expect(afterGitInit.projectId).toBe(p1.projectId);
    expect(afterGitInit.source).toBe("git");
  }

  // P4: relink-root allows moving a de-gitted root (`root_kind='git'` -> plain `to` without `.git`) and updates root_kind to non_git.
  await rm(join(plainDir, ".git"), { recursive: true, force: true });
  const relinked = await projectRelinkRoot({ runtimeRoot, from: await realpath(plainDir), to: movedPlain, preview: false });
  expect(relinked.dry_run).toBe(false);
  const db2 = await openRuntimeDatabase(runtimeRoot);
  try {
    const row = db2.prepare("SELECT root_kind FROM project_roots WHERE canonical_root = ?").get(await realpath(movedPlain));
    expect(row?.root_kind).toBe("non_git");
  } finally {
    db2.close();
  }
});
