import { spawnSync } from "node:child_process";
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";

import { resolveDreamingCodexHome } from "../../src/dreaming/config.js";
import { initializeMemStore } from "../../src/operations/initialize.js";
import { writeCanonicalMemory } from "../../src/vault/index.js";
import { makeCanonicalMemory } from "../helpers/canonical-memory.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("[dreaming].codex_home wins over MEMSTORE_LUNA_CODEX_HOME; absent, the variable and then ~/.codex apply", () => {
  const home = "/Users/example";
  expect(resolveDreamingCodexHome({ codex_home: "~/.codex-eval" }, { MEMSTORE_LUNA_CODEX_HOME: "/luna" }, home)).toBe("/Users/example/.codex-eval");
  expect(resolveDreamingCodexHome({ codex_home: "/dream" }, {}, home)).toBe("/dream");
  expect(resolveDreamingCodexHome({}, { MEMSTORE_LUNA_CODEX_HOME: "/luna" }, home)).toBe("/luna");
  expect(resolveDreamingCodexHome({}, {}, home)).toBe("/Users/example/.codex");
});

/**
 * Runs `memstore instructions --refresh` the way an installed machine would: the Worker environment
 * carries MEMSTORE_LUNA_CODEX_HOME, and a fake `codex` records the CODEX_HOME each call gets.
 */
async function refreshCodexHomes(dreamingCodexHome: string | undefined): Promise<{ readonly root: string; readonly homes: string[] }> {
  const root = await mkdtemp(join(tmpdir(), "memstore-dream-codex-home-"));
  roots.push(root);
  const runtimeRoot = join(root, "runtime");
  const vaultRoot = join(root, "vault");
  await initializeMemStore({ runtimeRoot, vaultRoot, preview: false });
  await writeCanonicalMemory({ vaultRoot, runtimeRoot, actor: "human", memory: makeCanonicalMemory({
    memoryId: "msmem_123e4567-e89b-42d3-a456-426614177101", revisionId: "msrev_123e4567-e89b-42d3-a456-426614177111",
    body: "Reply in Chinese by default.", scope: { kind: "global" } }) });
  const instructions = join(root, "AGENTS.md");
  await writeFile(instructions, "# Global\n");
  await appendFile(join(runtimeRoot, "config.toml"), [
    "", "[dreaming]", `host_instruction_files = [${JSON.stringify(instructions)}]`,
    ...(dreamingCodexHome === undefined ? [] : [`codex_home = ${JSON.stringify(dreamingCodexHome)}`]), ""
  ].join("\n"));
  const log = join(root, "codex-homes.log");
  const fake = join(root, "bin", "codex");
  await mkdir(join(root, "bin"));
  await writeFile(fake, [
    "#!/bin/sh",
    "out=''; prev=''",
    "for a in \"$@\"; do [ \"$prev\" = -o ] && out=\"$a\"; prev=\"$a\"; done",
    `echo "$CODEX_HOME" >> '${log}'`,
    "echo '{\"results\":[]}' > \"$out\""
  ].join("\n"));
  await chmod(fake, 0o755);
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("MEMSTORE_")));
  const result = spawnSync(process.execPath, ["--import", "tsx", "src/cli/main.ts", "instructions", "--refresh",
    "--runtime", runtimeRoot, "--vault", vaultRoot, "--json"], {
    env: { ...environment, HOME: join(root, "home"), MEMSTORE_LUNA_CODEX_HOME: join(root, "luna-home"), MEMSTORE_CODEX_EXECUTABLE: fake },
    encoding: "utf8", timeout: 30_000
  });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, result: { outcome: "judged" } });
  return { root, homes: (await readFile(log, "utf8")).trim().split("\n") };
}

test("an installed Worker's dream model uses the codex_home written in [dreaming]", async () => {
  const configured = await mkdtemp(join(tmpdir(), "memstore-dream-home-"));
  roots.push(configured);
  const { homes } = await refreshCodexHomes(configured);
  expect(homes).toEqual([configured]);
});

test("without [dreaming].codex_home the dream model uses MEMSTORE_LUNA_CODEX_HOME", async () => {
  const { root, homes } = await refreshCodexHomes(undefined);
  expect(homes).toEqual([join(root, "luna-home")]);
});
