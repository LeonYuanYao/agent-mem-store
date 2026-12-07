import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";

import { defaultDreamingConfiguration, readDreamingConfiguration } from "../../../src/dreaming/config.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function read(section: string) {
  const root = await mkdtemp(join(tmpdir(), "memstore-dreaming-config-"));
  roots.push(root);
  await writeFile(join(root, "config.toml"), `schema_version = 1\n\n[dreaming]\n${section}\n`);
  return readDreamingConfiguration(root);
}

test("the retired fresh_days is accepted but dropped from the configuration", async () => {
  const configuration = await read("enabled = true\nfresh_days = 14");
  expect(configuration.enabled).toBe(true);
  expect(configuration).not.toHaveProperty("fresh_days");
  expect(defaultDreamingConfiguration).not.toHaveProperty("fresh_days");
});

test("an unknown key still makes the whole section fall back to defaults", async () => {
  await expect(read("enabled = true\nfresh_dayz = 14")).resolves.toMatchObject({ enabled: false });
});
