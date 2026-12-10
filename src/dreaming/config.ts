import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { parse } from "smol-toml";
import { z } from "zod";
import { terraModelIdentity } from "../luna/model.js";

const reasoningEffortSchema = z.enum(["low", "medium", "high", "xhigh"]);

export const dreamingConfigurationSchema = z.object({
  enabled: z.boolean().default(false),
  // shadow writes reports only; apply also writes inject-tier items to canonical Memory (ADR-0148).
  mode: z.enum(["shadow", "apply"]).default("shadow"),
  hour: z.number().int().min(0).max(23).default(3),
  timezone: z.string().min(1).default("Asia/Shanghai"),
  lookback_days: z.number().int().min(1).max(30).default(7),
  inactivity_minutes: z.number().int().min(10).max(24 * 60).default(120),
  max_sessions_per_run: z.number().int().min(1).max(200).default(40),
  chunk_characters: z.number().int().min(20_000).max(400_000).default(150_000),
  extract_effort: reasoningEffortSchema.default("medium"),
  verify_effort: reasoningEffortSchema.default("high"),
  // Codex models: extraction and verification carry nearly all tokens and stay on Luna; merge,
  // reconciliation and defense decide what joins or replaces Memory and use Terra (ADR-0157).
  model: z.string().min(1).default("gpt-6-luna"),
  judge_model: z.string().min(1).default(terraModelIdentity),
  // After merging, the judge model keeps only items of lasting value; the rest skip verification
  // and are not written as Memory. Runs the user asked for are not appraised (ADR-0177).
  appraise: z.boolean().default(true),
  // After verification, the judge model withdraws verifier rewrites that no longer say what the
  // original claim said; the original stands, unconfirmed (ADR-0183).
  check_refinements: z.boolean().default(true),
  // A short-lived note of where each Session's work stands, for the next Session (ADR-0164).
  recent_work: z.boolean().default(true),
  recent_work_idle_minutes: z.number().int().min(5).max(24 * 60).default(20),
  recent_work_days: z.number().int().min(1).max(30).default(7),
  // The catch-all Project (only root is the home directory or above) collects Sessions from every
  // unregistered non-Git directory and keeps global knowledge only; false stops scheduling its runs (ADR-0171).
  catch_all_projects: z.boolean().default(true),
  // Directories whose Sessions dreaming learns nothing from, such as the per-run workspaces an
  // application creates for evaluation ("~" expands to the home directory). A Project whose every
  // root lies at or under one gets no nightly run and no recent-work notes; capture, injection and
  // explicit runs are unchanged (ADR-0172).
  skip_roots: z.array(z.string().min(1)).max(20).default([]),
  // Systems the user retired (ADR-0165): extraction skips what only they hold, and an item whose
  // evidence lies only under their paths is dropped.
  retired: z.array(z.object({
    note: z.string().min(1).max(400),
    paths: z.array(z.string().min(1)).max(20).default([])
  }).strict()).max(20).default([]),
  verify_batch_size: z.number().int().min(1).max(8).default(3),
  verify_parallelism: z.number().int().min(1).max(6).default(3),
  // Retired and unused: nothing ever read it. Still accepted, with its old range, so existing files stay
  // valid; it is dropped from the parsed configuration below.
  fresh_days: z.number().int().min(1).max(90).optional(),
  // Machine-local agent skill directories searched as auto-loaded guidance ("~" expands to the home directory).
  host_skill_roots: z.array(z.string().min(1)).max(10).default([]),
  // User-wide instruction files every session loads (for example the agents' global AGENTS.md or
  // CLAUDE.md): knowledge they state is already known, and apply treats them as Human-authored.
  host_instruction_files: z.array(z.string().min(1)).max(10).default([]),
  // Suggest Global rules that hold in every session for those files (ADR-0181); never edits them.
  instruction_suggestions: z.boolean().default(true),
  // Once a week, draft merges of themes made of several agent-derived Memories in one hall, for the
  // user to accept or decline in the dashboard or `memstore merges` (ADR-0200).
  merge_suggestions: z.boolean().default(true),
  // Check each draft with an independent model and a value match, revise a failed one once, and
  // merge the drafts that pass without asking; the user sees and can undo them (ADR-0201). Off:
  // every draft waits for the user, as in ADR-0200.
  merge_auto: z.boolean().default(true),
  // The reviewer of merge drafts; the 2026-12-11 evaluation used gpt-6.2-sol at high effort.
  merge_check_model: z.string().min(1).default("gpt-6.2-sol"),
  // Codex home for dreaming's model calls ("~" expands to the home directory). When set it wins over
  // MEMSTORE_LUNA_CODEX_HOME, which setup writes into the Worker LaunchAgent; when absent the calls use
  // that variable, then `~/.codex` (resolveDreamingCodexHome). Setting it never creates the Luna adapter,
  // so legacy Luna governance and quality work stay off. Calls in `~/.codex` stay ephemeral; a home kept
  // for these calls keeps their session files (ADR-0189).
  codex_home: z.string().min(1).optional()
}).strict().transform(({ fresh_days: retired, ...configuration }) => {
  void retired;
  return configuration;
});

export type DreamingConfiguration = z.infer<typeof dreamingConfigurationSchema>;

export const defaultDreamingConfiguration: DreamingConfiguration = dreamingConfigurationSchema.parse({});

/**
 * The Codex home of dreaming's model calls: `[dreaming].codex_home` when the user set it, otherwise
 * the Worker's MEMSTORE_LUNA_CODEX_HOME, otherwise `~/.codex`.
 */
export function resolveDreamingCodexHome(
  configuration: Pick<DreamingConfiguration, "codex_home">,
  environment: Readonly<Record<string, string | undefined>> = process.env,
  userHome: string = homedir()
): string {
  if (configuration.codex_home !== undefined) return resolve(configuration.codex_home.replace(/^~(?=\/|$)/u, userHome));
  return resolve(environment.MEMSTORE_LUNA_CODEX_HOME ?? join(userHome, ".codex"));
}

/** `[dreaming].skip_roots` with "~" expanded and symlinks resolved, so they compare with canonical Project roots. */
export async function resolveSkipRoots(configuration: DreamingConfiguration): Promise<string[]> {
  return Promise.all(configuration.skip_roots.map(async (configured) => {
    const path = resolve(configured.replace(/^~(?=\/|$)/u, homedir()));
    return realpath(path).catch(() => path);
  }));
}

/** Whether a Project with these roots is skipped: it has roots and every one lies at or under a skip root. */
export function skippedRoots(roots: readonly string[], skipRoots: readonly string[]): boolean {
  if (roots.length === 0 || skipRoots.length === 0) return false;
  return roots.every((root) => skipRoots.some((skip) => root === skip || root.startsWith(skip.endsWith(sep) ? skip : `${skip}${sep}`)));
}

/** The Projects whose registered roots all lie under `[dreaming].skip_roots`. */
export async function skippedProjects(database: DatabaseSync, configuration: DreamingConfiguration): Promise<Set<string>> {
  const skipRoots = await resolveSkipRoots(configuration);
  if (skipRoots.length === 0) return new Set();
  const roots = new Map<string, string[]>();
  for (const row of database.prepare("SELECT project_id, canonical_root FROM project_roots").all()) {
    const projectId = String(row.project_id);
    roots.set(projectId, [...(roots.get(projectId) ?? []), String(row.canonical_root)]);
  }
  return new Set([...roots].filter(([, list]) => skippedRoots(list, skipRoots)).map(([projectId]) => projectId));
}

/**
 * Reads machine-local `[dreaming]`. A missing, unreadable or invalid section
 * leaves dreaming disabled so configuration errors never start model work.
 */
export async function readDreamingConfiguration(runtimeRoot: string): Promise<DreamingConfiguration> {
  try {
    const document = z.object({
      schema_version: z.literal(1),
      dreaming: dreamingConfigurationSchema.optional()
    }).loose().parse(parse(await readFile(join(runtimeRoot, "config.toml"), "utf8")));
    return document.dreaming ?? defaultDreamingConfiguration;
  } catch {
    return defaultDreamingConfiguration;
  }
}
