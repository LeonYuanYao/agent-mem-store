import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import {
  grepDirectoryFiles,
  isAutoloadPath,
  listDirectoryEntries,
  matchesPathspec,
  readDirectoryFileLines,
  walkDirectoryFiles,
  type WalkResult
} from "./directory-evidence.js";
import { git } from "./git.js";
import { directoryImports, hostImports, repositoryImports } from "./imports.js";
import { isReadableRepo, ownerUnmergedBranches, routePath, type RepoEntry, type RepoMap } from "./repo-map.js";

/**
 * Read-only evidence commands for the dreaming verifier. Every repository read
 * goes through git objects at the repository's baseline commit, and each hit is
 * labelled with a source-authority rank and the file's last change date so the
 * verifier can weigh conflicting sources.
 */

export const outputLineCap = 120;
/**
 * Guidance an agent already receives: instruction files at any depth (nested ones
 * load when work moves into that directory) and skills kept in the repository, plus
 * the files a CLAUDE.md imports with `@path` (ADR-0185).
 */
export const autoloadPathspecs = [
  ":(glob)**/AGENTS.md", ":(glob)**/AGENTS.override.md",
  ":(glob)**/CLAUDE.md", ":(glob)**/CLAUDE.local.md",
  ":(glob)**/.ai/bootstrap.md", ":(glob)**/.ai/context.md",
  ":(glob)**/skills/**/*.md"
];

export function sourceRank(repo: RepoEntry, innerPath: string): string {
  const path = innerPath.toLowerCase();
  const name = basename(path);
  if (repo.kind === "submodule" && path.endsWith(".d.ts")) return "R1-sdk-typings";
  if (/(^|\/)(__tests__|tests?)\//u.test(path) || /\.(test|spec)\./u.test(name)) return "R2-tests";
  if (/(^|\/)examples?\//u.test(path)) return "R4-example";
  if (repo.docsOnly) return "R3-docs-repo";
  if (/\.(md|mdx|txt|rst)$/u.test(path)) return "R2-project-docs-or-skill";
  return "R1-implementation";
}

export class EvidenceReader {
  readonly #map: RepoMap;
  readonly #dates = new Map<string, string>();
  #hostSkills: Promise<{ readonly path: string; readonly lines: readonly string[] }[]> | undefined;
  readonly #imports = new Map<string, Promise<string[]>>();
  readonly #walks = new Map<string, Promise<WalkResult>>();
  readonly #pemCache = new Map<string, boolean>();

  public constructor(map: RepoMap) {
    this.#map = map;
  }

  #walkDirectory(repo: RepoEntry): Promise<WalkResult> {
    let walk = this.#walks.get(repo.directory);
    if (walk === undefined) {
      walk = walkDirectoryFiles(repo.directory);
      this.#walks.set(repo.directory, walk);
    }
    return walk;
  }

  async #fileDate(repo: RepoEntry, innerPath: string): Promise<string> {
    const key = `${repo.directory}\0${innerPath}`;
    const cached = this.#dates.get(key);
    if (cached !== undefined) return cached;
    if (repo.kind === "directory") {
      const info = await stat(join(repo.directory, innerPath)).catch(() => undefined);
      const date = info === undefined ? "?" : info.mtime.toISOString().slice(0, 10);
      this.#dates.set(key, date);
      return date;
    }
    const result = repo.sha === null ? undefined : await git(repo.directory, ["log", "-1", "--format=%cs", repo.sha, "--", innerPath]);
    const date = result?.code === 0 && result.stdout.trim() !== "" ? result.stdout.trim() : "?";
    this.#dates.set(key, date);
    return date;
  }

  #label(repo: RepoEntry): string {
    if (repo.kind === "directory") return `${repo.path}@working-tree`;
    return `${repo.path}@${(repo.sha ?? "unavailable").slice(0, 10)}`;
  }

  public map(): string[] {
    const rows = this.#map.repos.map((repo) => {
      if (repo.kind === "directory") {
        return `${repo.path.padEnd(48)} ${repo.kind.padEnd(9)} ${"working-tree".padEnd(36)} ${"LIVE".padEnd(10)} working-tree (live disk; excludes nested git repos and tmp/)`;
      }
      return `${repo.path.padEnd(48)} ${repo.kind.padEnd(9)} ${(repo.ref || "-").padEnd(36)} ${(repo.sha ?? "UNAVAILABLE").slice(0, 10)} ` +
        `commit=${(repo.commitDate ?? "-").slice(0, 10)} fetched=${repo.fetchedAt?.slice(0, 10) ?? "never"}${repo.docsOnly ? " docs-only" : ""}`;
    });
    const notes = this.#map.notes.map((note) => `# ${note}`);
    return [...rows, ...notes];
  }

  public async grep(pattern: string, options: {
    readonly ignoreCase?: boolean; readonly repo?: string; readonly path?: string; readonly autoload?: boolean;
  } = {}): Promise<string[]> {
    const lines: string[] = [];
    for (const repo of this.#map.repos) {
      if (!isReadableRepo(repo) || (options.repo !== undefined && repo.path !== options.repo)) continue;
      if (options.autoload === true && repo.kind === "submodule") continue;
      if (repo.kind === "directory") {
        const walk = await this.#walkDirectory(repo);
        let candidateFiles = walk.files;
        if (options.autoload === true) {
          const imported = new Set(await this.#repositoryImports(repo));
          candidateFiles = candidateFiles.filter((file) => isAutoloadPath(file) || imported.has(file));
        } else if (options.path !== undefined) {
          const pathspec = options.path;
          candidateFiles = candidateFiles.filter((file) => matchesPathspec(file, pathspec));
        }
        const result = await grepDirectoryFiles({
          root: repo.directory,
          files: candidateFiles,
          pattern,
          ignoreCase: options.ignoreCase === true,
          maxHits: outputLineCap,
          pemCache: this.#pemCache
        });
        if (result.error !== undefined) {
          lines.push(`[${this.#label(repo)}] ${result.error}`);
          continue;
        }
        const prefix = repo.path === "." ? "" : `${repo.path}/`;
        for (const hit of result.hits) {
          lines.push(`${this.#label(repo)} [${sourceRank(repo, hit.file)} ${await this.#fileDate(repo, hit.file)}] ${prefix}${hit.file}:${String(hit.lineNumber)}:${hit.text.slice(0, 300)}`);
        }
        if (walk.truncated || result.truncated) {
          lines.push(`[${this.#label(repo)}] …truncated (budget)`);
        }
        continue;
      }
      if (repo.sha === null) continue;
      const args = ["grep", "-n", "-I", "--full-name", "-E", ...(options.ignoreCase === true ? ["-i"] : []), "-e", pattern, repo.sha];
      if (options.autoload === true) args.push("--", ...autoloadPathspecs, ...(await this.#repositoryImports(repo)).map((path) => `:(literal)${path}`));
      else if (options.path !== undefined) args.push("--", options.path);
      const result = await git(repo.directory, args);
      if (result.code !== 0 && result.code !== 1) {
        lines.push(`[${this.#label(repo)}] error: ${result.stderr.trim().slice(0, 200)}`);
        continue;
      }
      for (const line of result.stdout.split("\n").filter(Boolean).slice(0, outputLineCap)) {
        const rest = line.slice(line.indexOf(":") + 1);
        const inner = rest.slice(0, rest.indexOf(":"));
        const prefix = repo.path === "." ? "" : `${repo.path}/`;
        lines.push(`${this.#label(repo)} [${sourceRank(repo, inner)} ${await this.#fileDate(repo, inner)}] ${prefix}${rest.slice(0, 300)}`);
      }
    }
    if (options.autoload === true) lines.push(...await this.#hostSkillGrep(pattern, options.ignoreCase === true));
    return lines.length > 0 ? lines : ["no matches in any repository baseline"];
  }

  /** Fixed-string match count for presearch on a plain `directory` entry, reusing the pruned walk & matcher. */
  public async countDirectoryMatches(repo: RepoEntry, identifier: string): Promise<number> {
    if (repo.kind !== "directory") return 0;
    const walk = await this.#walkDirectory(repo);
    const result = await grepDirectoryFiles({
      root: repo.directory,
      files: walk.files,
      pattern: identifier,
      ignoreCase: false,
      fixed: true,
      maxHits: outputLineCap,
      pemCache: this.#pemCache
    });
    return new Set(result.hits.map((hit) => hit.file)).size;
  }

  /** Where each repository grep reads lives on disk, named the way grep names its files. */
  public repositories(): { readonly path: string; readonly directory: string }[] {
    return this.#map.repos.filter((repo) => repo.kind === "directory" || (repo.sha !== null && repo.kind !== "submodule"))
      .map((repo) => ({ path: repo.path, directory: repo.directory }));
  }

  /** Files CLAUDE.md files import, in repositories and on the host, named the way grep names them (ADR-0187). */
  public async claudeImports(): Promise<Set<string>> {
    const paths = new Set<string>();
    for (const repo of this.#map.repos) {
      if (repo.kind === "submodule" || !isReadableRepo(repo)) continue;
      for (const path of await this.#repositoryImports(repo)) paths.add(repo.path === "." ? path : `${repo.path}/${path}`);
    }
    const instructionFiles = this.#map.hostSkillRoots.filter((root) => root.endsWith(".md"));
    for (const path of await hostImports(instructionFiles)) paths.add(path.replace(homedir(), "~"));
    return paths;
  }

  /** Files the repository's CLAUDE.md files import, found once per reader. */
  #repositoryImports(repo: RepoEntry): Promise<string[]> {
    const key = `${repo.directory}\0${repo.kind === "directory" ? "working-tree" : (repo.sha ?? "")}`;
    let found = this.#imports.get(key);
    if (found === undefined) {
      if (repo.kind === "directory") {
        found = this.#walkDirectory(repo).then((walk) => directoryImports(repo.directory, walk.files));
      } else {
        found = repo.sha === null ? Promise.resolve([]) : repositoryImports(repo.directory, repo.sha);
      }
      this.#imports.set(key, found);
    }
    return found;
  }

  /** Host skill files are read once per reader; verification greps them many times. */
  #hostSkillFiles(): Promise<{ readonly path: string; readonly lines: readonly string[] }[]> {
    this.#hostSkills ??= (async () => {
      const files: { path: string; lines: string[] }[] = [];
      const visit = async (directory: string, depth: number): Promise<void> => {
        if (depth > 3) return;
        const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
          const path = join(directory, entry.name);
          const isDirectory = entry.isDirectory() || (entry.isSymbolicLink() && (await stat(path).catch(() => undefined))?.isDirectory() === true);
          if (isDirectory) await visit(path, depth + 1);
          else if (entry.name.endsWith(".md")) files.push({ path, lines: (await readFile(path, "utf8").catch(() => "")).split("\n") });
        }
      };
      const instructionFiles: string[] = [];
      for (const root of this.#map.hostSkillRoots) {
        // A root may also be a single instruction file.
        if (root.endsWith(".md") && (await stat(root).catch(() => undefined))?.isFile() === true) {
          instructionFiles.push(root);
        } else {
          await visit(root, 0);
        }
      }
      for (const path of [...instructionFiles, ...await hostImports(instructionFiles)]) {
        if (!files.some((file) => file.path === path)) files.push({ path, lines: (await readFile(path, "utf8").catch(() => "")).split("\n") });
      }
      return files;
    })();
    return this.#hostSkills;
  }

  async #hostSkillGrep(pattern: string, ignoreCase: boolean): Promise<string[]> {
    let expression: RegExp;
    try {
      expression = new RegExp(pattern, ignoreCase ? "iu" : "u");
    } catch (error) {
      return [`invalid pattern: ${(error as Error).message}`];
    }
    const hits: string[] = [];
    const home = homedir();
    for (const file of await this.#hostSkillFiles()) {
      file.lines.forEach((line, index) => {
        if (expression.test(line) && hits.length < outputLineCap) {
          hits.push(`host-skill [R2-host-skill] ${file.path.replace(home, "~")}:${String(index + 1)}:${line.trim().slice(0, 240)}`);
        }
      });
    }
    return hits;
  }

  public async show(path: string, from = 1, to?: number): Promise<string[]> {
    const routed = routePath(this.#map, path);
    if (routed === undefined || !isReadableRepo(routed.repo)) return ["path does not belong to a repository with an available baseline"];
    const { repo, inner } = routed;
    if (repo.kind === "directory") {
      const read = await readDirectoryFileLines(repo.directory, inner);
      if (!read.ok) return [`[${this.#label(repo)}] ${inner}: ${read.reason}`];
      const numbered = read.lines.map((text, index) => `${String(index + 1).padStart(5)} ${text}`);
      return [
        `[${this.#label(repo)}] ${inner}  class=${sourceRank(repo, inner)} last_changed=${await this.#fileDate(repo, inner)}`,
        ...numbered.slice(Math.max(1, from) - 1, to ?? numbered.length)
      ];
    }
    if (repo.sha === null) return ["path does not belong to a repository with an available baseline"];
    const result = await git(repo.directory, ["show", `${repo.sha}:${inner}`]);
    if (result.code !== 0) return [`[${this.#label(repo)}] ${inner}: not present at baseline`];
    const numbered = result.stdout.split("\n").map((text, index) => `${String(index + 1).padStart(5)} ${text}`);
    return [
      `[${this.#label(repo)}] ${inner}  class=${sourceRank(repo, inner)} last_changed=${await this.#fileDate(repo, inner)}`,
      ...numbered.slice(Math.max(1, from) - 1, to ?? numbered.length)
    ];
  }

  public async list(path: string): Promise<string[]> {
    const routed = routePath(this.#map, path);
    if (routed === undefined || !isReadableRepo(routed.repo)) return ["path does not belong to a repository with an available baseline"];
    const { repo, inner } = routed;
    if (repo.kind === "directory") {
      const listed = await listDirectoryEntries(repo.directory, inner);
      return [`[${this.#label(repo)}] ${inner}`, ...(listed.ok ? listed.entries : [listed.reason])];
    }
    const sha = repo.sha ?? "";
    const target = inner === "." ? sha : `${sha}:${inner}`;
    const result = await git(repo.directory, ["ls-tree", "--name-only", target]);
    return [`[${this.#label(repo)}] ${inner}`, ...(result.code === 0 ? result.stdout.split("\n").filter(Boolean) : ["not present at baseline"])];
  }

  public async pickaxe(text: string, repoFilter?: string): Promise<string[]> {
    const candidates = this.#map.repos.filter((repo) => repoFilter === undefined || repo.path === repoFilter);
    if (candidates.length > 0 && candidates.every((repo) => repo.kind === "directory")) {
      return ["no git history available (plain directory working-tree)"];
    }
    const lines: string[] = [];
    for (const repo of candidates) {
      if (repo.kind === "submodule" || repo.sha === null) continue;
      const result = await git(repo.directory, ["log", "--all", "-S", text, "-n", "15", "--format=%h %cs %s"], { timeoutMilliseconds: 180_000 });
      for (const line of result.code === 0 ? result.stdout.split("\n").filter(Boolean) : []) {
        const sha = line.split(" ")[0] ?? "";
        const inBaseline = (await git(repo.directory, ["merge-base", "--is-ancestor", sha, repo.sha])).code === 0;
        const branches = await git(repo.directory, ["branch", "-a", "--contains", sha, "--format=%(refname:short)"]);
        lines.push(`${this.#label(repo)} ${line.slice(0, 140)} | in_baseline=${String(inBaseline)} | branches=${branches.stdout.split("\n").filter(Boolean).slice(0, 4).join(",")}`);
      }
    }
    return lines.length > 0 ? lines : ["no commits add or remove this text on any local branch"];
  }

  public async branchGrep(pattern: string, now: string, options: {
    readonly ignoreCase?: boolean; readonly repo?: string; readonly path?: string;
  } = {}): Promise<string[]> {
    const candidates = this.#map.repos.filter((repo) => options.repo === undefined || repo.path === options.repo);
    if (candidates.length > 0 && candidates.every((repo) => repo.kind === "directory")) {
      return ["no git history available (plain directory working-tree)"];
    }
    const lines: string[] = [];
    for (const repo of candidates) {
      if (repo.kind === "submodule" || repo.sha === null) continue;
      for (const branch of await ownerUnmergedBranches(repo, now)) {
        const args = ["grep", "-n", "-I", "--full-name", "-E", "-m", "3", ...(options.ignoreCase === true ? ["-i"] : []), "-e", pattern, branch.tip];
        if (options.path !== undefined) args.push("--", options.path);
        const result = await git(repo.directory, args, { timeoutMilliseconds: 120_000 });
        if (result.code !== 0) continue;
        for (const line of result.stdout.split("\n").filter(Boolean).slice(0, 6)) {
          const rest = line.slice(line.indexOf(":") + 1);
          const inner = rest.slice(0, rest.indexOf(":"));
          const onBaseline = (await git(repo.directory, ["grep", "-q", "-E", "-e", pattern, repo.sha, "--", inner])).code === 0;
          lines.push(`${repo.path}@branch:${branch.name} (${branch.date}) [${onBaseline ? "also-in-baseline" : "NOT-in-baseline"}] ${rest.slice(0, 260)}`);
        }
      }
    }
    return lines.length > 0 ? lines : ["pattern not found on any recent unmerged branch of the repository owner"];
  }
}

export function capLines(lines: readonly string[]): string[] {
  return lines.length <= outputLineCap
    ? [...lines]
    : [...lines.slice(0, outputLineCap), `…[${String(lines.length - outputLineCap)} more lines truncated; narrow with --repo/--path]`];
}
