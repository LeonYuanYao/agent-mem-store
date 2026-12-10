import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { z } from "zod";

/**
 * The active retrieval index's embedding vectors, read without changing anything. Shared by the
 * dashboard (the star map's layout and the 3D palace's relationships, ADR-0199) and the weekly
 * merge suggestions (ADR-0200), which group Memories by the same vectors.
 */

export interface ActiveIndex {
  readonly indexRevisionId: string;
  readonly directoryPath: string;
  readonly dimensions: number;
  /** Every document of the revision, in vector order. */
  readonly documents: readonly { readonly memoryId: string; readonly vectorOrdinal: number }[];
}

const activeIndexSchema = z.object({
  index_revision_id: z.string(),
  directory_path: z.string(),
  dimensions: z.number().int().positive()
});

const documentRowSchema = z.object({
  memory_id: z.string(),
  vector_ordinal: z.number().int().nonnegative()
});

/** The complete active index revision and its documents; undefined before the first build. */
export function readActiveIndex(database: DatabaseSync): ActiveIndex | undefined {
  const active = database.prepare(
    `SELECT revision.index_revision_id, revision.directory_path, revision.dimensions
     FROM active_retrieval_index AS active
     JOIN retrieval_index_revisions AS revision ON revision.index_revision_id = active.index_revision_id
     WHERE active.singleton = 1 AND revision.state = 'complete'`
  ).get();
  if (active === undefined) return undefined;
  const parsed = activeIndexSchema.parse(active);
  const documents = database.prepare(
    "SELECT memory_id, vector_ordinal FROM retrieval_documents WHERE index_revision_id = ? ORDER BY vector_ordinal"
  ).all(parsed.index_revision_id).map((row) => documentRowSchema.parse(row));
  return {
    indexRevisionId: parsed.index_revision_id,
    directoryPath: parsed.directory_path,
    dimensions: parsed.dimensions,
    documents: documents.map((document) => ({ memoryId: document.memory_id, vectorOrdinal: document.vector_ordinal }))
  };
}

/**
 * The vectors of `documents`, row-major (`documents.length` × `dimensions`). Throws when the
 * vector file is missing or shorter than the documents claim.
 */
export async function readVectors(
  index: ActiveIndex,
  documents: readonly { readonly vectorOrdinal: number }[]
): Promise<Float64Array> {
  const bytes = await readFile(join(index.directoryPath, "vectors.f32"));
  const dimensions = index.dimensions;
  const vectors = new Float64Array(documents.length * dimensions);
  documents.forEach((document, row) => {
    const offset = document.vectorOrdinal * dimensions * 4;
    if (offset + dimensions * 4 > bytes.byteLength) throw new Error("Vector file is shorter than the index documents.");
    for (let column = 0; column < dimensions; column += 1) {
      vectors[row * dimensions + column] = bytes.readFloatLE(offset + column * 4);
    }
  });
  return vectors;
}

/** A cache key for results that depend only on one index revision and the set of Memories used. */
export function vectorSetKey(indexRevisionId: string, memoryIds: readonly string[]): string {
  return `${indexRevisionId}:${createHash("sha256").update(memoryIds.join("\n")).digest("hex")}`;
}
