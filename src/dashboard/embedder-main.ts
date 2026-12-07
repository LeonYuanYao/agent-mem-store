// Child process that holds the embedding model for the dashboard's semantic search.
// The model runtime keeps several hundred MB of native memory even after disposal,
// so it lives here and the dashboard ends this process when search goes idle.
// Protocol: newline-delimited JSON on stdin/stdout. The first output line is
// {"type":"ready","identity":…} or {"type":"unavailable","reason":…}; each request
// {"id":n,"kind":"query"|"documents"|"plain","texts":[…]} gets {"id":n,"vectors":[…]} or {"id":n,"error":"…"}.

import { createInterface } from "node:readline";

import { loadConfiguredEmbeddingAdapter } from "../retrieval/embeddings/configured.js";

const runtimeRoot = process.argv[2];

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

let loaded: Awaited<ReturnType<typeof loadConfiguredEmbeddingAdapter>>;
try {
  loaded = await loadConfiguredEmbeddingAdapter(runtimeRoot);
} catch (error) {
  send({ type: "unavailable", reason: error instanceof Error ? error.message : "embedding_load_failed" });
  process.exit(0);
}
if (loaded === undefined) {
  send({ type: "unavailable", reason: "embedding_model_not_installed" });
  process.exit(0);
}
const adapter = loaded.adapter;
send({ type: "ready", identity: adapter.identity });

const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  if (line.trim() === "") continue;
  let id: unknown;
  try {
    const request = JSON.parse(line) as { id: unknown; kind: unknown; texts: unknown };
    id = request.id;
    if (!Array.isArray(request.texts) || !request.texts.every((text) => typeof text === "string")) {
      throw new Error("texts must be an array of strings");
    }
    const texts = request.texts;
    const vectors = request.kind === "query"
      ? await (adapter.embedQuery ?? adapter.embed)(texts)
      : request.kind === "documents"
        ? await (adapter.embedDocuments ?? adapter.embed)(texts)
        : await adapter.embed(texts);
    send({ id, vectors });
  } catch (error) {
    send({ id, error: error instanceof Error ? error.message : "embedding_failed" });
  }
}
await loaded.dispose();
process.exit(0);
