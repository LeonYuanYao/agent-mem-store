/**
 * Safe cleanup for dedicated Codex model-call session files (`~/.codex-eval/sessions`, ADR-0189, ADR-0207).
 *
 * Previews by default; pass `--apply` to delete `.jsonl` rollout files that are both:
 *   1. older than `--retain-days` (default 14 days), and
 *   2. recorded in kaboo's `ingest-file-snapshot.json` at their exact final size and mtime
 *      with at least one parsed Codex session.
 *
 * Refuses the user's own `~/.codex`, refuses missing or invalid kaboo snapshots, never
 * moves or renames files, and never touches auth/config/SQLite files.
 *
 *   tsx scripts/prune-codex-eval-sessions.ts [--codex-home DIR] [--snapshot FILE] [--retain-days 14] [--json]
 *   tsx scripts/prune-codex-eval-sessions.ts --apply [--retain-days 14]
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { readDreamingConfiguration, resolveDreamingCodexHome } from "../src/dreaming/config.js";
import {
  DEFAULT_CODEX_EVAL_RETAIN_DAYS,
  defaultKabooSnapshotPath,
  pruneCodexEvalSessions
} from "../src/luna/codex-session-cleanup.js";

const { values } = parseArgs({
  options: {
    runtime: { type: "string" },
    "codex-home": { type: "string" },
    snapshot: { type: "string" },
    "retain-days": { type: "string", default: String(DEFAULT_CODEX_EVAL_RETAIN_DAYS) },
    apply: { type: "boolean", default: false },
    json: { type: "boolean", default: false }
  }
});

const retainDays = Number(values["retain-days"]);
if (!Number.isInteger(retainDays) || retainDays < 1) {
  throw new Error(`--retain-days must be a positive integer; received "${values["retain-days"]}".`);
}

const runtimeRoot = resolve(
  (values.runtime ?? join(homedir(), "Library", "Application Support", "MemStore")).replace(/^~(?=\/|$)/u, homedir())
);

async function resolveTargetCodexHome(): Promise<string> {
  if (values["codex-home"] !== undefined) {
    return resolve(values["codex-home"].replace(/^~(?=\/|$)/u, homedir()));
  }
  try {
    const dreaming = await readDreamingConfiguration(runtimeRoot);
    return resolveDreamingCodexHome(dreaming);
  } catch {
    return resolve(join(homedir(), ".codex-eval"));
  }
}

const codexHome = await resolveTargetCodexHome();
const snapshotPath = values.snapshot ?? defaultKabooSnapshotPath();

const report = await pruneCodexEvalSessions({
  codexHome,
  snapshotPath,
  retainDays,
  apply: values.apply
});

if (values.json) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  const mb = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  const lines = [
    `Codex eval session cleanup (${report.apply ? "APPLY" : "DRY-RUN"}) — state: ${report.state}`,
    `  codex_home : ${report.codexHome}`,
    `  snapshot   : ${report.snapshotPath}`,
    `  retain_days: ${String(report.retainDays)} (cutoff ${report.cutoffIso})`,
    `  scanned    : ${String(report.scannedFiles)} files (${mb(report.scannedBytes)})`,
    `  eligible   : ${String(report.eligibleFiles)} files (${mb(report.eligibleBytes)})` +
      (report.oldestEligibleAt !== undefined && report.newestEligibleAt !== undefined
        ? ` [${report.oldestEligibleAt.slice(0, 10)} .. ${report.newestEligibleAt.slice(0, 10)}]`
        : ""),
    ...(report.apply
      ? [`  deleted    : ${String(report.deletedFiles)} files (${mb(report.deletedBytes)}), pruned ${String(report.prunedEmptyDirs)} empty dirs`]
      : ["  deleted    : 0 files (preview only; pass --apply to delete)"]),
    `  skipped    : tooRecent=${String(report.skipped.tooRecent)}, notInSnapshot=${String(report.skipped.notInSnapshot)}, sizeMismatch=${String(report.skipped.sizeMismatch)}, mtimeMismatch=${String(report.skipped.mtimeMismatch)}, emptySessions=${String(report.skipped.emptySessions)}, symlink=${String(report.skipped.symlink)}`,
    `  untouched  : Codex SQLite state DBs ${mb(report.unmanagedStateBytes)} (not managed by this script)`
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

if (report.state !== "ok") process.exitCode = 1;
