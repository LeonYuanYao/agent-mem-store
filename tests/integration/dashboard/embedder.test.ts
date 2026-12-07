import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "vitest";

import { DashboardContext } from "../../../src/dashboard/context.js";
import { startEmbeddingProcess } from "../../../src/dashboard/embedder.js";

const roots: string[] = [];
const savedModelDirectory = process.env.MEMSTORE_EMBEDDING_MODEL_DIR;

afterEach(async () => {
  if (savedModelDirectory === undefined) delete process.env.MEMSTORE_EMBEDDING_MODEL_DIR;
  else process.env.MEMSTORE_EMBEDDING_MODEL_DIR = savedModelDirectory;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("the embedding process reports no model and exits when none is installed", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-dashboard-embedder-"));
  roots.push(root);
  delete process.env.MEMSTORE_EMBEDDING_MODEL_DIR;
  await expect(startEmbeddingProcess(join(root, "runtime"))).resolves.toBeUndefined();

  // The dashboard then serves search without semantics instead of failing.
  const context = new DashboardContext({ runtimeRoot: join(root, "runtime"), vaultRoot: join(root, "vault"), webRoot: root });
  await expect(context.embedding()).resolves.toBeUndefined();
  await context.close();
});
