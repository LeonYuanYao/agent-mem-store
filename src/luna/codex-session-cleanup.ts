import { lstat, readdir, readFile, realpath, rmdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { z } from "zod";

/** Default retention window for dedicated Codex model-call sessions (ADR-0207). */
export const DEFAULT_CODEX_EVAL_RETAIN_DAYS = 14;
/** Maximum float64 rounding tolerance for 19-digit nanosecond mtime values (~256 ns ULP at 1.8e18). */
const MTIME_NS_FLOAT64_TOLERANCE = 1_000;

export function defaultKabooSnapshotPath(userHome: string = homedir()): string {
  return join(userHome, ".local", "share", "kaboo", "ingest-file-snapshot.json");
}

const kabooSnapshotEntrySchema = z.looseObject({
  path: z.string().min(1).optional(),
  source: z.string().min(1),
  size: z.number().int().nonnegative(),
  mtime_ns: z.number().nonnegative(),
  sessions: z.array(z.unknown())
});

const kabooSnapshotSchema = z.looseObject({
  version: z.number().int().positive(),
  files: z.record(z.string(), z.unknown())
});

type KabooSnapshotEntry = z.infer<typeof kabooSnapshotEntrySchema>;

export interface CodexEvalCleanupSkippedCounts {
  readonly tooRecent: number;
  readonly notInSnapshot: number;
  readonly invalidSnapshotEntry: number;
  readonly sizeMismatch: number;
  readonly mtimeMismatch: number;
  readonly emptySessions: number;
  readonly snapshotOlderThanFile: number;
  readonly nonSessionFile: number;
  readonly symlink: number;
  readonly changedBeforeDelete: number;
  readonly deleteFailed: number;
}

export interface CodexEvalCleanupReport {
  readonly state: "ok" | "skipped_user_codex_home" | "missing_codex_home" | "snapshot_unavailable";
  readonly apply: boolean;
  readonly codexHome: string;
  readonly sessionsDir: string;
  readonly snapshotPath: string;
  readonly retainDays: number;
  readonly cutoffIso: string;
  readonly scannedFiles: number;
  readonly scannedBytes: number;
  readonly eligibleFiles: number;
  readonly eligibleBytes: number;
  readonly oldestEligibleAt?: string;
  readonly newestEligibleAt?: string;
  readonly deletedFiles: number;
  readonly deletedBytes: number;
  readonly prunedEmptyDirs: number;
  readonly unmanagedStateBytes: number;
  readonly skipped: CodexEvalCleanupSkippedCounts;
}

export interface PruneCodexEvalSessionsOptions {
  readonly codexHome: string;
  readonly snapshotPath?: string;
  readonly userHome?: string;
  readonly retainDays?: number;
  readonly apply?: boolean;
  readonly now?: Date;
}

async function resolveRealOrAbsolute(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

function isInsideDirectory(candidateRealPath: string, rootRealPath: string): boolean {
  const prefix = rootRealPath.endsWith(sep) ? rootRealPath : `${rootRealPath}${sep}`;
  return candidateRealPath.startsWith(prefix);
}

async function measureUnmanagedStateBytes(codexHomeReal: string): Promise<number> {
  let bytes = 0;
  try {
    for (const entry of await readdir(codexHomeReal, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (!/^(state|thread_history)_.*\.sqlite(?:-(?:wal|shm))?$/u.test(entry.name)) continue;
      const stat = await lstat(join(codexHomeReal, entry.name)).catch(() => undefined);
      if (stat?.isFile() === true) bytes += stat.size;
    }
  } catch {
    return 0;
  }
  return bytes;
}

function lookupSnapshotEntry(
  files: Readonly<Record<string, unknown>>,
  filePath: string,
  realFilePath: string
): unknown {
  if (Object.prototype.hasOwnProperty.call(files, filePath)) return files[filePath];
  if (realFilePath !== filePath && Object.prototype.hasOwnProperty.call(files, realFilePath)) {
    return files[realFilePath];
  }
  return undefined;
}

function matchesFinalFileState(
  entry: KabooSnapshotEntry,
  size: number,
  mtimeNs: bigint
): "ok" | "size_mismatch" | "mtime_mismatch" | "empty_sessions" {
  if (entry.source !== "codex") return "empty_sessions";
  if (entry.size !== size) return "size_mismatch";
  if (Math.abs(Number(mtimeNs) - entry.mtime_ns) > MTIME_NS_FLOAT64_TOLERANCE) return "mtime_mismatch";
  if (entry.sessions.length === 0) return "empty_sessions";
  return "ok";
}

function emptySkipped(): {
  tooRecent: number;
  notInSnapshot: number;
  invalidSnapshotEntry: number;
  sizeMismatch: number;
  mtimeMismatch: number;
  emptySessions: number;
  snapshotOlderThanFile: number;
  nonSessionFile: number;
  symlink: number;
  changedBeforeDelete: number;
  deleteFailed: number;
} {
  return {
    tooRecent: 0,
    notInSnapshot: 0,
    invalidSnapshotEntry: 0,
    sizeMismatch: 0,
    mtimeMismatch: 0,
    emptySessions: 0,
    snapshotOlderThanFile: 0,
    nonSessionFile: 0,
    symlink: 0,
    changedBeforeDelete: 0,
    deleteFailed: 0
  };
}

/**
 * Safely previews or deletes old `.jsonl` rollout files inside a dedicated Codex home's
 * `sessions/` directory only after verifying they are recorded at their exact final size
 * and mtime in kaboo's `ingest-file-snapshot.json` (ADR-0189, ADR-0207).
 *
 * Refuses the user's own `~/.codex`, refuses missing or unreadable kaboo snapshots, never
 * moves or renames files, never follows symlinks, and never touches auth/config/SQLite files.
 */
export async function pruneCodexEvalSessions(
  options: PruneCodexEvalSessionsOptions
): Promise<CodexEvalCleanupReport> {
  const userHome = options.userHome ?? homedir();
  const retainDays = options.retainDays ?? DEFAULT_CODEX_EVAL_RETAIN_DAYS;
  if (!Number.isFinite(retainDays) || retainDays < 1) {
    throw new Error(`retainDays must be at least 1; received ${String(retainDays)}.`);
  }
  const apply = options.apply ?? false;
  const nowMs = (options.now ?? new Date()).getTime();
  const cutoffMs = nowMs - retainDays * 86_400_000;
  const cutoffIso = new Date(cutoffMs).toISOString();
  const codexHome = resolve(options.codexHome.replace(/^~(?=\/|$)/u, userHome));
  const sessionsDir = join(codexHome, "sessions");
  const snapshotPath = resolve((options.snapshotPath ?? defaultKabooSnapshotPath(userHome)).replace(/^~(?=\/|$)/u, userHome));
  const skipped = emptySkipped();

  const baseReport = (
    state: CodexEvalCleanupReport["state"],
    unmanagedStateBytes = 0
  ): CodexEvalCleanupReport => ({
    state,
    apply,
    codexHome,
    sessionsDir,
    snapshotPath,
    retainDays,
    cutoffIso,
    scannedFiles: 0,
    scannedBytes: 0,
    eligibleFiles: 0,
    eligibleBytes: 0,
    deletedFiles: 0,
    deletedBytes: 0,
    prunedEmptyDirs: 0,
    unmanagedStateBytes,
    skipped
  });

  const userCodexReal = await resolveRealOrAbsolute(join(userHome, ".codex"));
  const codexHomeReal = await resolveRealOrAbsolute(codexHome);
  if (codexHomeReal === userCodexReal) {
    return baseReport("skipped_user_codex_home");
  }
  const codexHomeStat = await lstat(codexHome).catch(() => undefined);
  if (codexHomeStat === undefined || !codexHomeStat.isDirectory()) {
    return baseReport("missing_codex_home");
  }
  const unmanagedStateBytes = await measureUnmanagedStateBytes(codexHomeReal);

  // Load and validate kaboo's snapshot before touching anything.
  const snapshotStat = await lstat(snapshotPath).catch(() => undefined);
  if (snapshotStat === undefined || !snapshotStat.isFile()) {
    return baseReport("snapshot_unavailable", unmanagedStateBytes);
  }
  let snapshotFiles: Readonly<Record<string, unknown>>;
  try {
    const parsed = kabooSnapshotSchema.parse(JSON.parse(await readFile(snapshotPath, "utf8")));
    snapshotFiles = parsed.files;
  } catch {
    return baseReport("snapshot_unavailable", unmanagedStateBytes);
  }

  const sessionsStat = await lstat(sessionsDir).catch(() => undefined);
  if (sessionsStat === undefined || !sessionsStat.isDirectory() || sessionsStat.isSymbolicLink()) {
    return baseReport("ok", unmanagedStateBytes);
  }
  const sessionsReal = await realpath(sessionsDir);
  if (!isInsideDirectory(sessionsReal, codexHomeReal)) {
    return baseReport("ok", unmanagedStateBytes);
  }

  let scannedFiles = 0;
  let scannedBytes = 0;
  const eligible: {
    readonly path: string;
    readonly size: number;
    readonly mtimeMs: number;
    readonly entry: KabooSnapshotEntry;
  }[] = [];
  const subdirs: string[] = [];

  const walk = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const dirent of entries) {
      const fullPath = join(directory, dirent.name);
      if (dirent.isSymbolicLink()) {
        skipped.symlink += 1;
        continue;
      }
      if (dirent.isDirectory()) {
        subdirs.push(fullPath);
        await walk(fullPath);
        continue;
      }
      if (!dirent.isFile()) continue;
      if (!dirent.name.endsWith(".jsonl")) {
        skipped.nonSessionFile += 1;
        continue;
      }
      const stat = await lstat(fullPath, { bigint: true }).catch(() => undefined);
      if (stat === undefined || !stat.isFile() || stat.isSymbolicLink()) {
        skipped.symlink += 1;
        continue;
      }
      const fileSize = Number(stat.size);
      const fileMtimeMs = Number(stat.mtimeMs);
      scannedFiles += 1;
      scannedBytes += fileSize;

      const realFilePath = await realpath(fullPath).catch(() => undefined);
      if (realFilePath === undefined || !isInsideDirectory(realFilePath, sessionsReal)) {
        skipped.symlink += 1;
        continue;
      }
      if (fileMtimeMs > cutoffMs) {
        skipped.tooRecent += 1;
        continue;
      }
      if (snapshotStat.mtimeMs < fileMtimeMs) {
        skipped.snapshotOlderThanFile += 1;
        continue;
      }
      const rawEntry = lookupSnapshotEntry(snapshotFiles, fullPath, realFilePath);
      if (rawEntry === undefined) {
        skipped.notInSnapshot += 1;
        continue;
      }
      const parsedEntry = kabooSnapshotEntrySchema.safeParse(rawEntry);
      if (!parsedEntry.success) {
        skipped.invalidSnapshotEntry += 1;
        continue;
      }
      const match = matchesFinalFileState(parsedEntry.data, fileSize, stat.mtimeNs);
      if (match === "size_mismatch") {
        skipped.sizeMismatch += 1;
        continue;
      }
      if (match === "mtime_mismatch") {
        skipped.mtimeMismatch += 1;
        continue;
      }
      if (match === "empty_sessions") {
        skipped.emptySessions += 1;
        continue;
      }
      eligible.push({ path: fullPath, size: fileSize, mtimeMs: fileMtimeMs, entry: parsedEntry.data });
    }
  };

  await walk(sessionsDir);

  let eligibleBytes = 0;
  let oldestEligibleMs = Number.POSITIVE_INFINITY;
  let newestEligibleMs = Number.NEGATIVE_INFINITY;
  for (const item of eligible) {
    eligibleBytes += item.size;
    if (item.mtimeMs < oldestEligibleMs) oldestEligibleMs = item.mtimeMs;
    if (item.mtimeMs > newestEligibleMs) newestEligibleMs = item.mtimeMs;
  }

  let deletedFiles = 0;
  let deletedBytes = 0;
  let prunedEmptyDirs = 0;

  if (apply) {
    for (const item of eligible) {
      // TOCTOU protection: re-verify size, mtime and type right before unlinking.
      const fresh = await lstat(item.path, { bigint: true }).catch(() => undefined);
      if (
        fresh === undefined ||
        !fresh.isFile() ||
        fresh.isSymbolicLink() ||
        Number(fresh.mtimeMs) > cutoffMs ||
        matchesFinalFileState(item.entry, Number(fresh.size), fresh.mtimeNs) !== "ok"
      ) {
        skipped.changedBeforeDelete += 1;
        continue;
      }
      try {
        await unlink(item.path);
        deletedFiles += 1;
        deletedBytes += item.size;
      } catch {
        skipped.deleteFailed += 1;
      }
    }
    // Prune empty date directories bottom-up, never removing sessionsDir itself.
    subdirs.sort((left, right) => right.length - left.length);
    for (const dir of subdirs) {
      const remaining = await readdir(dir).catch(() => undefined);
      if (remaining !== undefined && remaining.length === 0) {
        try {
          await rmdir(dir);
          prunedEmptyDirs += 1;
        } catch {
          // Concurrent write or non-empty race; ignore safely.
        }
      }
    }
  }

  return {
    state: "ok",
    apply,
    codexHome,
    sessionsDir,
    snapshotPath,
    retainDays,
    cutoffIso,
    scannedFiles,
    scannedBytes,
    eligibleFiles: eligible.length,
    eligibleBytes,
    ...(eligible.length > 0
      ? {
          oldestEligibleAt: new Date(oldestEligibleMs).toISOString(),
          newestEligibleAt: new Date(newestEligibleMs).toISOString()
        }
      : {}),
    deletedFiles,
    deletedBytes,
    prunedEmptyDirs,
    unmanagedStateBytes,
    skipped
  };
}
