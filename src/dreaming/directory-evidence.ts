import { spawn } from "node:child_process";
import { access, open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, join, posix, relative, resolve, sep } from "node:path";

import { classifyLocalSensitivity } from "../contracts/sensitivity.js";
import { isCatchAllRoot } from "./tier.js";

/**
 * Read-only filesystem evidence utilities for plain (non-Git) Project roots
 * (ADR-0209). Enforces root admission guards, `.git`/`pyvenv.cfg` pruning,
 * symlink containment, hidden-directory file-type limits, three-layer secret
 * filtering and bounded POSIX ERE matching.
 */

export const maxWalkDepth = 8;
export const maxWalkFiles = 5_000;
export const maxWalkBytes = 32 * 1024 * 1024;
export const maxFileBytes = 512 * 1024;
export const grepBudgetMilliseconds = 3_000;
const grepBatchSize = 200;

export const plainExcludedDirectories = new Set([
  ".git", "node_modules", "tmp", "dist", "build", "out", "coverage",
  "__pycache__", "venv", ".worktrees", "target", "site-packages", "logs", "log", "_MemStore"
]);

/** Allowed hidden directories and the exact file extensions readable inside each. */
const allowedHiddenDirExtensions: Readonly<Record<string, ReadonlySet<string>>> = {
  ".claude": new Set([".md"]),
  ".agents": new Set([".md"]),
  ".codex": new Set([".md"]),
  ".ai": new Set([".md"]),
  ".github": new Set([".md", ".yml", ".yaml"])
};

const binaryExtensions = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".tiff", ".tif",
  ".mp4", ".mov", ".avi", ".mkv", ".webm", ".wav", ".mp3", ".flac", ".ogg", ".m4a",
  ".glb", ".gltf", ".fbx", ".obj", ".ply", ".stl", ".usdz",
  ".zip", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".7z", ".rar",
  ".pdf", ".sqlite", ".sqlite3", ".db", ".wasm",
  ".ttf", ".otf", ".woff", ".woff2", ".eot",
  ".pyc", ".pyo", ".so", ".dylib", ".dll", ".a", ".o", ".exe", ".bin",
  ".pt", ".pth", ".ckpt", ".safetensors", ".onnx", ".npy", ".npz", ".parquet", ".arrow", ".h5", ".hdf5",
  ".dmg", ".pkg", ".iso"
]);

const secretExtensions = new Set([
  ".pem", ".key", ".p8", ".p12", ".pfx", ".jks", ".keystore", ".kdbx",
  ".ovpn", ".har", ".tfvars", ".tfstate", ".asc", ".gpg"
]);

const safeEnvSuffixes = new Set([".env.example", ".env.sample", ".env.template", ".env.dist"]);

const pemHeaderPattern = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/u;
const knownTokenPrefixPattern = /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[abp]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/u;
const jwtPattern = /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/u;
const tokenAssignmentPattern = /(?:access|refresh|api|auth|bearer|bot|session|oauth|private|secret)?[_-]?token\s*[:=]\s*["']?([^\s,"'`;)}{[\]]{16,})/giu;
const identifierOnlyPattern = /^[_-]?[A-Za-z]+(?:[_-][A-Za-z]+)+[_-]?$/u;
const placeholderOrVarPattern = /^(?:process\.env\.|os\.environ|\$\{|\$env:|<|your[_-]|example|placeholder|dummy|test[_-])/iu;

const temporaryRootRegex = /^(?:\/private)?\/(?:tmp|var\/folders)(?:\/|$)/u;

/** Segment-safe path containment: true iff `child` equals `parent` or lies under `parent`. */
export function isWithinOrEqual(child: string, parent: string): boolean {
  if (child === parent) return true;
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`;
  return child.startsWith(prefix);
}

/** Whether a directory exists and contains a `.git` file or directory. */
export async function hasGitMarker(directory: string): Promise<boolean> {
  return stat(join(directory, ".git")).then(() => true, () => false);
}

/** Whether a directory should be pruned as a Git repository or Python virtualenv. */
export async function isPrunedWorkspaceBoundary(directory: string): Promise<boolean> {
  const [git, venv] = await Promise.all([
    stat(join(directory, ".git")).then(() => true, () => false),
    stat(join(directory, "pyvenv.cfg")).then(() => true, () => false)
  ]);
  return git || venv;
}

/**
 * Admission guard for plain `directory` roots (ADR-0209): blocks catch-all roots,
 * OS temp roots (unless tests opt in), `~/Library`, roots containing or equal to
 * the Vault or runtime directory, and the Vault's `Memories/` and `_MemStore/`
 * trees (while allowing user projects placed beside them, e.g. `personal-copilot`).
 */
export async function directoryRootAllowed(
  root: string,
  options: {
    readonly home?: string;
    readonly vaultRoot?: string;
    readonly runtimeRoot?: string;
    readonly allowTemporaryRoots?: boolean;
  } = {}
): Promise<boolean> {
  const canonical = async (path: string): Promise<string> =>
    realpath(resolve(path)).catch(() => resolve(path));
  const [canonicalRoot, canonicalHome, canonicalVault, canonicalRuntime] = await Promise.all([
    canonical(root),
    canonical(options.home ?? homedir()),
    options.vaultRoot === undefined ? Promise.resolve(undefined) : canonical(options.vaultRoot),
    options.runtimeRoot === undefined ? Promise.resolve(undefined) : canonical(options.runtimeRoot)
  ]);
  if (isCatchAllRoot(canonicalRoot, canonicalHome)) return false;
  if (options.allowTemporaryRoots !== true && temporaryRootRegex.test(canonicalRoot)) return false;
  if (isWithinOrEqual(canonicalRoot, join(canonicalHome, "Library"))) return false;
  if (canonicalRuntime !== undefined && (
    isWithinOrEqual(canonicalRuntime, canonicalRoot) || isWithinOrEqual(canonicalRoot, canonicalRuntime)
  )) {
    return false;
  }
  if (canonicalVault !== undefined && (
    isWithinOrEqual(canonicalVault, canonicalRoot) ||
    isWithinOrEqual(canonicalRoot, join(canonicalVault, "Memories")) ||
    isWithinOrEqual(canonicalRoot, join(canonicalVault, "_MemStore"))
  )) {
    return false;
  }
  return true;
}

/** Shared autoload guidance predicate matching Git `autoloadPathspecs` and plain directories alike. */
export function isAutoloadPath(relPath: string): boolean {
  const normalized = relPath.replaceAll("\\", "/").replace(/^\.\/+/u, "");
  const name = posix.basename(normalized);
  if (name === "AGENTS.md" || name === "AGENTS.override.md" || name === "CLAUDE.md" || name === "CLAUDE.local.md") {
    return true;
  }
  if (/(?:^|\/)\.ai\/(?:bootstrap|context)\.md$/u.test(normalized)) return true;
  if (/(?:^|\/)skills\/.+\.md$/u.test(normalized)) return true;
  return false;
}

/** Whether a filename is skipped before reading because it commonly stores credentials or keys. */
export function isSecretFileName(relPath: string): boolean {
  const name = basename(relPath).toLowerCase();
  if (name === ".ds_store") return false;
  if ((name === ".env" || name.startsWith(".env.")) && !safeEnvSuffixes.has(name)) return true;
  if (name.endsWith(".tfstate.backup")) return true;
  if (secretExtensions.has(extname(name))) return true;
  if (
    name === ".npmrc" || name === ".netrc" || name === ".pypirc" || name === ".git-credentials" ||
    name === "auth.json" || name === "credentials.json" ||
    /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?$/u.test(name) ||
    /credentials.*\.json$/u.test(name) ||
    /^service[-_]account.*\.json$/u.test(name) ||
    /^cookies(?:[-_].+)?\.(?:txt|json)$/u.test(name)
  ) {
    return true;
  }
  return false;
}

export function isBinaryFileName(relPath: string): boolean {
  const name = basename(relPath).toLowerCase();
  return name === ".ds_store" || binaryExtensions.has(extname(name));
}

export function hasPemPrivateKey(content: string): boolean {
  return pemHeaderPattern.test(content);
}

/**
 * Dreaming-specific sensitive-line check (ADR-0209). Kept separate from global
 * `classifyLocalSensitivity` so capture behavior stays unchanged while evidence
 * outputs and Vault reports redact both `secret`/`uncertain` findings and common
 * token prefixes / credential assignments.
 */
export function evidenceLineSensitive(line: string): boolean {
  if (classifyLocalSensitivity(line).state !== "normal") return true;
  if (pemHeaderPattern.test(line)) return true;
  if (knownTokenPrefixPattern.test(line)) return true;
  if (jwtPattern.test(line)) return true;
  tokenAssignmentPattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenAssignmentPattern.exec(line)) !== null) {
    const value = match[1] ?? "";
    if (/^\d+$/u.test(value)) continue;
    if (identifierOnlyPattern.test(value)) continue;
    if (placeholderOrVarPattern.test(value)) continue;
    return true;
  }
  return false;
}

export function sanitizeEvidenceLine(line: string): string {
  return evidenceLineSensitive(line) ? "[redacted: sensitive content]" : line;
}

/** Checks whether every segment of a project-relative path passes hidden-dir and exclusion rules. */
export function isAllowedRelativePath(relPath: string): boolean {
  const normalized = relPath.replaceAll("\\", "/").replace(/^\.\/+/u, "");
  if (normalized === "" || normalized === "." || normalized.startsWith("/") || normalized.split("/").includes("..")) {
    return false;
  }
  const segments = normalized.split("/");
  const fileName = segments.at(-1) ?? "";
  let hiddenConstraint: ReadonlySet<string> | undefined;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index] ?? "";
    if (plainExcludedDirectories.has(segment)) return false;
    if (segment.startsWith(".")) {
      const allowed = allowedHiddenDirExtensions[segment];
      if (allowed === undefined) return false;
      hiddenConstraint = hiddenConstraint === undefined
        ? allowed
        : new Set([...hiddenConstraint].filter((ext) => allowed.has(ext)));
    }
  }
  if (plainExcludedDirectories.has(fileName)) return false;
  if (hiddenConstraint !== undefined && !hiddenConstraint.has(extname(fileName).toLowerCase())) {
    return false;
  }
  return true;
}

/** Git-style pathspec matching: plain paths are prefix matches, `*` crosses `/`. */
export function matchesPathspec(relPath: string, pathspec: string): boolean {
  const target = relPath.replaceAll("\\", "/").replace(/^\.\/+/u, "");
  const cleaned = pathspec.replaceAll("\\", "/").replace(/^:(?:\([^)]*\))?/u, "").replace(/^\.\/+/u, "").replace(/^\/+/u, "");
  if (cleaned === "" || cleaned === ".") return true;
  const hasWildcard = /[*?[\]]/u.test(cleaned);
  if (!hasWildcard) {
    const trimmed = cleaned.replace(/\/+$/u, "");
    return target === trimmed || target.startsWith(`${trimmed}/`);
  }
  let regexSource = "^";
  for (let index = 0; index < cleaned.length; index += 1) {
    const ch = cleaned[index] ?? "";
    if (ch === "*") {
      if (cleaned[index + 1] === "*" && cleaned[index + 2] === "/") {
        regexSource += "(?:.*/)?";
        index += 2;
      } else if (cleaned[index + 1] === "*") {
        regexSource += ".*";
        index += 1;
      } else {
        regexSource += ".*";
      }
    } else if (ch === "?") {
      regexSource += ".";
    } else if (/[.+^${}()|\\]/u.test(ch)) {
      regexSource += `\\${ch}`;
    } else {
      regexSource += ch;
    }
  }
  regexSource += cleaned.endsWith("/") ? ".*$" : "$";
  try {
    return new RegExp(regexSource, "u").test(target);
  } catch {
    return false;
  }
}

export interface WalkResult {
  readonly files: readonly string[];
  readonly truncated: boolean;
}

/**
 * Walks a plain directory root collecting bounded, non-excluded, non-secret,
 * non-binary relative paths. Never follows symlinks and prunes any `.git` or
 * `pyvenv.cfg` subtree.
 */
export async function walkDirectoryFiles(root: string): Promise<WalkResult> {
  const files: string[] = [];
  let totalBytes = 0;

  async function walk(directory: string, depth: number, hiddenConstraint: ReadonlySet<string> | undefined): Promise<boolean> {
    if (depth > maxWalkDepth) return false;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return false;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (plainExcludedDirectories.has(entry.name)) continue;
        let nextConstraint = hiddenConstraint;
        if (entry.name.startsWith(".")) {
          const allowed = allowedHiddenDirExtensions[entry.name];
          if (allowed === undefined) continue;
          nextConstraint = hiddenConstraint === undefined
            ? allowed
            : new Set([...hiddenConstraint].filter((ext) => allowed.has(ext)));
        }
        if (await isPrunedWorkspaceBoundary(fullPath)) continue;
        if (await walk(fullPath, depth + 1, nextConstraint)) return true;
      } else if (entry.isFile()) {
        if (hiddenConstraint !== undefined && !hiddenConstraint.has(extname(entry.name).toLowerCase())) continue;
        const rel = relative(root, fullPath).replaceAll("\\", "/");
        if (isSecretFileName(rel) || isBinaryFileName(rel)) continue;
        const info = await stat(fullPath).catch(() => undefined);
        if (info === undefined || info.size > maxFileBytes) continue;
        if (files.length >= maxWalkFiles || totalBytes + info.size > maxWalkBytes) {
          return true;
        }
        totalBytes += info.size;
        files.push(rel);
      }
    }
    return false;
  }

  const truncated = await walk(root, 0, undefined);
  files.sort((left, right) => left.localeCompare(right));
  return { files, truncated };
}

/** Checks first 8 KiB for a NUL byte (matching `git grep -I`). */
export async function isBinaryFileContent(path: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(path, "r");
    const buffer = Buffer.alloc(8_192);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    for (let index = 0; index < bytesRead; index += 1) {
      if (buffer[index] === 0) return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

let cachedSystemGrep: Promise<string | undefined> | undefined;

async function systemGrepBinary(): Promise<string | undefined> {
  cachedSystemGrep ??= (async () => {
    for (const candidate of ["/usr/bin/grep", "/bin/grep"]) {
      if (await access(candidate).then(() => true, () => false)) return candidate;
    }
    return undefined;
  })();
  return cachedSystemGrep;
}

const posixCharacterClasses: Readonly<Record<string, string>> = {
  "[:alnum:]": "A-Za-z0-9",
  "[:alpha:]": "A-Za-z",
  "[:blank:]": " \\t",
  "[:cntrl:]": "\\x00-\\x1f\\x7f",
  "[:digit:]": "0-9",
  "[:graph:]": "!-~",
  "[:lower:]": "a-z",
  "[:print:]": " -~",
  "[:punct:]": "!-/:-@\\[-`{-~",
  "[:space:]": "\\s",
  "[:upper:]": "A-Z",
  "[:xdigit:]": "0-9A-Fa-f"
};

/** Translates POSIX bracket classes so the JS fallback accepts standard ERE patterns. */
export function translatePosixEre(pattern: string): string {
  return pattern.replace(/\[:(?:alnum|alpha|blank|cntrl|digit|graph|lower|print|punct|space|upper|xdigit):\]/gu,
    (match) => posixCharacterClasses[match] ?? match);
}

const grepPatternErrorRegex = /invalid|unmatched|unbalanced|illegal|repetition|bracket|parenthes|subexpression|trailing backslash/iu;

function runSystemGrepBatch(
  binary: string,
  root: string,
  pattern: string,
  files: readonly string[],
  options: { readonly ignoreCase: boolean; readonly fixed: boolean; readonly timeoutMs: number }
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string; readonly timedOut: boolean }> {
  return new Promise((resolvePromise) => {
    const args = [
      "-n", "-I", "-H",
      options.fixed ? "-F" : "-E",
      ...(options.ignoreCase ? ["-i"] : []),
      "--null",
      "-e", pattern,
      "--",
      ...files
    ];
    const child = spawn(binary, args, {
      cwd: root,
      env: { ...process.env, LC_ALL: "C" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, Math.max(100, options.timeoutMs));
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", () => {
      clearTimeout(timer);
      resolvePromise({ code: null, stdout: "", stderr: "grep_unavailable", timedOut: false });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({
        code,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        timedOut
      });
    });
  });
}

export interface DirectoryGrepHit {
  readonly file: string;
  readonly lineNumber: number;
  readonly text: string;
}

export interface DirectoryGrepResult {
  readonly hits: readonly DirectoryGrepHit[];
  readonly truncated: boolean;
  readonly error?: string;
}

/**
 * Searches `files` under `root` using system POSIX grep (`/usr/bin/grep` or
 * `/bin/grep`) with JS per-line fallback only when neither binary exists.
 * Post-filters matched files to skip PEM private keys and redact sensitive lines.
 */
export async function grepDirectoryFiles(request: {
  readonly root: string;
  readonly files: readonly string[];
  readonly pattern: string;
  readonly ignoreCase: boolean;
  readonly fixed?: boolean;
  readonly maxHits: number;
  readonly pemCache?: Map<string, boolean>;
  readonly budgetMs?: number;
}): Promise<DirectoryGrepResult> {
  const { root, files, pattern, ignoreCase, fixed = false, maxHits } = request;
  if (files.length === 0) return { hits: [], truncated: false };
  const pemCache = request.pemCache ?? new Map<string, boolean>();
  const deadline = Date.now() + (request.budgetMs ?? grepBudgetMilliseconds);

  const fileHasPem = async (rel: string): Promise<boolean> => {
    const key = `${root}\0${rel}`;
    const cached = pemCache.get(key);
    if (cached !== undefined) return cached;
    const content = await readFile(join(root, rel), "utf8").catch(() => "");
    const found = hasPemPrivateKey(content);
    pemCache.set(key, found);
    return found;
  };

  const binary = await systemGrepBinary();
  if (binary !== undefined) {
    const hits: DirectoryGrepHit[] = [];
    let truncated = false;
    for (let start = 0; start < files.length; start += grepBatchSize) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      const batch = files.slice(start, start + grepBatchSize);
      const result = await runSystemGrepBatch(binary, root, pattern, batch, { ignoreCase, fixed, timeoutMs: remaining });
      if (result.timedOut) {
        truncated = true;
        break;
      }
      if (result.code !== 0 && result.code !== 1) {
        if (grepPatternErrorRegex.test(result.stderr)) {
          return { hits: [], truncated: false, error: `invalid pattern: ${result.stderr.trim().slice(0, 160)}` };
        }
        // Single unreadable file error in batch: keep any matches stdout already reported.
      }
      if (result.stdout === "") continue;
      for (const rawLine of result.stdout.split("\n")) {
        if (rawLine === "") continue;
        const nul = rawLine.indexOf("\0");
        if (nul <= 0) continue;
        const file = rawLine.slice(0, nul);
        const rest = rawLine.slice(nul + 1);
        const colon = rest.indexOf(":");
        if (colon <= 0) continue;
        const lineNumber = Number.parseInt(rest.slice(0, colon), 10);
        if (!Number.isFinite(lineNumber)) continue;
        if (await fileHasPem(file)) continue;
        const text = sanitizeEvidenceLine(rest.slice(colon + 1));
        hits.push({ file, lineNumber, text });
        if (hits.length >= maxHits) {
          return { hits, truncated: false };
        }
      }
    }
    return { hits, truncated };
  }

  // Fallback only when neither `/usr/bin/grep` nor `/bin/grep` is present.
  let matcher: ((line: string) => boolean);
  if (fixed) {
    const needle = ignoreCase ? pattern.toLowerCase() : pattern;
    matcher = (line) => (ignoreCase ? line.toLowerCase() : line).includes(needle);
  } else {
    let expression: RegExp;
    try {
      expression = new RegExp(translatePosixEre(pattern), ignoreCase ? "iu" : "u");
    } catch (error) {
      return { hits: [], truncated: false, error: `invalid pattern: ${(error as Error).message}` };
    }
    matcher = (line) => expression.test(line);
  }
  const hits: DirectoryGrepHit[] = [];
  let truncated = false;
  for (const file of files) {
    if (Date.now() >= deadline) {
      truncated = true;
      break;
    }
    const full = join(root, file);
    if (await isBinaryFileContent(full)) continue;
    const content = await readFile(full, "utf8").catch(() => "");
    if (hasPemPrivateKey(content)) {
      pemCache.set(`${root}\0${file}`, true);
      continue;
    }
    pemCache.set(`${root}\0${file}`, false);
    const lines = content.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      if (matcher(line)) {
        hits.push({ file, lineNumber: index + 1, text: sanitizeEvidenceLine(line) });
        if (hits.length >= maxHits) return { hits, truncated: false };
      }
    }
  }
  return { hits, truncated };
}

/** Validates an explicit `show` or `ls` target inside a plain directory root. */
export async function resolveDirectoryTarget(
  root: string,
  inner: string,
  kind: "file" | "directory"
): Promise<{ readonly ok: true; readonly fullPath: string; readonly normalized: string } | { readonly ok: false; readonly reason: string }> {
  const normalized = inner.replaceAll("\\", "/").replace(/^\.\/+/u, "").replace(/\/+$/u, "");
  if (normalized.startsWith("/") || normalized.split("/").includes("..")) {
    return { ok: false, reason: "path outside project" };
  }
  const canonicalRoot = await realpath(root).catch(() => resolve(root));
  if (normalized === "" || normalized === ".") {
    if (kind === "file") return { ok: false, reason: "not a file" };
    return { ok: true, fullPath: canonicalRoot, normalized: "." };
  }
  const segments = normalized.split("/");
  // Walk ancestors to block excluded dirs, non-allowed hidden dirs, and nested `.git`/`pyvenv.cfg` boundaries.
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? "";
    const isLast = index === segments.length - 1;
    if (plainExcludedDirectories.has(segment)) return { ok: false, reason: "excluded path" };
    if ((!isLast || kind === "directory") && segment.startsWith(".") && allowedHiddenDirExtensions[segment] === undefined) {
      return { ok: false, reason: "excluded path" };
    }
    current = join(current, segment);
    if (!isLast || kind === "directory") {
      if (await isPrunedWorkspaceBoundary(current)) return { ok: false, reason: "excluded nested repository or virtualenv" };
    }
  }
  if (kind === "file") {
    if (!isAllowedRelativePath(normalized)) return { ok: false, reason: "excluded path" };
    if (isSecretFileName(normalized)) return { ok: false, reason: "excluded sensitive file" };
    if (isBinaryFileName(normalized)) return { ok: false, reason: "binary file" };
  }
  const candidate = join(root, normalized);
  let resolvedTarget: string;
  try {
    resolvedTarget = await realpath(candidate);
  } catch {
    return { ok: false, reason: "not present in working tree" };
  }
  if (!isWithinOrEqual(resolvedTarget, canonicalRoot)) {
    return { ok: false, reason: "symlink target outside project" };
  }
  const resolvedRelative = relative(canonicalRoot, resolvedTarget).replaceAll("\\", "/");
  if (resolvedRelative !== "") {
    let resolvedCurrent = canonicalRoot;
    const resolvedSegments = resolvedRelative.split("/");
    for (let index = 0; index < resolvedSegments.length; index += 1) {
      resolvedCurrent = join(resolvedCurrent, resolvedSegments[index] ?? "");
      if (index < resolvedSegments.length - 1 || kind === "directory") {
        if (await isPrunedWorkspaceBoundary(resolvedCurrent)) {
          return { ok: false, reason: "symlink target inside excluded repository or virtualenv" };
        }
      }
    }
  }
  if (kind === "file" && (resolvedRelative === "" || !isAllowedRelativePath(resolvedRelative) || isSecretFileName(resolvedRelative))) {
    return { ok: false, reason: "symlink target excluded" };
  }
  return { ok: true, fullPath: resolvedTarget, normalized };
}

/** Reads a plain-directory file for `msverify show`, enforcing size, binary, PEM and line-secret guards. */
export async function readDirectoryFileLines(
  root: string,
  inner: string
): Promise<{ readonly ok: true; readonly lines: readonly string[] } | { readonly ok: false; readonly reason: string }> {
  const target = await resolveDirectoryTarget(root, inner, "file");
  if (!target.ok) return target;
  const info = await stat(target.fullPath).catch(() => undefined);
  if (info === undefined || !info.isFile()) return { ok: false, reason: "not present in working tree" };
  if (info.size > maxFileBytes) return { ok: false, reason: "file exceeds size limit" };
  if (await isBinaryFileContent(target.fullPath)) return { ok: false, reason: "binary file" };
  const content = await readFile(target.fullPath, "utf8").catch(() => undefined);
  if (content === undefined) return { ok: false, reason: "not readable" };
  if (hasPemPrivateKey(content)) return { ok: false, reason: "file contains private key material" };
  return { ok: true, lines: content.split("\n").map(sanitizeEvidenceLine) };
}

/** Lists entries of a plain directory for `msverify ls`, hiding excluded/secret/escaping entries. */
export async function listDirectoryEntries(
  root: string,
  inner: string
): Promise<{ readonly ok: true; readonly entries: readonly string[] } | { readonly ok: false; readonly reason: string }> {
  const target = await resolveDirectoryTarget(root, inner, "directory");
  if (!target.ok) return target;
  const canonicalRoot = await realpath(root).catch(() => resolve(root));
  let entries;
  try {
    entries = await readdir(target.fullPath, { withFileTypes: true });
  } catch {
    return { ok: false, reason: "not present in working tree" };
  }
  const visible: string[] = [];
  for (const entry of entries) {
    if (plainExcludedDirectories.has(entry.name)) continue;
    if (entry.name.startsWith(".") && entry.isDirectory() && allowedHiddenDirExtensions[entry.name] === undefined) continue;
    const rel = target.normalized === "." ? entry.name : `${target.normalized}/${entry.name}`;
    if (!entry.isDirectory() && isSecretFileName(rel)) continue;
    if (entry.isSymbolicLink()) {
      const resolved = await realpath(join(target.fullPath, entry.name)).catch(() => undefined);
      if (resolved === undefined || !isWithinOrEqual(resolved, canonicalRoot)) continue;
    }
    visible.push(entry.name);
  }
  visible.sort((left, right) => left.localeCompare(right));
  return { ok: true, entries: visible };
}
