import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import type { EmbeddingAdapter } from "../retrieval/index.js";

/** An embedding adapter served by a child process; `close()` ends the process and frees its memory. */
export interface EmbeddingProcess {
  readonly adapter: EmbeddingAdapter;
  close(): Promise<void>;
  /** Resolves when the child exits for any reason. */
  readonly exited: Promise<void>;
}

const readySchema = z.union([
  z.object({ type: z.literal("ready"), identity: z.unknown() }),
  z.object({ type: z.literal("unavailable"), reason: z.string() })
]);
const replySchema = z.object({
  id: z.number(),
  vectors: z.array(z.array(z.number())).optional(),
  error: z.string().optional()
});

async function childEntry(): Promise<{ readonly script: string; readonly execArgv: readonly string[] }> {
  const compiled = fileURLToPath(new URL("./embedder-main.js", import.meta.url));
  if (await access(compiled).then(() => true, () => false)) return { script: compiled, execArgv: [] };
  // Running from source (tsx): start the TypeScript entry through the same loader.
  return { script: fileURLToPath(new URL("./embedder-main.ts", import.meta.url)), execArgv: ["--import", "tsx"] };
}

/**
 * Starts the embedding child and waits for the model. Resolves undefined when
 * no embedding model is installed or it cannot load.
 */
export async function startEmbeddingProcess(
  runtimeRoot: string,
  options: { readonly readyTimeoutMilliseconds?: number } = {}
): Promise<EmbeddingProcess | undefined> {
  const entry = await childEntry();
  const child = spawn(process.execPath, [...entry.execArgv, entry.script, runtimeRoot], {
    stdio: ["pipe", "pipe", "ignore"],
    env: process.env
  });
  const exited = new Promise<void>((resolveExit) => {
    child.once("exit", () => { resolveExit(); });
    child.once("error", () => { resolveExit(); });
  });
  const pending = new Map<number, { resolve: (vectors: number[][]) => void; reject: (error: Error) => void }>();
  let nextId = 1;
  let ready: ((value: z.infer<typeof readySchema> | undefined) => void) | undefined;
  const readyMessage = new Promise<z.infer<typeof readySchema> | undefined>((resolveReady) => { ready = resolveReady; });

  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    let message: unknown;
    try {
      message = JSON.parse(line) as unknown;
    } catch {
      return;
    }
    if (ready !== undefined) {
      const parsed = readySchema.safeParse(message);
      ready(parsed.success ? parsed.data : undefined);
      ready = undefined;
      return;
    }
    const reply = replySchema.safeParse(message);
    if (!reply.success) return;
    const waiter = pending.get(reply.data.id);
    if (waiter === undefined) return;
    pending.delete(reply.data.id);
    if (reply.data.vectors !== undefined) waiter.resolve(reply.data.vectors);
    else waiter.reject(new Error(reply.data.error ?? "embedding_failed"));
  });
  void exited.then(() => {
    ready?.(undefined);
    ready = undefined;
    for (const waiter of pending.values()) waiter.reject(new Error("The embedding process exited."));
    pending.clear();
  });

  const timeout = setTimeout(() => {
    ready?.(undefined);
    ready = undefined;
  }, options.readyTimeoutMilliseconds ?? 120_000);
  const first = await readyMessage;
  clearTimeout(timeout);
  const close = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.stdin.end();
    const killer = setTimeout(() => { child.kill("SIGKILL"); }, 5_000);
    await exited;
    clearTimeout(killer);
  };
  if (first?.type !== "ready") {
    await close();
    return undefined;
  }

  const request = (kind: "query" | "documents" | "plain", texts: readonly string[]): Promise<number[][]> =>
    new Promise((resolveVectors, rejectVectors) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        rejectVectors(new Error("The embedding process exited."));
        return;
      }
      const id = nextId;
      nextId += 1;
      pending.set(id, { resolve: resolveVectors, reject: rejectVectors });
      child.stdin.write(`${JSON.stringify({ id, kind, texts })}\n`);
    });
  const adapter: EmbeddingAdapter = {
    identity: first.identity as EmbeddingAdapter["identity"],
    embed: (texts) => request("plain", texts),
    embedQuery: (texts) => request("query", texts),
    embedDocuments: (texts) => request("documents", texts)
  };
  return { adapter, close, exited };
}
