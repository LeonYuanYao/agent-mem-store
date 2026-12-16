import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";

import { initializeMemStore } from "../../../src/operations/initialize.js";
import { inspectDoctor } from "../../../src/operations/maintenance.js";
import { loadConfiguration } from "../../../src/configuration/index.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function installation() {
  const root = await mkdtemp(join(tmpdir(), "memstore-doctor-runtime-config-"));
  roots.push(root);
  const runtimeRoot = join(root, "runtime");
  const vaultRoot = join(root, "vault");
  await initializeMemStore({ runtimeRoot, vaultRoot, preview: false });
  const configPath = join(runtimeRoot, "config.toml");
  const runtimeConfig = async () => (await inspectDoctor({ runtimeRoot, vaultRoot, deep: false })).checks.find((check) => check.name === "runtime_config");
  return { configPath, runtimeConfig, inspect: () => inspectDoctor({ runtimeRoot, vaultRoot, deep: false }) };
}

test("valid or absent [dreaming], [jev], [adapters] and [projects] pass", async () => {
  const { configPath, runtimeConfig } = await installation();
  await expect(runtimeConfig()).resolves.toMatchObject({ state: "ok" });
  await appendFile(configPath, "\n[dreaming]\nenabled = true\nfresh_days = 7\ncodex_home = \"~/.codex-eval\"\n\n[jev]\nenabled = true\nthreshold = 0.6\n");
  await expect(runtimeConfig()).resolves.toMatchObject({ state: "ok", detail: expect.stringContaining("[dreaming], [jev], [adapters], [projects] valid") as unknown });
});

test("a typo or bad value in [dreaming], [jev] or [adapters] is a warning naming the section and key", async () => {
  const { configPath, runtimeConfig, inspect } = await installation();
  const source = await readFile(configPath, "utf8");
  await writeFile(configPath, `${source.replace(/^subagents_enabled = false$/mu, "subagent_enabled = false")}
[dreaming]
enabled = true
fresh_dayz = 7
hour = 24

[jev]
enabled = true
threshold = 1.5
`);
  const check = await runtimeConfig();
  expect(check).toMatchObject({ state: "warning", recoveryCondition: expect.stringContaining("[dreaming], [jev], [adapters] and [projects]") as unknown });
  expect(check?.detail).toMatch(/^\[dreaming\] is invalid \([^)]*\); the whole section falls back to its defaults, so dreaming is off\./u);
  expect(check?.detail).toContain("[dreaming].fresh_dayz: unknown key");
  expect(check?.detail).toContain("[dreaming].hour: Too big: expected number to be <=23");
  expect(check?.detail).toMatch(/\[jev\] is invalid \(\[jev\]\.threshold: Too big[^)]*\); [^.]*Jev filtering is skipped/u);
  expect(check?.detail).toContain("[adapters] is invalid ([adapters].subagent_enabled: unknown key); unknown keys are ignored");
  expect((await inspect()).state).toBe("degraded");
});

test("an out-of-range SessionStart item limit is reported and does not break the machine configuration", async () => {
  const { configPath, runtimeConfig } = await installation();
  const source = await readFile(configPath, "utf8");
  await writeFile(configPath, source.replace(/^subagents_enabled = false$/mu, "subagents_enabled = false\nsession_start_item_limit = 20"));
  const check = await runtimeConfig();
  expect(check?.detail).toContain("[adapters].session_start_item_limit: Too big");
  expect(check?.detail).toContain("an invalid session_start_item_limit turns SessionStart injection off");
  const runtimeRoot = join(configPath, "..");
  const configuration = await loadConfiguration({ runtimeRoot, vaultRoot: join(runtimeRoot, "..", "vault") });
  expect(configuration).toHaveProperty("machine");
  expect(configuration).not.toHaveProperty("recovery");
});

test("config.toml that is not TOML is a warning that reports only the position", async () => {
  const { configPath, runtimeConfig } = await installation();
  await appendFile(configPath, "\n[dreaming]\nmodel = \"unterminated secret-value\n");
  const check = await runtimeConfig();
  expect(check).toMatchObject({ state: "warning", detail: expect.stringMatching(/^config\.toml cannot be read or parsed \(line \d+, column \d+\)/u) as unknown });
  expect(check?.detail).not.toContain("secret-value");
});
