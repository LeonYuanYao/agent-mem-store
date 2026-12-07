import { execFile } from "node:child_process";
import {
  access,
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";

import {
  applyFriendlySetup,
  previewFriendlySetup,
  resolveSetupMode
} from "../../src/integration/setup.js";
import {
  managedIntegrationRequest,
  previewManagedIntegrationUpgrade,
  recordedManagedRequest
} from "../../src/integration/managed.js";
import { inspectDoctor } from "../../src/operations/maintenance.js";

const roots: string[] = [];
const execFileAsync = promisify(execFile);

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "memstore-friendly-setup-"));
  roots.push(root);
  const homeRoot = join(root, "home");
  const repositoryRoot = join(root, "repo");
  const vaultRoot = join(root, "vault");
  const notifierSource = join(
    repositoryRoot,
    "native",
    "memstore-notifier",
    ".build",
    "release",
    "MemStore Notifier.app"
  );
  const codexExecutable = join(root, "bin", "codex");
  await Promise.all([
    mkdir(join(homeRoot, ".codex"), { recursive: true }),
    mkdir(join(homeRoot, "Library", "Application Support", "obsidian"), { recursive: true }),
    mkdir(join(repositoryRoot, "dist", "cli"), { recursive: true }),
    mkdir(join(repositoryRoot, "dist", "mcp"), { recursive: true }),
    mkdir(join(repositoryRoot, "skills", "memstore-remember"), { recursive: true }),
    mkdir(join(repositoryRoot, "skills", "memstore-recall"), { recursive: true }),
    mkdir(join(repositoryRoot, "skills", "memstore-repair"), { recursive: true }),
    mkdir(join(notifierSource, "Contents", "MacOS"), { recursive: true }),
    mkdir(join(notifierSource, "Contents", "_CodeSignature"), { recursive: true }),
    mkdir(join(root, "bin"), { recursive: true }),
    mkdir(vaultRoot, { recursive: true })
  ]);
  await Promise.all([
    writeFile(
      join(homeRoot, ".codex", "config.toml"),
      "model = \"fixture\"\n\n[memories]\ngenerate_memories = true\nuse_memories = true\n"
    ),
    writeFile(
      join(homeRoot, "Library", "Application Support", "obsidian", "obsidian.json"),
      `${JSON.stringify({ vaults: { selected: { path: vaultRoot, open: true } } })}\n`
    ),
    writeFile(join(repositoryRoot, "dist", "cli", "main.js"), "process.exit(0);\n"),
    writeFile(join(repositoryRoot, "dist", "cli", "hook.js"), "process.exit(0);\n"),
    writeFile(join(repositoryRoot, "dist", "mcp", "main.js"), "process.exit(0);\n"),
    writeFile(join(notifierSource, "Contents", "MacOS", "memstore-notifier"), "fixture\n"),
    writeFile(join(notifierSource, "Contents", "Info.plist"), "fixture plist\n"),
    writeFile(join(notifierSource, "Contents", "_CodeSignature", "CodeResources"), "fixture signature\n"),
    writeFile(codexExecutable, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  ]);
  return { root, homeRoot, repositoryRoot, vaultRoot, notifierSource, codexExecutable };
}

test("friendly setup discovers the open Obsidian Vault and previews a zero-write active installation", async () => {
  const data = await fixture();
  const runtimeRoot = join(data.homeRoot, "Library", "Application Support", "MemStore");

  const preview = await previewFriendlySetup({
    homeRoot: data.homeRoot,
    repositoryRoot: data.repositoryRoot,
    codexExecutable: data.codexExecutable,
    nodeExecutable: process.execPath,
    mode: "active",
    preparedAt: "2026-09-02T06:00:00.000Z"
  });

  expect(preview).toMatchObject({
    schemaVersion: 1,
    state: "preview",
    dryRun: true,
    mode: "active",
    paths: {
      vaultRoot: data.vaultRoot,
      runtimeRoot,
      repositoryRoot: data.repositoryRoot
    },
    embedding: { state: "missing", action: "download_and_verify" },
    worker: { action: "bootstrap_and_verify" },
    integration: { targetCount: 14 }
  });
  expect(preview.integration.createsCodexHooks).toBe(true);
  await expect(access(join(data.homeRoot, ".codex", "hooks.json"))).rejects.toMatchObject({
    code: "ENOENT"
  });
  await expect(access(runtimeRoot)).rejects.toMatchObject({ code: "ENOENT" });
});

test("friendly setup applies the reviewed plan and reports an active ready Worker", async () => {
  const data = await fixture();
  const preview = await previewFriendlySetup({
    homeRoot: data.homeRoot,
    repositoryRoot: data.repositoryRoot,
    codexExecutable: data.codexExecutable,
    nodeExecutable: process.execPath,
    mode: "active",
    preparedAt: "2026-09-02T06:10:00.000Z"
  });
  const activatedPaths: string[] = [];
  const notificationPaths: string[] = [];

  const result = await applyFriendlySetup(preview, {
    prepareEmbedding: async (destination) => {
      await mkdir(destination, { recursive: true });
      return { state: "installed" as const };
    },
    activateLaunchAgent: (path) => {
      activatedPaths.push(path);
      return Promise.resolve("bootstrapped" as const);
    },
    waitForForeground: () => Promise.resolve(true),
    authorizeNotifications: (path) => {
      notificationPaths.push(path);
      return Promise.resolve("authorized" as const);
    }
  });

  expect(result).toMatchObject({
    schemaVersion: 1,
    state: "ready",
    mode: "active",
    embedding: { state: "installed" },
    worker: { state: "running", activation: "bootstrapped" },
    notifications: { state: "authorized" }
  });
  expect(activatedPaths).toEqual([
    join(data.homeRoot, "Library", "LaunchAgents", "com.leonyuanyaoyao.memstore.worker.plist")
  ]);
  expect(notificationPaths).toEqual([
    join(
      preview.paths.runtimeRoot,
      "bin",
      "MemStore Notifier.app",
      "Contents",
      "MacOS",
      "memstore-notifier"
    )
  ]);
  expect(await readFile(join(data.homeRoot, ".codex", "hooks.json"), "utf8"))
    .toContain("MEMSTORE_INJECTION_MODE=active");
  expect(await readFile(join(data.homeRoot, ".codex", "config.toml"), "utf8"))
    .toContain("use_memories = false");
});

test("the setup CLI defaults to a readable zero-write preview", async () => {
  const data = await fixture();

  const execution = await execFileAsync("pnpm", [
    "exec",
    "tsx",
    "src/cli/main.ts",
    "setup",
    "--home",
    data.homeRoot,
    "--repo",
    data.repositoryRoot,
    "--codex-executable",
    data.codexExecutable,
    "--json"
  ], { cwd: process.cwd(), encoding: "utf8" });
  const output = JSON.parse(execution.stdout) as {
    ok: boolean;
    command: string;
    result: { state: string; mode: string; paths: { vaultRoot: string } };
  };

  expect(output).toMatchObject({
    ok: true,
    command: "setup",
    result: {
      state: "preview",
      mode: "active",
      paths: { vaultRoot: data.vaultRoot }
    }
  });
  await expect(access(join(data.homeRoot, ".codex", "hooks.json"))).rejects.toMatchObject({
    code: "ENOENT"
  });
});

test("active setup rejects a missing Codex memory baseline before creating installation state", async () => {
  const data = await fixture();
  await writeFile(join(data.homeRoot, ".codex", "config.toml"), "model = \"fixture\"\n");

  await expect(previewFriendlySetup({
    homeRoot: data.homeRoot,
    repositoryRoot: data.repositoryRoot,
    codexExecutable: data.codexExecutable,
    nodeExecutable: process.execPath,
    mode: "active",
    preparedAt: "2026-09-02T06:20:00.000Z"
  })).rejects.toMatchObject({
    code: "setup_codex_memory_baseline_missing"
  });
  await expect(access(join(data.homeRoot, ".codex", "hooks.json"))).rejects.toMatchObject({
    code: "ENOENT"
  });
  await expect(access(join(data.homeRoot, "Library", "Application Support", "MemStore")))
    .rejects.toMatchObject({ code: "ENOENT" });
});

test("deep doctor reports a managed installation whose Worker socket is unavailable", async () => {
  const data = await fixture();
  const preview = await previewFriendlySetup({
    homeRoot: data.homeRoot,
    repositoryRoot: data.repositoryRoot,
    codexExecutable: data.codexExecutable,
    nodeExecutable: process.execPath,
    mode: "shadow",
    preparedAt: "2026-09-02T06:30:00.000Z"
  });
  await applyFriendlySetup(preview, {
    prepareEmbedding: async (destination) => {
      await mkdir(destination, { recursive: true });
      return { state: "installed" as const };
    },
    activateLaunchAgent: () => Promise.resolve("bootstrapped" as const),
    waitForForeground: () => Promise.resolve(true),
    authorizeNotifications: () => Promise.resolve("denied" as const)
  });

  const diagnosis = await inspectDoctor({
    runtimeRoot: preview.paths.runtimeRoot,
    vaultRoot: preview.paths.vaultRoot,
    deep: true
  });

  expect(diagnosis.state).toBe("degraded");
  expect(diagnosis.checks).toContainEqual({
    name: "managed_worker",
    state: "warning",
    detail: "Managed installation exists, but the foreground Worker socket is unavailable.",
    recoveryCondition: "The managed foreground Worker endpoint accepts local connections again."
  });
});

test("deep doctor reports MemStore Codex Hooks that Codex has not reviewed or has disabled", async () => {
  const data = await fixture();
  const preview = await previewFriendlySetup({
    homeRoot: data.homeRoot,
    repositoryRoot: data.repositoryRoot,
    codexExecutable: data.codexExecutable,
    nodeExecutable: process.execPath,
    mode: "shadow",
    preparedAt: "2026-09-02T06:30:00.000Z"
  });
  await applyFriendlySetup(preview, {
    prepareEmbedding: async (destination) => {
      await mkdir(destination, { recursive: true });
      return { state: "installed" as const };
    },
    activateLaunchAgent: () => Promise.resolve("bootstrapped" as const),
    waitForForeground: () => Promise.resolve(true),
    authorizeNotifications: () => Promise.resolve("denied" as const)
  });
  const doctor = () => inspectDoctor({
    runtimeRoot: preview.paths.runtimeRoot,
    vaultRoot: preview.paths.vaultRoot,
    deep: true
  });

  const unreviewed = await doctor();
  expect(unreviewed.checks.find((check) => check.name === "codex_hooks")).toMatchObject({
    state: "info",
    detail: expect.stringContaining("PostToolUse") as unknown
  });

  const hooksPath = join(data.homeRoot, ".codex", "hooks.json");
  const configPath = join(data.homeRoot, ".codex", "config.toml");
  const hooks = JSON.parse(await readFile(hooksPath, "utf8")) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
  const keys = Object.entries({
    SessionStart: "session_start",
    UserPromptSubmit: "user_prompt_submit",
    PostToolUse: "post_tool_use",
    Stop: "stop",
    SessionEnd: "session_end"
  }).map(([event, key]) => {
    const group = (hooks.hooks[event] ?? []).findIndex((route) =>
      route.hooks.some((handler) => handler.command.includes("memstore:gate5-shadow-v1:")));
    return { event, key: `${hooksPath}:${key}:${String(group)}:0` };
  });
  const state = keys.map(({ event, key }) =>
    `[hooks.state."${key}"]\ntrusted_hash = "sha256:fixture"\n${event === "PostToolUse" ? "enabled = false\n" : ""}`);
  await writeFile(configPath, `${await readFile(configPath, "utf8")}\n${state.join("\n")}`);

  const disabled = await doctor();
  expect(disabled.checks.find((check) => check.name === "codex_hooks")).toMatchObject({
    state: "warning",
    detail: expect.stringContaining(`disabled in Codex hooks.state: PostToolUse (${String(keys[2]?.key)})`) as unknown,
    recoveryCondition: expect.stringContaining("Codex /hooks") as unknown
  });
});

test("automatic Vault discovery refuses to guess when multiple Obsidian Vaults are equally eligible", async () => {
  const data = await fixture();
  const secondVault = join(data.root, "second-vault");
  await mkdir(secondVault);
  await writeFile(
    join(data.homeRoot, "Library", "Application Support", "obsidian", "obsidian.json"),
    `${JSON.stringify({
      vaults: {
        first: { path: data.vaultRoot },
        second: { path: secondVault }
      }
    })}\n`
  );

  await expect(previewFriendlySetup({
    homeRoot: data.homeRoot,
    repositoryRoot: data.repositoryRoot,
    codexExecutable: data.codexExecutable,
    nodeExecutable: process.execPath,
    mode: "shadow",
    preparedAt: "2026-09-02T06:40:00.000Z"
  })).rejects.toMatchObject({ code: "obsidian_vault_ambiguous" });
});

test("active setup preserves a Codex Hooks symlink while activating its real target", async () => {
  const data = await fixture();
  const hooksTarget = join(data.root, "codex-config", "hooks.json");
  await mkdir(join(data.root, "codex-config"));
  await writeFile(hooksTarget, `${JSON.stringify({ hooks: {} }, null, 2)}\n`);
  await symlink(hooksTarget, join(data.homeRoot, ".codex", "hooks.json"));
  const preview = await previewFriendlySetup({
    homeRoot: data.homeRoot,
    repositoryRoot: data.repositoryRoot,
    codexExecutable: data.codexExecutable,
    nodeExecutable: process.execPath,
    mode: "active",
    preparedAt: "2026-09-02T06:50:00.000Z"
  });

  await applyFriendlySetup(preview, {
    prepareEmbedding: async (destination) => {
      await mkdir(destination, { recursive: true });
      return { state: "installed" as const };
    },
    activateLaunchAgent: () => Promise.resolve("bootstrapped" as const),
    waitForForeground: () => Promise.resolve(true),
    authorizeNotifications: () => Promise.resolve("authorized" as const)
  });

  expect((await lstat(join(data.homeRoot, ".codex", "hooks.json"))).isSymbolicLink()).toBe(true);
  expect(await readFile(hooksTarget, "utf8")).toContain("MEMSTORE_INJECTION_MODE=active");
});

test("a Worker readiness failure stays in Shadow and the same setup command can resume", async () => {
  const data = await fixture();
  const preview = await previewFriendlySetup({
    homeRoot: data.homeRoot,
    repositoryRoot: data.repositoryRoot,
    codexExecutable: data.codexExecutable,
    nodeExecutable: process.execPath,
    mode: "active",
    preparedAt: "2026-09-02T07:00:00.000Z"
  });

  await expect(applyFriendlySetup(preview, {
    prepareEmbedding: async (destination) => {
      await mkdir(destination, { recursive: true });
      return { state: "installed" as const };
    },
    activateLaunchAgent: () => Promise.resolve("bootstrapped" as const),
    waitForForeground: () => Promise.resolve(false),
    authorizeNotifications: () => Promise.resolve("authorized" as const)
  })).rejects.toMatchObject({ code: "setup_worker_unavailable" });

  expect(await readFile(join(data.homeRoot, ".codex", "config.toml"), "utf8"))
    .toContain("use_memories = true");
  expect(await readFile(join(data.homeRoot, ".codex", "hooks.json"), "utf8"))
    .toContain("MEMSTORE_INJECTION_MODE=shadow");

  const resumedPreview = await previewFriendlySetup({
    homeRoot: data.homeRoot,
    repositoryRoot: data.repositoryRoot,
    codexExecutable: data.codexExecutable,
    nodeExecutable: process.execPath,
    mode: "active",
    preparedAt: "2026-09-02T07:05:00.000Z"
  });
  expect(resumedPreview.integration).toMatchObject({
    action: "resume_owned_installation",
    targetCount: 0
  });
  const resumed = await applyFriendlySetup(resumedPreview, {
    prepareEmbedding: () => Promise.resolve({ state: "verified" as const }),
    activateLaunchAgent: () => Promise.resolve("restarted" as const),
    waitForForeground: () => Promise.resolve(true),
    authorizeNotifications: () => Promise.resolve("authorized" as const)
  });

  expect(resumed).toMatchObject({
    state: "ready",
    mode: "active",
    integration: { state: "healthy" },
    worker: { state: "running", activation: "restarted" }
  });
  expect(await readFile(join(data.homeRoot, ".codex", "config.toml"), "utf8"))
    .toContain("use_memories = false");
});

test("an already active friendly installation can be previewed and applied again", async () => {
  const data = await fixture();
  const firstPreview = await previewFriendlySetup({
    homeRoot: data.homeRoot,
    repositoryRoot: data.repositoryRoot,
    codexExecutable: data.codexExecutable,
    nodeExecutable: process.execPath,
    mode: "active",
    preparedAt: "2026-09-02T07:10:00.000Z"
  });
  const adapters = {
    prepareEmbedding: async (destination: string) => {
      await mkdir(destination, { recursive: true });
      return { state: "installed" as const };
    },
    activateLaunchAgent: () => Promise.resolve("restarted" as const),
    waitForForeground: () => Promise.resolve(true),
    authorizeNotifications: () => Promise.resolve("authorized" as const)
  };
  const first = await applyFriendlySetup(firstPreview, adapters);

  const repeatedPreview = await previewFriendlySetup({
    homeRoot: data.homeRoot,
    repositoryRoot: data.repositoryRoot,
    codexExecutable: data.codexExecutable,
    nodeExecutable: process.execPath,
    mode: "active",
    preparedAt: "2026-09-02T07:15:00.000Z"
  });

  expect(repeatedPreview.integration.action).toBe("verify_active_installation");
  expect(repeatedPreview.cutover.action).toBe("keep_active");
  const repeated = await applyFriendlySetup(repeatedPreview, adapters);
  expect(repeated).toMatchObject({
    state: "ready",
    mode: "active",
    integration: { state: "healthy" },
    cutover: {
      state: "active",
      rollbackManifestPath: first.cutover.rollbackManifestPath
    }
  });
});

test("a semantically valid legacy Active installation can adopt its current safe baseline", async () => {
  const data = await fixture();
  const firstPreview = await previewFriendlySetup({
    homeRoot: data.homeRoot,
    repositoryRoot: data.repositoryRoot,
    codexExecutable: data.codexExecutable,
    nodeExecutable: process.execPath,
    mode: "active",
    preparedAt: "2026-09-02T07:20:00.000Z"
  });
  const adapters = {
    prepareEmbedding: async (destination: string) => {
      await mkdir(destination, { recursive: true });
      return { state: "installed" as const };
    },
    activateLaunchAgent: () => Promise.resolve("restarted" as const),
    waitForForeground: () => Promise.resolve(true),
    authorizeNotifications: () => Promise.resolve("authorized" as const)
  };
  await applyFriendlySetup(firstPreview, adapters);
  const configPath = join(data.homeRoot, ".codex", "config.toml");
  const evolvedConfig = `${await readFile(configPath, "utf8")}\n[unrelated]\npreserved = true\n`;
  await writeFile(configPath, evolvedConfig);

  const adoptionPreview = await previewFriendlySetup({
    homeRoot: data.homeRoot,
    repositoryRoot: data.repositoryRoot,
    codexExecutable: data.codexExecutable,
    nodeExecutable: process.execPath,
    mode: "active",
    preparedAt: "2026-09-02T07:25:00.000Z"
  });

  expect(adoptionPreview.integration.action).toBe("adopt_legacy_active_installation");
  const adopted = await applyFriendlySetup(adoptionPreview, adapters);
  expect(adopted).toMatchObject({
    state: "ready",
    mode: "active",
    integration: { state: "adopted" },
    cutover: { state: "active" }
  });
  expect(await readFile(configPath, "utf8")).toBe(evolvedConfig);

  const verifiedPreview = await previewFriendlySetup({
    homeRoot: data.homeRoot,
    repositoryRoot: data.repositoryRoot,
    codexExecutable: data.codexExecutable,
    nodeExecutable: process.execPath,
    mode: "active",
    preparedAt: "2026-09-02T07:30:00.000Z"
  });
  expect(verifiedPreview.integration.action).toBe("verify_active_installation");
});

test("legacy Active adoption rejects a modified managed Hook command", async () => {
  const data = await fixture();
  const preview = await previewFriendlySetup({
    homeRoot: data.homeRoot,
    repositoryRoot: data.repositoryRoot,
    codexExecutable: data.codexExecutable,
    nodeExecutable: process.execPath,
    mode: "active",
    preparedAt: "2026-09-02T07:35:00.000Z"
  });
  await applyFriendlySetup(preview, {
    prepareEmbedding: async (destination) => {
      await mkdir(destination, { recursive: true });
      return { state: "installed" as const };
    },
    activateLaunchAgent: () => Promise.resolve("restarted" as const),
    waitForForeground: () => Promise.resolve(true),
    authorizeNotifications: () => Promise.resolve("authorized" as const)
  });
  const hooksPath = join(data.homeRoot, ".codex", "hooks.json");
  const modifiedHooks = (await readFile(hooksPath, "utf8"))
    .replace(" codex Stop # memstore:", " codex Stop --unexpected # memstore:");
  await writeFile(hooksPath, modifiedHooks);

  await expect(previewFriendlySetup({
    homeRoot: data.homeRoot,
    repositoryRoot: data.repositoryRoot,
    codexExecutable: data.codexExecutable,
    nodeExecutable: process.execPath,
    mode: "active",
    preparedAt: "2026-09-02T07:40:00.000Z"
  })).rejects.toMatchObject({ code: "setup_existing_cutover_diverged" });
});

const readyAdapters = {
  prepareEmbedding: async (destination: string) => {
    await mkdir(destination, { recursive: true });
    return { state: "installed" as const };
  },
  activateLaunchAgent: () => Promise.resolve("restarted" as const),
  waitForForeground: () => Promise.resolve(true),
  authorizeNotifications: () => Promise.resolve("authorized" as const)
};

async function installedFixture(mode: "active" | "shadow") {
  const data = await fixture();
  const preview = await previewFriendlySetup({
    homeRoot: data.homeRoot,
    repositoryRoot: data.repositoryRoot,
    codexExecutable: data.codexExecutable,
    nodeExecutable: process.execPath,
    mode,
    preparedAt: "2026-09-02T08:00:00.000Z"
  });
  const installed = await applyFriendlySetup(preview, readyAdapters);
  const rerun = (options: { readonly mode?: "active" | "shadow" } = {}) => previewFriendlySetup({
    homeRoot: data.homeRoot,
    repositoryRoot: data.repositoryRoot,
    codexExecutable: data.codexExecutable,
    nodeExecutable: process.execPath,
    ...options,
    preparedAt: "2026-09-02T08:05:00.000Z"
  });
  return { ...data, runtimeRoot: preview.paths.runtimeRoot, installed, rerun };
}

test("rerunning setup without --mode keeps a Shadow installation in Shadow", async () => {
  const data = await installedFixture("shadow");
  const configPath = join(data.homeRoot, ".codex", "config.toml");
  const hooksPath = join(data.homeRoot, ".codex", "hooks.json");

  const execution = await execFileAsync("pnpm", [
    "exec", "tsx", "src/cli/main.ts", "setup",
    "--home", data.homeRoot,
    "--repo", data.repositoryRoot,
    "--codex-executable", data.codexExecutable,
    "--json"
  ], { cwd: process.cwd(), encoding: "utf8" });
  expect(JSON.parse(execution.stdout)).toMatchObject({
    ok: true,
    result: { mode: "shadow", modeSource: "recorded", cutover: { action: "keep_shadow" } }
  });

  const rerunPreview = await data.rerun();
  expect(rerunPreview.cutover.note).toContain("--mode active");
  const rerun = await applyFriendlySetup(rerunPreview, readyAdapters);
  expect(rerun).toMatchObject({ state: "ready", mode: "shadow", cutover: { state: "shadow" } });
  expect(await readFile(configPath, "utf8")).toContain("use_memories = true");
  expect(await readFile(hooksPath, "utf8")).toContain("MEMSTORE_INJECTION_MODE=shadow");

  const switching = await data.rerun({ mode: "active" });
  expect(switching).toMatchObject({
    mode: "active",
    modeSource: "requested",
    cutover: { action: "activate_memstore_and_disable_codex_memory" }
  });
});

test("a Shadow installation without a recorded mode stays in Shadow and names the switch", async () => {
  const data = await installedFixture("shadow");
  await rm(join(data.runtimeRoot, "install", "setup.json"));

  const preview = await data.rerun();

  expect(preview).toMatchObject({
    mode: "shadow",
    modeSource: "existing_shadow",
    cutover: { action: "keep_shadow" }
  });
  expect(preview.cutover.note).toContain("--mode active");
});

test("an Active setup interrupted by the Worker resumes to Active when rerun without --mode", async () => {
  const data = await fixture();
  const preview = await previewFriendlySetup({
    homeRoot: data.homeRoot,
    repositoryRoot: data.repositoryRoot,
    codexExecutable: data.codexExecutable,
    nodeExecutable: process.execPath,
    preparedAt: "2026-09-02T08:10:00.000Z"
  });
  expect(preview).toMatchObject({ mode: "active", modeSource: "new_installation_default" });
  await expect(applyFriendlySetup(preview, {
    ...readyAdapters,
    activateLaunchAgent: () => Promise.reject(new Error("bootstrap failed"))
  })).rejects.toMatchObject({ code: "setup_launch_agent_failed" });

  const resumedPreview = await previewFriendlySetup({
    homeRoot: data.homeRoot,
    repositoryRoot: data.repositoryRoot,
    codexExecutable: data.codexExecutable,
    nodeExecutable: process.execPath,
    preparedAt: "2026-09-02T08:15:00.000Z"
  });
  expect(resumedPreview).toMatchObject({
    mode: "active",
    modeSource: "recorded",
    integration: { action: "resume_owned_installation" },
    cutover: { action: "activate_memstore_and_disable_codex_memory" }
  });
  await applyFriendlySetup(resumedPreview, readyAdapters);
  expect(await readFile(join(data.homeRoot, ".codex", "config.toml"), "utf8"))
    .toContain("use_memories = false");
});

test("an Active installation stays Active, refuses --mode shadow, and keeps Shadow after a rollback", async () => {
  const data = await installedFixture("active");
  const rollbackManifestPath = data.installed.cutover.rollbackManifestPath;
  if (rollbackManifestPath === null) throw new Error("Active fixture has no cutover manifest.");

  expect(await data.rerun()).toMatchObject({
    mode: "active",
    modeSource: "existing_active",
    cutover: { action: "keep_active" }
  });
  await expect(data.rerun({ mode: "shadow" }))
    .rejects.toMatchObject({ code: "setup_existing_installation_diverged" });

  const execution = await execFileAsync("pnpm", [
    "exec", "tsx", "src/cli/main.ts", "integration", "rollback-cutover",
    "--backup", rollbackManifestPath,
    "--home", data.homeRoot,
    "--vault", data.vaultRoot,
    "--runtime", data.runtimeRoot,
    "--json"
  ], { cwd: process.cwd(), encoding: "utf8" });
  expect(JSON.parse(execution.stdout)).toMatchObject({
    ok: true,
    result: { state: "rolled_back", recordedSetupMode: "shadow" }
  });

  expect(await data.rerun()).toMatchObject({
    mode: "shadow",
    modeSource: "recorded",
    cutover: { action: "keep_shadow" }
  });
});

test("a Shadow choice recorded after an Active cutover the files no longer match wins; an older one does not", async () => {
  const data = await installedFixture("active");
  const setupRecordPath = join(data.runtimeRoot, "install", "setup.json");
  const resolve = () => resolveSetupMode({
    requested: undefined,
    existingInstallation: true,
    homeRoot: data.homeRoot,
    runtimeRoot: data.runtimeRoot
  });
  const recordShadow = (recordedAt: string) => writeFile(setupRecordPath,
    `${JSON.stringify({ schemaVersion: 1, requestedMode: "shadow", recordedAt })}\n`);

  // While the Codex files match the cutover, the installation is Active whatever was recorded.
  await recordShadow("2099-01-01T00:00:00.000Z");
  expect(await resolve()).toEqual({ mode: "active", modeSource: "existing_active" });

  // Once they diverge (an adoption or a rollback changed them), the later recorded choice decides.
  const configPath = join(data.homeRoot, ".codex", "config.toml");
  await writeFile(configPath, `${await readFile(configPath, "utf8")}\n# changed after the cutover\n`);
  expect(await resolve()).toEqual({ mode: "shadow", modeSource: "recorded" });
  await recordShadow("2000-01-01T00:00:00.000Z");
  expect(await resolve()).toEqual({ mode: "active", modeSource: "existing_active" });

  // With a cutover in place an unreadable record does not block the rerun.
  await writeFile(setupRecordPath, "not json");
  expect(await resolve()).toEqual({ mode: "active", modeSource: "existing_active" });
});

test("rollback-cutover works when the ownership manifest is damaged", async () => {
  const data = await installedFixture("active");
  const rollbackManifestPath = data.installed.cutover.rollbackManifestPath;
  if (rollbackManifestPath === null) throw new Error("Active fixture has no cutover manifest.");
  await writeFile(join(data.runtimeRoot, "install", "ownership-manifest.json"), "{ damaged");
  await writeFile(join(data.runtimeRoot, "install", "setup.json"), "not json");

  const execution = await execFileAsync("pnpm", [
    "exec", "tsx", "src/cli/main.ts", "integration", "rollback-cutover",
    "--backup", rollbackManifestPath,
    "--home", data.homeRoot,
    "--vault", data.vaultRoot,
    "--runtime", data.runtimeRoot,
    "--json"
  ], { cwd: process.cwd(), encoding: "utf8" });
  const result = (JSON.parse(execution.stdout) as { result: Record<string, unknown> }).result;
  expect(result).toMatchObject({ state: "rolled_back" });
  expect(result.setupRecordWarning).toContain("--mode shadow");
});

async function runInstalledCli(
  arguments_: readonly string[],
  options: { readonly cwd: string; readonly env: Readonly<Record<string, string>> }
) {
  // Like the installed `memstore` wrapper: another directory, another HOME, roots from the environment.
  const environment = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !key.startsWith("MEMSTORE_")));
  return execFileAsync(join(process.cwd(), "node_modules", ".bin", "tsx"), [
    join(process.cwd(), "src", "cli", "main.ts"),
    ...arguments_
  ], { cwd: options.cwd, encoding: "utf8", env: { ...environment, ...options.env } });
}

test("integration upgrade --preview uses the request recorded at installation from any directory", async () => {
  const data = await installedFixture("shadow");
  const elsewhere = join(data.root, "elsewhere");
  await mkdir(elsewhere);
  const manifestPath = join(data.runtimeRoot, "install", "ownership-manifest.json");
  const recorded = await recordedManagedRequest(data.runtimeRoot);
  expect(recorded).toMatchObject({
    homeRoot: data.homeRoot,
    repositoryRoot: data.repositoryRoot,
    vaultRoot: data.vaultRoot,
    codexExecutable: data.codexExecutable
  });

  const wrapper = await runInstalledCli(["integration", "upgrade", "--preview", "--json"], {
    cwd: elsewhere,
    env: {
      HOME: elsewhere,
      MEMSTORE_RUNTIME_ROOT: data.runtimeRoot,
      MEMSTORE_VAULT_ROOT: data.vaultRoot
    }
  });
  expect(JSON.parse(wrapper.stdout)).toMatchObject({
    ok: true,
    result: { state: "upgrade_preview", targets: [], observedDivergedTargetLabels: [] }
  });

  // An installation from before requests were recorded recovers them from its Worker plist.
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
  delete manifest.request;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  expect(await recordedManagedRequest(data.runtimeRoot)).toEqual(recorded);
  const legacy = await runInstalledCli(["integration", "upgrade", "--preview", "--runtime", data.runtimeRoot, "--json"], {
    cwd: elsewhere,
    env: { HOME: elsewhere }
  });
  expect(JSON.parse(legacy.stdout)).toMatchObject({ ok: true, result: { state: "upgrade_preview" } });

  // Explicit values still override the recorded ones.
  await expect(previewManagedIntegrationUpgrade(managedIntegrationRequest({
    vaultRoot: data.vaultRoot,
    runtimeRoot: data.runtimeRoot,
    recorded,
    explicit: { repositoryRoot: elsewhere },
    installedAt: "2026-09-02T08:20:00.000Z"
  }))).rejects.toThrow(/diverged from its ownership manifest/u);
});

test("integration uninstall --preview lists the CLI wrapper and the Worker stop", async () => {
  const data = await installedFixture("shadow");
  const elsewhere = join(data.root, "elsewhere");
  await mkdir(elsewhere);

  const execution = await runInstalledCli(["integration", "uninstall", "--preview", "--json"], {
    cwd: elsewhere,
    env: { HOME: elsewhere, MEMSTORE_RUNTIME_ROOT: data.runtimeRoot }
  });
  const output = JSON.parse(execution.stdout) as {
    ok: boolean;
    result: {
      dryRun: boolean;
      worker: { action: string };
      targets: { label: string; path: string; action: string }[];
    };
  };

  expect(output).toMatchObject({ ok: true, result: { dryRun: true, worker: { action: "stop" } } });
  expect(output.result.targets).toContainEqual({
    label: "memstore_cli",
    path: join(data.homeRoot, ".local", "bin", "memstore"),
    action: "remove"
  });
  await expect(access(join(data.homeRoot, ".local", "bin", "memstore"))).resolves.toBeUndefined();
});
