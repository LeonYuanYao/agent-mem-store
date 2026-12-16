import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { parse } from "smol-toml";
import { z } from "zod";

/**
 * Machine-local `[projects]` configuration (ADR-0209).
 *
 * `container_roots` lists parent directories whose direct non-Git child
 * directories auto-register as independent Projects on first Session, even when
 * an enclosing catch-all root (such as the home directory) is already registered.
 */

const temporaryContainerPattern = /^(?:\/private)?\/(?:tmp|var\/folders)(?:\/|$)/u;

export const projectsConfigurationSchema = z.object({
  container_roots: z.array(z.string().min(1)).max(20).default([])
}).strict();

export type ProjectsConfiguration = z.infer<typeof projectsConfigurationSchema>;

export const defaultProjectsConfiguration: ProjectsConfiguration = projectsConfigurationSchema.parse({});

function isCatchAllContainer(root: string, home: string): boolean {
  return root === home || root === "/" || home.startsWith(`${root}/`);
}

function expandHome(path: string, home: string): string {
  return path.replace(/^~(?=\/|$)/u, home);
}

/**
 * Reads machine-local `[projects]`. A missing, unreadable or invalid section
 * falls back to empty defaults so hook resolution never breaks.
 */
export async function readProjectsConfiguration(runtimeRoot: string): Promise<ProjectsConfiguration> {
  try {
    const document = z.object({
      schema_version: z.literal(1),
      projects: projectsConfigurationSchema.optional()
    }).loose().parse(parse(await readFile(join(runtimeRoot, "config.toml"), "utf8")));
    return document.projects ?? defaultProjectsConfiguration;
  } catch {
    return defaultProjectsConfiguration;
  }
}

export interface ResolvedContainerRoots {
  readonly roots: readonly string[];
  readonly rejected: readonly string[];
}

/**
 * Expands `~`, resolves symlinks and drops unsafe container roots (home,
 * ancestors of home, filesystem root, and OS temporary roots unless tests opt in).
 */
export async function resolveContainerRootsDetailed(
  configuration: ProjectsConfiguration,
  options: { readonly home?: string; readonly allowTemporaryRoots?: boolean } = {}
): Promise<ResolvedContainerRoots> {
  if (configuration.container_roots.length === 0) return { roots: [], rejected: [] };
  const rawHome = options.home ?? homedir();
  const canonicalHome = await realpath(rawHome).catch(() => resolve(rawHome));
  const seen = new Set<string>();
  const roots: string[] = [];
  const rejected: string[] = [];
  for (const configured of configuration.container_roots) {
    const expanded = resolve(expandHome(configured, rawHome));
    const canonical = await realpath(expanded).catch(() => expanded);
    if (
      isCatchAllContainer(canonical, canonicalHome) ||
      (options.allowTemporaryRoots !== true && temporaryContainerPattern.test(canonical))
    ) {
      rejected.push(configured);
      continue;
    }
    if (!seen.has(canonical)) {
      seen.add(canonical);
      roots.push(canonical);
    }
  }
  return { roots, rejected };
}

export async function resolveContainerRoots(
  configuration: ProjectsConfiguration,
  options: { readonly home?: string; readonly allowTemporaryRoots?: boolean } = {}
): Promise<readonly string[]> {
  return (await resolveContainerRootsDetailed(configuration, options)).roots;
}

/**
 * If `resolvedPath` lies strictly below a configured container root (longest
 * container wins when nested), returns the container's direct child directory.
 * Hidden direct children (e.g. `.cache`) and the container directory itself
 * never match.
 */
export function containerChildOf(
  resolvedPath: string,
  containerRoots: readonly string[]
): string | undefined {
  let bestContainer: string | undefined;
  for (const container of containerRoots) {
    const prefix = container.endsWith(sep) ? container : `${container}${sep}`;
    if (!resolvedPath.startsWith(prefix)) continue;
    if (bestContainer === undefined || container.length > bestContainer.length) {
      bestContainer = container;
    }
  }
  if (bestContainer === undefined) return undefined;
  const rel = relative(bestContainer, resolvedPath);
  const firstSegment = rel.split(sep)[0];
  if (firstSegment === undefined || firstSegment === "" || firstSegment === "." || firstSegment === ".." || firstSegment.startsWith(".")) {
    return undefined;
  }
  return join(bestContainer, firstSegment);
}
