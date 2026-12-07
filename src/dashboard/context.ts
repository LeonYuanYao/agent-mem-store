import type { DatabaseSync } from "node:sqlite";

import type { EmbeddingAdapter } from "../retrieval/index.js";
import { openRuntimeDatabaseReadOnly } from "../runtime/database.js";
import { startEmbeddingProcess } from "./embedder.js";
import { MemoryStore } from "./store.js";

const embeddingIdleMilliseconds = 10 * 60 * 1000;

export interface DashboardContextOptions {
  readonly runtimeRoot: string;
  readonly vaultRoot: string;
  /** Directory the browser assets are served from. */
  readonly webRoot: string;
  readonly now?: () => string;
  /** Tests inject an adapter; otherwise the installed E5 model loads on first semantic search. */
  readonly embeddingAdapter?: EmbeddingAdapter | null;
  /** How long the embedding process may sit idle before it is ended; ten minutes by default. */
  readonly embeddingIdleMilliseconds?: number;
}

/**
 * Shared state for one dashboard process. Reads open short-lived read-only
 * connections; writes go through the owning operations, never through here.
 */
export class DashboardContext {
  public readonly runtimeRoot: string;
  public readonly vaultRoot: string;
  public readonly webRoot: string;
  public readonly store: MemoryStore;
  public readonly startedAt: string;
  private readonly clock: () => string;
  private embeddingPromise: Promise<EmbeddingAdapter | undefined> | undefined;
  private disposeEmbedding: (() => Promise<void>) | undefined;
  private embeddingUsedAt = 0;
  private embeddingTimer: NodeJS.Timeout | undefined;
  private readonly embeddingIdleMilliseconds: number;
  private readonly caches = new Map<string, { readonly expiresAt: number; readonly value: Promise<unknown> }>();

  public constructor(options: DashboardContextOptions) {
    this.runtimeRoot = options.runtimeRoot;
    this.vaultRoot = options.vaultRoot;
    this.webRoot = options.webRoot;
    this.clock = options.now ?? (() => new Date().toISOString());
    this.startedAt = this.clock();
    this.store = new MemoryStore(this);
    this.embeddingIdleMilliseconds = options.embeddingIdleMilliseconds ?? embeddingIdleMilliseconds;
    if (options.embeddingAdapter !== undefined) {
      this.embeddingPromise = Promise.resolve(options.embeddingAdapter ?? undefined);
    }
  }

  public now(): string {
    return this.clock();
  }

  /** Runs synchronous queries on a fresh read-only connection and closes it. */
  public async read<T>(work: (database: DatabaseSync) => T): Promise<T> {
    const database = await openRuntimeDatabaseReadOnly(this.runtimeRoot, { busyTimeoutMilliseconds: 2_000 });
    try {
      return work(database);
    } finally {
      database.close();
    }
  }

  /**
   * Memoizes an expensive computation for `ttlMilliseconds`. Call `invalidate()`
   * after a write so the next read sees it.
   */
  public cached<T>(key: string, ttlMilliseconds: number, compute: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const hit = this.caches.get(key);
    if (hit !== undefined && hit.expiresAt > now) return hit.value as Promise<T>;
    const value = compute();
    this.caches.set(key, { expiresAt: now + ttlMilliseconds, value });
    value.catch(() => {
      if (this.caches.get(key)?.value === value) this.caches.delete(key);
    });
    return value;
  }

  public invalidate(): void {
    this.caches.clear();
    this.store.invalidate();
  }

  /**
   * The installed embedding model, served by a child process that starts on first
   * use and ends after ten idle minutes, so the resident service stays small (the
   * model runtime keeps its native memory even after disposal). Undefined when no
   * model is installed.
   */
  public embedding(): Promise<EmbeddingAdapter | undefined> {
    this.embeddingUsedAt = Date.now();
    if (this.embeddingPromise === undefined) {
      const started = startEmbeddingProcess(this.runtimeRoot)
        .then((child) => {
          if (child === undefined) {
            // Nothing installed (or it failed to load): allow a later retry instead of caching the miss forever.
            setTimeout(() => {
              if (this.embeddingPromise === started) this.embeddingPromise = undefined;
            }, this.embeddingIdleMilliseconds).unref();
            return undefined;
          }
          this.disposeEmbedding = () => child.close();
          void child.exited.then(() => {
            if (this.embeddingPromise === started) {
              this.embeddingPromise = undefined;
              this.disposeEmbedding = undefined;
            }
          });
          this.scheduleEmbeddingUnload();
          const touch = () => { this.embeddingUsedAt = Date.now(); };
          const adapter: EmbeddingAdapter = {
            identity: child.adapter.identity,
            embed: (texts) => { touch(); return child.adapter.embed(texts); },
            embedQuery: (texts) => { touch(); return (child.adapter.embedQuery ?? child.adapter.embed)(texts); },
            embedDocuments: (texts) => { touch(); return (child.adapter.embedDocuments ?? child.adapter.embed)(texts); }
          };
          return adapter;
        })
        .catch(() => undefined);
      this.embeddingPromise = started;
    }
    return this.embeddingPromise;
  }

  private scheduleEmbeddingUnload(): void {
    clearTimeout(this.embeddingTimer);
    this.embeddingTimer = setTimeout(() => {
      const idle = Date.now() - this.embeddingUsedAt;
      if (idle < this.embeddingIdleMilliseconds) {
        this.scheduleEmbeddingUnload();
        return;
      }
      const dispose = this.disposeEmbedding;
      this.disposeEmbedding = undefined;
      this.embeddingPromise = undefined;
      void dispose?.().catch(() => undefined);
    }, this.embeddingIdleMilliseconds);
    this.embeddingTimer.unref();
  }

  public async close(): Promise<void> {
    clearTimeout(this.embeddingTimer);
    await this.disposeEmbedding?.();
  }
}
