import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { inspectStandaloneCanonicalFile, type CanonicalMemory } from "../vault/index.js";
import type { DashboardContext } from "./context.js";
import { HttpError } from "./http.js";

/** One Memory as the dashboard shows it: catalog facts plus the parsed canonical file. */
export interface MemoryRecord {
  readonly id: string;
  readonly ref: number | null;
  /** Portable reference such as `M:123`; falls back to the canonical ID when no ref exists. */
  readonly label: string;
  readonly path: string;
  readonly scope: { readonly kind: "project" | "global"; readonly projectId: string | null };
  readonly authority: "human_authored" | "agent_derived";
  readonly sensitivity: "normal" | "private";
  readonly lifecycle: "active" | "archived" | "tombstone";
  readonly revisionId: string;
  readonly revisedAt: string;
  /** Undefined when the canonical file is missing or unreadable; see `parseError`. */
  readonly memory?: CanonicalMemory;
  readonly parseError?: string;
}

const catalogRowSchema = z.object({
  memory_id: z.string(),
  memory_ref: z.number().int().nullable(),
  canonical_path: z.string(),
  scope_kind: z.enum(["project", "global"]),
  project_id: z.string().nullable(),
  authority: z.enum(["human_authored", "agent_derived"]),
  sensitivity: z.enum(["normal", "private"]),
  lifecycle: z.enum(["active", "archived", "tombstone"]),
  current_revision_id: z.string(),
  revised_at: z.string()
});

interface CachedFile {
  readonly mtimeMs: number;
  readonly size: number;
  readonly memory?: CanonicalMemory;
  readonly parseError?: string;
}

export interface ProjectRecord {
  readonly id: string;
  readonly name: string;
  readonly createdAt: string;
  readonly lastUsedAt: string;
  readonly roots: readonly { readonly path: string; readonly kind: string; readonly lastUsedAt: string }[];
}

export interface InjectionStat {
  readonly count: number;
  readonly lastAt: string;
}

/**
 * Reads every catalogued Memory with its canonical file. Files are re-parsed
 * only when their size or modification time changes, so listing stays cheap.
 */
export class MemoryStore {
  private readonly files = new Map<string, CachedFile>();
  private pending: Promise<readonly MemoryRecord[]> | undefined;
  private snapshot: { readonly at: number; readonly records: readonly MemoryRecord[] } | undefined;
  private generation = 0;

  public constructor(private readonly context: DashboardContext) {}

  /** Forgets loaded records; a load already running when this is called is not reused. */
  public invalidate(): void {
    this.snapshot = undefined;
    this.pending = undefined;
    this.generation += 1;
  }

  /** All catalogued Memories, newest reference first. Results are reused for two seconds. */
  public all(): Promise<readonly MemoryRecord[]> {
    if (this.snapshot !== undefined && Date.now() - this.snapshot.at < 2_000) {
      return Promise.resolve(this.snapshot.records);
    }
    if (this.pending === undefined) {
      const generation = this.generation;
      const loading: Promise<readonly MemoryRecord[]> = this.load().then((records) => {
        // A write landed while loading: these records may predate it, so do not keep them.
        if (generation === this.generation) this.snapshot = { at: Date.now(), records };
        return records;
      }).finally(() => {
        if (this.pending === loading) this.pending = undefined;
      });
      this.pending = loading;
    }
    return this.pending;
  }

  /** Finds one Memory by `M:123`, `123` or its canonical `msmem_` ID; throws 404 when absent. */
  public async get(reference: string): Promise<MemoryRecord> {
    const records = await this.all();
    const trimmed = reference.trim();
    const portable = /^(?:M:)?([1-9][0-9]*)$/u.exec(trimmed);
    const found = portable === null
      ? records.find((record) => record.id === trimmed)
      : records.find((record) => record.ref === Number.parseInt(portable[1] ?? "", 10));
    if (found === undefined) {
      throw new HttpError(404, "memory_not_found", `Memory ${trimmed} is not in the catalog.`);
    }
    return found;
  }

  /** Registered Projects keyed by ID, with their root directories. */
  public projects(): Promise<ReadonlyMap<string, ProjectRecord>> {
    return this.context.cached("store.projects", 10_000, () => this.context.read((database) => {
      const roots = new Map<string, { path: string; kind: string; lastUsedAt: string }[]>();
      for (const row of database.prepare(
        "SELECT canonical_root, project_id, root_kind, last_used_at FROM project_roots ORDER BY last_used_at DESC"
      ).all()) {
        const projectId = String(row.project_id);
        const rootPath = String(row.canonical_root);
        // Reflect live disk reality for existing directories; preserve recorded kind for absent/fixture paths.
        const liveKind = existsSync(rootPath)
          ? (existsSync(join(rootPath, ".git")) ? "git" : "non_git")
          : String(row.root_kind);
        const list = roots.get(projectId) ?? [];
        list.push({ path: rootPath, kind: liveKind, lastUsedAt: String(row.last_used_at) });
        roots.set(projectId, list);
      }
      const projects = new Map<string, ProjectRecord>();
      for (const row of database.prepare(
        "SELECT project_id, display_name, created_at, last_used_at FROM projects"
      ).all()) {
        const id = String(row.project_id);
        projects.set(id, {
          id,
          name: String(row.display_name),
          createdAt: String(row.created_at),
          lastUsedAt: String(row.last_used_at),
          roots: roots.get(id) ?? []
        });
      }
      return projects;
    }));
  }

  /** Display name for a scope: the Project name, or 全局 for Global. */
  public async scopeName(scope: MemoryRecord["scope"]): Promise<string> {
    if (scope.kind === "global" || scope.projectId === null) return "全局";
    return (await this.projects()).get(scope.projectId)?.name ?? scope.projectId;
  }

  /**
   * How often each Memory was injected automatically (user prompts and session
   * starts, outcome `selected`) within the receipts the Runtime still keeps.
   */
  public injectionStats(): Promise<ReadonlyMap<string, InjectionStat>> {
    return this.context.cached("store.injectionStats", 60_000, () => this.context.read((database) => {
      const stats = new Map<string, InjectionStat>();
      for (const row of database.prepare(
        `SELECT item.memory_id AS memory_id, COUNT(*) AS count, MAX(receipt.created_at) AS last_at
         FROM retrieval_receipt_items AS item
         JOIN retrieval_receipts AS receipt ON receipt.receipt_id = item.receipt_id
         WHERE item.outcome = 'selected' AND receipt.caller_kind IN ('user_prompt', 'session_start')
         GROUP BY item.memory_id`
      ).all()) {
        stats.set(String(row.memory_id), { count: Number(row.count), lastAt: String(row.last_at) });
      }
      return stats;
    }));
  }

  private async load(): Promise<readonly MemoryRecord[]> {
    const rows = await this.context.read((database) => database.prepare(
      `SELECT memory_id, memory_ref, canonical_path, scope_kind, project_id, authority,
              sensitivity, lifecycle, current_revision_id, revised_at
       FROM memory_catalog ORDER BY memory_ref DESC, memory_id`
    ).all().map((row) => catalogRowSchema.parse(row)));
    const seen = new Set<string>();
    const records = await mapWithLimit(rows, 32, async (row) => {
      seen.add(row.canonical_path);
      const file = await this.readFile(row.canonical_path);
      const record: MemoryRecord = {
        id: row.memory_id,
        ref: row.memory_ref,
        label: row.memory_ref === null ? row.memory_id : `M:${String(row.memory_ref)}`,
        path: row.canonical_path,
        scope: { kind: row.scope_kind, projectId: row.project_id },
        authority: row.authority,
        sensitivity: row.sensitivity,
        lifecycle: row.lifecycle,
        revisionId: row.current_revision_id,
        revisedAt: row.revised_at,
        ...(file.memory === undefined ? {} : { memory: file.memory }),
        ...(file.parseError === undefined ? {} : { parseError: file.parseError })
      };
      return record;
    });
    for (const path of this.files.keys()) {
      if (!seen.has(path)) this.files.delete(path);
    }
    return records;
  }

  private async readFile(path: string): Promise<CachedFile> {
    let metadata;
    try {
      metadata = await stat(path);
    } catch {
      const missing = { mtimeMs: -1, size: -1, parseError: "canonical_file_missing" };
      this.files.set(path, missing);
      return missing;
    }
    const cached = this.files.get(path);
    if (cached?.mtimeMs === metadata.mtimeMs && cached.size === metadata.size) return cached;
    let entry: CachedFile;
    try {
      const { memory } = await inspectStandaloneCanonicalFile(path);
      entry = { mtimeMs: metadata.mtimeMs, size: metadata.size, memory };
    } catch (error) {
      entry = {
        mtimeMs: metadata.mtimeMs,
        size: metadata.size,
        parseError: error instanceof Error ? error.message.slice(0, 200) : "canonical_file_invalid"
      };
    }
    this.files.set(path, entry);
    return entry;
  }
}

async function mapWithLimit<Input, Output>(
  inputs: readonly Input[],
  limit: number,
  work: (input: Input) => Promise<Output>
): Promise<Output[]> {
  const results = new Array<Output>(inputs.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, inputs.length) }, async () => {
    while (next < inputs.length) {
      const index = next;
      next += 1;
      const input = inputs[index] as Input;
      results[index] = await work(input);
    }
  });
  await Promise.all(workers);
  return results;
}
