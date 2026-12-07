import { createHash, randomUUID } from "node:crypto";
import { documentHeadings, isDocumentMemory } from "../memories/documents.js";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { o200kTokenizer } from "../contracts/tokenizer.js";

import { openRuntimeDatabase } from "../runtime/database.js";
import { readCanonicalRevision, type CanonicalMemory } from "../vault/index.js";
import { acknowledgeUnleasedIndexPublication } from "./index-coordinator.js";
import { basePriorityTier } from "../memories/priority.js";
import { readMemorySummaries, summaryKey, type MemorySummary } from "../quality/summaries.js";

const embeddingIdentitySchema = z.object({
  adapterVersion: z.string().min(1),
  modelIdentity: z.string().min(1),
  artifactSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  dimensions: z.number().int().positive(),
  normalization: z.literal("l2")
});
const tokenizer = o200kTokenizer;

function catalogSha256(rows: readonly Record<string, unknown>[]): string {
  const source = rows.map((row) => [
    z.string().parse(row.memory_id),
    z.string().parse(row.current_revision_id),
    z.string().parse(row.content_identity),
    z.string().parse(row.lifecycle),
    z.string().parse(row.sensitivity)
  ]);
  return createHash("sha256").update(JSON.stringify(source)).digest("hex");
}

export interface EmbeddingAdapter {
  readonly identity: z.infer<typeof embeddingIdentitySchema>;
  embed(texts: readonly string[]): Promise<readonly (readonly number[])[]>;
  embedDocuments?(texts: readonly string[]): Promise<readonly (readonly number[])[]>;
  embedQuery?(texts: readonly string[]): Promise<readonly (readonly number[])[]>;
}

export interface ActiveRetrievalIndex {
  readonly indexRevisionId: string;
  readonly documentCount: number;
  readonly semanticReady: true;
  readonly adapterIdentity: EmbeddingAdapter["identity"];
}

/**
 * Text for lexical search and the document embedding. The summary and its
 * applicability come first: the embedding model reads only the first 512 tokens,
 * and a long body would otherwise crowd out what the Memory is about (ADR-0155).
 * Repeated texts (a body equal to its compact or standard text) appear once.
 */
function searchableText(memory: CanonicalMemory): string {
  // A document's full text would match countless prompts by shared words; its card,
  // title and headings say what it is about (ADR-0156).
  if (isDocumentMemory(memory)) {
    // Until a summary exists the compact is the whole body; only a usable one belongs on the card.
    const compact = memory.representations.compact;
    const usableCompact = compact.validated && compact.sourceRevisionId === memory.revisionId &&
      tokenizer.encode(compact.text).length <= 96 ? compact.text : "";
    const card = [
      usableCompact,
      memory.applicability.summary,
      ...documentHeadings(memory.body),
      memory.primaryCategory
    ].map((item) => item.trim()).filter((item) => item.length > 0);
    return [...new Set(card)].join("\n");
  }
  const parts = [
    memory.representations.compact.text,
    memory.representations.identity?.label ?? "",
    memory.applicability.summary,
    ...memory.applicability.conditions,
    ...memory.semanticContract.claims,
    ...memory.semanticContract.conditions,
    ...memory.semanticContract.exclusions,
    ...memory.semanticContract.preservedNegations,
    memory.primaryCategory,
    ...memory.categoryTags,
    ...memory.importanceTags,
    memory.body,
    memory.representations.standard.text
  ].map((item) => item.trim()).filter((item) => item.length > 0);
  return [...new Set(parts)].join("\n");
}

function sessionOrderKey(memory: CanonicalMemory): string {
  const authorityRank = memory.authority === "human_authored" ? "0" : "1";
  const specificityRank = String(999_999 - memory.applicability.conditions.length).padStart(6, "0");
  return `${authorityRank}:${specificityRank}:${memory.memoryId}`;
}

function normalizeVector(vector: readonly number[], dimensions: number): readonly number[] {
  if (vector.length !== dimensions || vector.some((value) => !Number.isFinite(value))) {
    throw new Error("Embedding adapter returned an invalid vector.");
  }
  const magnitude = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (magnitude === 0) throw new Error("Embedding adapter returned a zero vector.");
  return vector.map((value) => value / magnitude);
}

function encodeVectors(vectors: readonly (readonly number[])[]): Uint8Array {
  const values = new Float32Array(vectors.flat());
  return new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
}

// The embedded text is part of the key: a summary or a new text layout re-embeds an unchanged revision.
function reusableVectorKey(memoryId: string, revisionId: string, contentIdentity: string, text: string): string {
  const textSha256 = createHash("sha256").update(text).digest("hex");
  return `${memoryId}\u0000${revisionId}\u0000${contentIdentity}\u0000${textSha256}`;
}

/**
 * Human-authored Memory too long to inject uses its validated summary from
 * memory_summaries as compact, in the index only; the Memory itself is unchanged.
 */
function withSummary(memory: CanonicalMemory, summaries: ReadonlyMap<string, MemorySummary>): CanonicalMemory {
  if (memory.authority !== "human_authored") return memory;
  const compact = memory.representations.compact;
  if (compact.validated && compact.sourceRevisionId === memory.revisionId && compact.text.trim() !== "" &&
    tokenizer.encode(compact.text).length <= 96) return memory;
  const summary = summaries.get(summaryKey(memory.memoryId, memory.revisionId));
  if (summary === undefined) return memory;
  return { ...memory, representations: { ...memory.representations, compact: {
    text: summary.summary, validated: true, generatorIdentity: summary.generatorIdentity,
    sourceRevisionId: memory.revisionId, renderedTokenCount: summary.renderedTokenCount
  } } };
}

async function loadReusableVectors(request: {
  readonly runtimeRoot: string;
  readonly adapterIdentity: EmbeddingAdapter["identity"];
}): Promise<ReadonlyMap<string, readonly number[]>> {
  const database = await openRuntimeDatabase(request.runtimeRoot);
  let active: Record<string, unknown> | undefined;
  let documents: readonly Record<string, unknown>[] = [];
  try {
    active = database.prepare(
      `SELECT revision.index_revision_id, revision.directory_path,
              revision.manifest_sha256, revision.adapter_version,
              revision.model_identity, revision.artifact_sha256,
              revision.dimensions, revision.normalization,
              revision.document_count
       FROM retrieval_index_revisions AS revision
       LEFT JOIN active_retrieval_index AS selected
         ON revision.index_revision_id = selected.index_revision_id AND selected.singleton = 1
       WHERE revision.state = 'complete'
       ORDER BY (selected.singleton IS NOT NULL) DESC, revision.built_at DESC
       LIMIT 1`
    ).get();
    if (active !== undefined) {
      documents = database.prepare(
        `SELECT vector_ordinal, memory_id, revision_id, content_identity, searchable_text
         FROM retrieval_documents
         WHERE index_revision_id = ?
         ORDER BY vector_ordinal`
      ).all(z.string().parse(active.index_revision_id));
    }
  } finally {
    database.close();
  }
  if (active === undefined) return new Map();
  const compatible =
    active.adapter_version === request.adapterIdentity.adapterVersion &&
    active.model_identity === request.adapterIdentity.modelIdentity &&
    active.artifact_sha256 === request.adapterIdentity.artifactSha256 &&
    active.dimensions === request.adapterIdentity.dimensions &&
    active.normalization === request.adapterIdentity.normalization;
  if (!compatible) return new Map();

  try {
    const directoryPath = z.string().parse(active.directory_path);
    const [manifestBytes, vectorBytes] = await Promise.all([
      readFile(join(directoryPath, "manifest.json")),
      readFile(join(directoryPath, "vectors.f32"))
    ]);
    if (createHash("sha256").update(manifestBytes).digest("hex") !== active.manifest_sha256) {
      return new Map();
    }
    const manifest = z.object({
      vectorSha256: z.string().regex(/^[0-9a-f]{64}$/u)
    }).loose().parse(JSON.parse(manifestBytes.toString("utf8")));
    if (createHash("sha256").update(vectorBytes).digest("hex") !== manifest.vectorSha256) {
      return new Map();
    }
    const documentCount = z.number().int().nonnegative().parse(active.document_count);
    const dimensions = request.adapterIdentity.dimensions;
    if (documents.length !== documentCount || vectorBytes.byteLength !== documentCount * dimensions * 4) {
      return new Map();
    }
    const vectors = new Map<string, readonly number[]>();
    for (const [expectedOrdinal, document] of documents.entries()) {
      const ordinal = z.number().int().nonnegative().parse(document.vector_ordinal);
      if (ordinal !== expectedOrdinal) return new Map();
      const vector = Array.from({ length: dimensions }, (_, offset) =>
        vectorBytes.readFloatLE((ordinal * dimensions + offset) * 4)
      );
      if (vector.some((value) => !Number.isFinite(value)) || vector.every((value) => value === 0)) {
        return new Map();
      }
      vectors.set(reusableVectorKey(
        z.string().parse(document.memory_id),
        z.string().parse(document.revision_id),
        z.string().parse(document.content_identity),
        z.string().parse(document.searchable_text)
      ), vector);
    }
    return vectors;
  } catch {
    return new Map();
  }
}

async function buildRetrievalIndexImpl(request: {
  readonly runtimeRoot: string;
  readonly vaultRoot: string;
  readonly adapter: EmbeddingAdapter;
  readonly builtAt: string;
  readonly publicationBatchSize: number;
  readonly onPublicationBatchCommitted?: (publishedDocumentCount: number) => Promise<void>;
}): Promise<{
  readonly state: "published";
  readonly indexRevisionId: string;
  readonly documentCount: number;
  readonly semanticReady: true;
  readonly sourceGeneration: number;
}> {
  const builtAt = z.iso.datetime().parse(request.builtAt);
  const adapterIdentity = embeddingIdentitySchema.parse(request.adapter.identity);
  const snapshotDatabase = await openRuntimeDatabase(request.runtimeRoot);
  let catalogRows: readonly Record<string, unknown>[];
  let sourceGeneration: number;
  try {
    snapshotDatabase.exec("BEGIN");
    catalogRows = snapshotDatabase.prepare(
      `SELECT memory_id, memory_ref, current_revision_id, content_identity, lifecycle, sensitivity
       FROM memory_catalog
       WHERE lifecycle = 'active' AND sensitivity IN ('normal', 'private')
       ORDER BY memory_id`
    ).all();
    sourceGeneration = z.number().int().nonnegative().parse(snapshotDatabase.prepare(
      "SELECT dirty_generation FROM retrieval_catalog_generations WHERE singleton = 1"
    ).get()?.dirty_generation);
    snapshotDatabase.exec("COMMIT");
  } catch (error) {
    snapshotDatabase.exec("ROLLBACK");
    throw error;
  } finally {
    snapshotDatabase.close();
  }
  const sourceCatalogSha256 = catalogSha256(catalogRows);
  const loadedMemories = (await Promise.all(catalogRows.map(async (row) => {
    const memoryId = z.string().parse(row.memory_id);
    const memoryRef = z.number().int().positive().parse(row.memory_ref);
    const currentRevisionId = z.string().parse(row.current_revision_id);
    const current = await readCanonicalRevision({
      runtimeRoot: request.runtimeRoot,
      vaultRoot: request.vaultRoot,
      memoryId,
      revisionId: currentRevisionId
    });
    if (
      current === undefined ||
      current.memory.lifecycle !== "active" ||
      (current.memory.memoryRef !== undefined && current.memory.memoryRef !== memoryRef) ||
      current.memory.revisionId !== currentRevisionId ||
      current.contentIdentity !== row.content_identity
    ) {
      throw new Error("Canonical catalog changed while the retrieval index was building.");
    }
    return { ...current.memory, memoryRef };
  }))).filter((memory) => memory.validity.state !== "invalid");
  const summaryDatabase = await openRuntimeDatabase(request.runtimeRoot);
  let summaries: ReadonlyMap<string, MemorySummary>;
  try {
    summaries = readMemorySummaries(summaryDatabase);
  } finally {
    summaryDatabase.close();
  }
  const memories = loadedMemories.map((memory) => withSummary(memory, summaries));
  const texts = memories.map((memory) => searchableText(memory));
  const reusableVectors = await loadReusableVectors({
    runtimeRoot: request.runtimeRoot,
    adapterIdentity
  });
  const missingOrdinals: number[] = [];
  const missingTexts: string[] = [];
  const vectors: (readonly number[] | undefined)[] = memories.map((memory, ordinal) => {
    const reusable = reusableVectors.get(reusableVectorKey(
      memory.memoryId,
      memory.revisionId,
      memory.contentIdentity,
      texts[ordinal] ?? ""
    ));
    if (reusable !== undefined) return reusable;
    missingOrdinals.push(ordinal);
    const text = texts[ordinal];
    if (text === undefined) throw new Error("Retrieval text is missing.");
    missingTexts.push(text);
    return undefined;
  });
  const rawVectors: (readonly number[])[] = [];
  const embedDocuments = (textsToEmbed: readonly string[]) =>
    request.adapter.embedDocuments?.(textsToEmbed) ?? request.adapter.embed(textsToEmbed);
  for (let offset = 0; offset < missingTexts.length; offset += 16) {
    rawVectors.push(...await embedDocuments(missingTexts.slice(offset, offset + 16)));
  }
  if (rawVectors.length !== missingTexts.length) {
    throw new Error("Embedding adapter returned the wrong vector count.");
  }
  for (const [missingIndex, rawVector] of rawVectors.entries()) {
    const ordinal = missingOrdinals[missingIndex];
    if (ordinal === undefined) throw new Error("Embedding ordinal is missing.");
    vectors[ordinal] = normalizeVector(rawVector, adapterIdentity.dimensions);
  }
  const completeVectors = vectors.map((vector) => {
    if (vector === undefined) throw new Error("Retrieval vector is missing.");
    return vector;
  });
  const documents = memories.map((memory, ordinal) => {
    const text = texts[ordinal];
    if (text === undefined) throw new Error("Retrieval text is missing.");
    const identityLabel = memory.representations.identity?.label;
    const identityTokenCount = identityLabel === undefined
      ? 0
      : tokenizer.encode(identityLabel).length;
    const compactTokenCount = tokenizer.encode(memory.representations.compact.text).length;
    const standardTokenCount = tokenizer.encode(memory.representations.standard.text).length;
    return {
      ordinal,
      memory,
      text,
      identityLabel: identityLabel ?? null,
      identityTokenCount,
      identityValidated:
        memory.representations.identity?.validated === true &&
        memory.representations.identity.sourceRevisionId === memory.revisionId &&
        identityLabel !== undefined &&
        identityLabel.trim().length > 0 &&
        identityTokenCount <= 48,
      compactTokenCount,
      compactValidated:
        memory.representations.compact.validated &&
        memory.representations.compact.sourceRevisionId === memory.revisionId &&
        memory.representations.compact.text.trim().length > 0 &&
        compactTokenCount <= 96,
      standardTokenCount,
      standardValidated:
        memory.representations.standard.validated &&
        memory.representations.standard.sourceRevisionId === memory.revisionId &&
        memory.representations.standard.text.trim().length > 0 &&
        standardTokenCount <= 192
    };
  });
  const indexRevisionId = `msindex_${randomUUID()}`;
  const indexesRoot = join(request.runtimeRoot, "indexes");
  const stagingDirectory = join(indexesRoot, `.staging-${indexRevisionId}`);
  const finalDirectory = join(indexesRoot, indexRevisionId);
  await mkdir(stagingDirectory, { recursive: true, mode: 0o700 });
  try {
    const vectorBytes = encodeVectors(completeVectors);
    const vectorSha256 = createHash("sha256").update(vectorBytes).digest("hex");
    const manifest = {
      schemaVersion: 1,
      indexRevisionId,
      builtAt,
      adapterIdentity,
      documentCount: memories.length,
      vectorSha256,
      rows: memories.map((memory, ordinal) => ({
        ordinal,
        memoryId: memory.memoryId,
        revisionId: memory.revisionId,
        contentIdentity: memory.contentIdentity
      }))
    };
    const manifestSource = `${JSON.stringify(manifest, null, 2)}\n`;
    const manifestSha256 = createHash("sha256").update(manifestSource).digest("hex");
    await Promise.all([
      writeFile(join(stagingDirectory, "vectors.f32"), vectorBytes, { mode: 0o600 }),
      writeFile(join(stagingDirectory, "manifest.json"), manifestSource, { mode: 0o600 })
    ]);
    const verifiedVectorBytes = await readFile(join(stagingDirectory, "vectors.f32"));
    if (createHash("sha256").update(verifiedVectorBytes).digest("hex") !== vectorSha256) {
      throw new Error("Vector sidecar verification failed.");
    }
    await rename(stagingDirectory, finalDirectory);

    const database = await openRuntimeDatabase(request.runtimeRoot);
    try {
      database.exec("BEGIN IMMEDIATE");
      try {
        database.prepare(
          `INSERT INTO retrieval_index_revisions(
             index_revision_id, state, built_at, selected_at, directory_path,
             manifest_sha256, adapter_version, model_identity, artifact_sha256,
             dimensions, normalization, document_count
           ) VALUES (?, 'failed', ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          indexRevisionId,
          builtAt,
          finalDirectory,
          manifestSha256,
          adapterIdentity.adapterVersion,
          adapterIdentity.modelIdentity,
          adapterIdentity.artifactSha256,
          adapterIdentity.dimensions,
          adapterIdentity.normalization,
          memories.length
        );
        database.prepare(
          `INSERT INTO retrieval_index_sources(index_revision_id, catalog_sha256)
           VALUES (?, ?)`
        ).run(indexRevisionId, sourceCatalogSha256);
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }

      const insertDocument = database.prepare(
        `INSERT INTO retrieval_documents(
           index_revision_id, vector_ordinal, memory_id, memory_ref, revision_id,
           content_identity, scope_kind, project_id, authority, sensitivity,
           lifecycle, category, base_priority_tier, session_order_key,
           importance_tags_json, startup,
           applicability_summary, applicability_conditions_json,
           validity_state, valid_from, valid_until, identity_label,
           identity_validated, identity_token_count, compact_text,
           compact_validated, compact_token_count, standard_text,
           standard_validated, standard_token_count, searchable_text, revised_at, policy_version
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const insertFtsDocument = database.prepare(
        `INSERT INTO active_fts_memories(index_revision_id, memory_id, searchable_text)
         VALUES (?, ?, ?)`
      );
      let publishedDocumentCount = 0;
      for (
        let batchStart = 0;
        batchStart < documents.length;
        batchStart += request.publicationBatchSize
      ) {
        const batch = documents.slice(
          batchStart,
          batchStart + request.publicationBatchSize
        );
        database.exec("BEGIN IMMEDIATE");
        try {
          for (const document of batch) {
            const { memory } = document;
            insertDocument.run(
              indexRevisionId,
              document.ordinal,
              memory.memoryId,
              z.number().int().positive().parse(memory.memoryRef),
              memory.revisionId,
              memory.contentIdentity,
              memory.scope.kind,
              memory.scope.kind === "project" ? memory.scope.projectId : null,
              memory.authority,
              memory.sensitivity,
              memory.primaryCategory,
              basePriorityTier(memory),
              sessionOrderKey(memory),
              JSON.stringify(memory.importanceTags),
              memory.startup,
              memory.applicability.summary,
              JSON.stringify(memory.applicability.conditions),
              memory.validity.state,
              memory.validity.validFrom ?? null,
              memory.validity.validUntil ?? null,
              document.identityLabel,
              document.identityValidated ? 1 : 0,
              document.identityTokenCount,
              memory.representations.compact.text,
              document.compactValidated ? 1 : 0,
              document.compactTokenCount,
              memory.representations.standard.text,
              document.standardValidated ? 1 : 0,
              document.standardTokenCount,
              document.text,
              memory.revisedAt,
              memory.policyVersion
            );
            insertFtsDocument.run(indexRevisionId, memory.memoryId, document.text);
          }
          database.exec("COMMIT");
        } catch (error) {
          database.exec("ROLLBACK");
          throw error;
        }
        publishedDocumentCount += batch.length;
        await request.onPublicationBatchCommitted?.(publishedDocumentCount);
      }

      database.exec("BEGIN IMMEDIATE");
      try {
        const completed = database.prepare(
          `UPDATE retrieval_index_revisions
           SET state = 'complete', selected_at = ?
           WHERE index_revision_id = ? AND state = 'failed'`
        ).run(builtAt, indexRevisionId);
        if (completed.changes !== 1) {
          throw new Error("Retrieval index revision could not be completed.");
        }
        database.prepare(
          `INSERT INTO active_retrieval_index(singleton, index_revision_id)
           VALUES (1, ?)
           ON CONFLICT(singleton) DO UPDATE SET index_revision_id = excluded.index_revision_id`
        ).run(indexRevisionId);
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    } finally {
      database.close();
    }
  } catch (error) {
    await Promise.all([
      rm(stagingDirectory, { recursive: true, force: true }),
      rm(finalDirectory, { recursive: true, force: true })
    ]);
    throw error;
  }
  return {
    state: "published",
    indexRevisionId,
    documentCount: memories.length,
    semanticReady: true,
    sourceGeneration
  };
}

export async function retrievalIndexNeedsRebuild(request: {
  readonly runtimeRoot: string;
  readonly adapter: EmbeddingAdapter;
}): Promise<boolean> {
  const identity = embeddingIdentitySchema.parse(request.adapter.identity);
  const database = await openRuntimeDatabase(request.runtimeRoot);
  try {
    const active = database.prepare(
      `SELECT revision.adapter_version, revision.model_identity,
              revision.artifact_sha256, revision.dimensions, revision.normalization,
              source.catalog_sha256
       FROM active_retrieval_index AS active
       JOIN retrieval_index_revisions AS revision
         ON revision.index_revision_id = active.index_revision_id
       JOIN retrieval_index_sources AS source
         ON source.index_revision_id = active.index_revision_id
       WHERE active.singleton = 1 AND revision.state = 'complete'`
    ).get();
    if (active === undefined) return true;
    if (
      active.adapter_version !== identity.adapterVersion ||
      active.model_identity !== identity.modelIdentity ||
      active.artifact_sha256 !== identity.artifactSha256 ||
      active.dimensions !== identity.dimensions ||
      active.normalization !== identity.normalization
    ) return true;
    const catalogRows = database.prepare(
      `SELECT memory_id, current_revision_id, content_identity, lifecycle, sensitivity
       FROM memory_catalog
       WHERE lifecycle = 'active' AND sensitivity IN ('normal', 'private')
       ORDER BY memory_id`
    ).all();
    return active.catalog_sha256 !== catalogSha256(catalogRows);
  } finally {
    database.close();
  }
}

export async function pruneRetiredRetrievalSnapshots(request: {
  readonly runtimeRoot: string;
  readonly maximumSnapshots?: number;
  readonly prunedAt: string;
}): Promise<{
  readonly selectedCount: number;
  readonly prunedCount: number;
  readonly failedCount: number;
}> {
  const maximumSnapshots = z.number().int().min(1).max(32).parse(request.maximumSnapshots ?? 8);
  const prunedAt = z.iso.datetime().parse(request.prunedAt);
  const database = await openRuntimeDatabase(request.runtimeRoot);
  let selected: readonly Record<string, unknown>[];
  try {
    selected = database.prepare(
      `SELECT revision.index_revision_id, revision.directory_path
       FROM retrieval_index_revisions AS revision
       WHERE revision.snapshot_pruned_at IS NULL
         AND revision.index_revision_id != (
           SELECT index_revision_id FROM active_retrieval_index WHERE singleton = 1
         )
       ORDER BY revision.built_at, revision.index_revision_id
       LIMIT ?`
    ).all(maximumSnapshots);
    let prunedCount = 0;
    let failedCount = 0;
    const indexRevisionIds = selected.map((row) => z.string().parse(row.index_revision_id));
    if (indexRevisionIds.length === 0) {
      return { selectedCount: 0, prunedCount: 0, failedCount: 0 };
    }
    const revisionPlaceholders = indexRevisionIds.map(() => "?").join(", ");
    try {
      database.exec("BEGIN IMMEDIATE");
      database.prepare(
        `DELETE FROM active_fts_memories WHERE index_revision_id IN (${revisionPlaceholders})`
      ).run(...indexRevisionIds);
      database.prepare(
        `DELETE FROM retrieval_documents WHERE index_revision_id IN (${revisionPlaceholders})`
      ).run(...indexRevisionIds);
      database.exec("COMMIT");
    } catch {
      database.exec("ROLLBACK");
      return {
        selectedCount: selected.length,
        prunedCount: 0,
        failedCount: selected.length
      };
    }
    for (const row of selected) {
      const indexRevisionId = z.string().parse(row.index_revision_id);
      const directoryPath = z.string().parse(row.directory_path);
      try {
        await rm(directoryPath, { recursive: true, force: true });
        const marked = database.prepare(
          `UPDATE retrieval_index_revisions
           SET snapshot_pruned_at = ?
           WHERE index_revision_id = ? AND snapshot_pruned_at IS NULL
             AND index_revision_id != (
               SELECT index_revision_id FROM active_retrieval_index WHERE singleton = 1
             )`
        ).run(prunedAt, indexRevisionId);
        if (marked.changes === 1) prunedCount += 1;
        else failedCount += 1;
      } catch {
        failedCount += 1;
      }
    }
    return { selectedCount: selected.length, prunedCount, failedCount };
  } finally {
    database.close();
  }
}

export async function buildRetrievalIndex(request: {
  readonly runtimeRoot: string;
  readonly vaultRoot: string;
  readonly adapter: EmbeddingAdapter;
  readonly builtAt: string;
  readonly publicationBatchSize?: number;
  readonly onPublicationBatchCommitted?: (publishedDocumentCount: number) => Promise<void>;
}): Promise<{
  readonly state: "published";
  readonly indexRevisionId: string;
  readonly documentCount: number;
  readonly semanticReady: true;
}> {
  const activityStartedAt = new Date().toISOString();
  const activityLeaseUntil = new Date(Date.parse(activityStartedAt) + 6 * 60 * 60 * 1000).toISOString();
  const buildId = `msindexbuild_${randomUUID()}`;
  const activityDatabase = await openRuntimeDatabase(request.runtimeRoot);
  try {
    activityDatabase.prepare(
      `INSERT INTO retrieval_index_build_activity(
         singleton, build_id, state, started_at, lease_until, completed_at
       ) VALUES (1, ?, 'building', ?, ?, NULL)
       ON CONFLICT(singleton) DO UPDATE SET
         build_id = excluded.build_id, state = 'building',
         started_at = excluded.started_at, lease_until = excluded.lease_until,
         completed_at = NULL`
    ).run(buildId, activityStartedAt, activityLeaseUntil);
  } finally {
    activityDatabase.close();
  }
  try {
    const publicationBatchSize = z.number().int().min(1).max(512).parse(
      request.publicationBatchSize ?? 64
    );
    const result = await buildRetrievalIndexImpl({
      ...request,
      publicationBatchSize
    });
    await acknowledgeUnleasedIndexPublication({
      runtimeRoot: request.runtimeRoot,
      targetGeneration: result.sourceGeneration,
      completedAt: request.builtAt
    });
    const completedAt = new Date().toISOString();
    const completionDatabase = await openRuntimeDatabase(request.runtimeRoot);
    try {
      completionDatabase.prepare(
        `UPDATE retrieval_index_build_activity
         SET state = 'complete', completed_at = ?, lease_until = ?
         WHERE singleton = 1 AND build_id = ?`
      ).run(completedAt, completedAt, buildId);
    } finally {
      completionDatabase.close();
    }
    const { sourceGeneration: _sourceGeneration, ...published } = result;
    void _sourceGeneration;
    return published;
  } catch (error) {
    const failedAt = new Date().toISOString();
    const failureDatabase = await openRuntimeDatabase(request.runtimeRoot);
    try {
      failureDatabase.prepare(
        `UPDATE retrieval_index_build_activity
         SET state = 'failed', completed_at = ?, lease_until = ?
         WHERE singleton = 1 AND build_id = ?`
      ).run(failedAt, failedAt, buildId);
    } finally {
      failureDatabase.close();
    }
    throw error;
  }
}

export async function inspectActiveRetrievalIndex(
  runtimeRoot: string
): Promise<ActiveRetrievalIndex | undefined> {
  const database = await openRuntimeDatabase(runtimeRoot);
  try {
    const row = database.prepare(
      `SELECT revision.* FROM active_retrieval_index AS active
       JOIN retrieval_index_revisions AS revision
         ON revision.index_revision_id = active.index_revision_id
       WHERE active.singleton = 1 AND revision.state = 'complete'`
    ).get();
    if (row === undefined) return undefined;
    return {
      indexRevisionId: z.string().parse(row.index_revision_id),
      documentCount: z.number().int().nonnegative().parse(row.document_count),
      semanticReady: true,
      adapterIdentity: {
        adapterVersion: z.string().parse(row.adapter_version),
        modelIdentity: z.string().parse(row.model_identity),
        artifactSha256: z.string().parse(row.artifact_sha256),
        dimensions: z.number().int().positive().parse(row.dimensions),
        normalization: z.literal("l2").parse(row.normalization)
      }
    };
  } finally {
    database.close();
  }
}
