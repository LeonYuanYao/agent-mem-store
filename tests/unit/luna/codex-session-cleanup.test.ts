import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";

import { pruneCodexEvalSessions } from "../../../src/luna/codex-session-cleanup.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function writeSessionFile(filePath: string, content: string, mtime: Date): Promise<{ size: number; mtimeNs: number }> {
  await mkdir(join(filePath, ".."), { recursive: true });
  await writeFile(filePath, content, "utf8");
  await utimes(filePath, mtime, mtime);
  const stat = await lstat(filePath, { bigint: true });
  return { size: Number(stat.size), mtimeNs: Number(stat.mtimeNs) };
}

test("refuses the user's own ~/.codex home even with apply=true", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-codex-cleanup-user-"));
  roots.push(root);
  const userCodex = join(root, ".codex");
  const session = join(userCodex, "sessions", "2026", "11", "01", "rollout-old.jsonl");
  const oldTime = new Date("2026-11-01T00:00:00.000Z");
  const meta = await writeSessionFile(session, '{"type":"session_meta"}\n', oldTime);
  const snapshotPath = join(root, "ingest-file-snapshot.json");
  await writeFile(snapshotPath, JSON.stringify({
    version: 17,
    files: { [session]: { path: session, source: "codex", size: meta.size, mtime_ns: meta.mtimeNs, sessions: [{ sessionHash: "abc" }] } }
  }));

  const report = await pruneCodexEvalSessions({
    codexHome: userCodex,
    snapshotPath,
    userHome: root,
    retainDays: 14,
    apply: true,
    now: new Date("2026-12-14T10:00:00.000Z")
  });
  expect(report.state).toBe("skipped_user_codex_home");
  expect(report.deletedFiles).toBe(0);
  expect(existsSync(session)).toBe(true);
});

test("fails closed when kaboo snapshot is missing or invalid", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-codex-cleanup-nosnap-"));
  roots.push(root);
  const evalHome = join(root, ".codex-eval");
  const session = join(evalHome, "sessions", "2026", "11", "01", "rollout-old.jsonl");
  await writeSessionFile(session, '{"type":"session_meta"}\n', new Date("2026-11-01T00:00:00.000Z"));

  const missing = await pruneCodexEvalSessions({
    codexHome: evalHome,
    snapshotPath: join(root, "missing.json"),
    userHome: root,
    retainDays: 14,
    apply: true,
    now: new Date("2026-12-14T10:00:00.000Z")
  });
  expect(missing.state).toBe("snapshot_unavailable");
  expect(existsSync(session)).toBe(true);

  const corruptPath = join(root, "corrupt.json");
  await writeFile(corruptPath, "{not-valid-json");
  const corrupt = await pruneCodexEvalSessions({
    codexHome: evalHome,
    snapshotPath: corruptPath,
    userHome: root,
    retainDays: 14,
    apply: true,
    now: new Date("2026-12-14T10:00:00.000Z")
  });
  expect(corrupt.state).toBe("snapshot_unavailable");
  expect(existsSync(session)).toBe(true);
});

test("dry-run previews and apply deletes only old kaboo-verified files while keeping recent, mismatched, symlink, and non-session files", async () => {
  const root = await mkdtemp(join(tmpdir(), "memstore-codex-cleanup-ok-"));
  roots.push(root);
  const evalHome = join(root, ".codex-eval");
  const now = new Date("2026-12-14T10:00:00.000Z");
  const oldTime = new Date("2026-11-25T10:00:00.000Z");
  const recentTime = new Date("2026-12-10T10:00:00.000Z");

  // Eligible old verified session in its own date directory (directory should be pruned after apply).
  const eligible = join(evalHome, "sessions", "2026", "11", "25", "rollout-eligible.jsonl");
  const eligibleMeta = await writeSessionFile(eligible, '{"ok":true,"n":1}\n', oldTime);

  // Recent verified session (must be kept: tooRecent).
  const recent = join(evalHome, "sessions", "2026", "12", "10", "rollout-recent.jsonl");
  const recentMeta = await writeSessionFile(recent, '{"ok":true,"n":2}\n', recentTime);

  // Old session missing from snapshot (must be kept: notInSnapshot).
  const unseen = join(evalHome, "sessions", "2026", "11", "26", "rollout-unseen.jsonl");
  await writeSessionFile(unseen, '{"ok":true,"n":3}\n', oldTime);

  // Old session whose size grew after kaboo read it (must be kept: sizeMismatch).
  const grew = join(evalHome, "sessions", "2026", "11", "26", "rollout-grew.jsonl");
  const grewMeta = await writeSessionFile(grew, '{"ok":true,"n":4,"extra":true}\n', oldTime);

  // Old session whose mtime changed after kaboo read it (must be kept: mtimeMismatch).
  const touched = join(evalHome, "sessions", "2026", "11", "26", "rollout-touched.jsonl");
  const touchedMeta = await writeSessionFile(touched, '{"ok":true,"n":5}\n', oldTime);

  // Old session with empty parsed sessions list in snapshot (must be kept: emptySessions).
  const emptyParsed = join(evalHome, "sessions", "2026", "11", "26", "rollout-empty.jsonl");
  const emptyMeta = await writeSessionFile(emptyParsed, '{"ok":true,"n":6}\n', oldTime);

  // Symlink inside sessions/ pointing outside (must never be followed or deleted).
  const outsideTarget = join(root, "outside.jsonl");
  await writeFile(outsideTarget, '{"outside":true}\n');
  const linkPath = join(evalHome, "sessions", "2026", "11", "26", "rollout-link.jsonl");
  await symlink(outsideTarget, linkPath);

  // Non-session files & Codex SQLite DBs in evalHome (must never be touched).
  const authPath = join(evalHome, "auth.json");
  const stateDb = join(evalHome, "state_5.sqlite");
  await writeFile(authPath, "{}");
  await writeFile(stateDb, "sqlite-bytes-placeholder");

  const snapshotPath = join(root, "ingest-file-snapshot.json");
  await writeFile(snapshotPath, JSON.stringify({
    version: 17,
    files: {
      [eligible]: { path: eligible, source: "codex", size: eligibleMeta.size, mtime_ns: eligibleMeta.mtimeNs, sessions: [{ sessionHash: "s1" }] },
      [recent]: { path: recent, source: "codex", size: recentMeta.size, mtime_ns: recentMeta.mtimeNs, sessions: [{ sessionHash: "s2" }] },
      [grew]: { path: grew, source: "codex", size: grewMeta.size - 5, mtime_ns: grewMeta.mtimeNs, sessions: [{ sessionHash: "s4" }] },
      [touched]: { path: touched, source: "codex", size: touchedMeta.size, mtime_ns: touchedMeta.mtimeNs - 5_000_000_000, sessions: [{ sessionHash: "s5" }] },
      [emptyParsed]: { path: emptyParsed, source: "codex", size: emptyMeta.size, mtime_ns: emptyMeta.mtimeNs, sessions: [] }
    }
  }));
  // Ensure snapshot mtime is after all session files.
  await utimes(snapshotPath, now, now);

  // 1. Dry-run leaves every file on disk.
  const preview = await pruneCodexEvalSessions({
    codexHome: evalHome,
    snapshotPath,
    userHome: root,
    retainDays: 14,
    apply: false,
    now
  });
  expect(preview.state).toBe("ok");
  expect(preview.scannedFiles).toBe(6);
  expect(preview.eligibleFiles).toBe(1);
  expect(preview.eligibleBytes).toBe(eligibleMeta.size);
  expect(preview.deletedFiles).toBe(0);
  expect(preview.unmanagedStateBytes).toBe("sqlite-bytes-placeholder".length);
  expect(preview.skipped).toMatchObject({
    tooRecent: 1,
    notInSnapshot: 1,
    sizeMismatch: 1,
    mtimeMismatch: 1,
    emptySessions: 1,
    symlink: 1
  });
  expect(existsSync(eligible)).toBe(true);

  // 2. Apply deletes only the verified eligible file and prunes its now-empty date directory.
  const applied = await pruneCodexEvalSessions({
    codexHome: evalHome,
    snapshotPath,
    userHome: root,
    retainDays: 14,
    apply: true,
    now
  });
  expect(applied.state).toBe("ok");
  expect(applied.deletedFiles).toBe(1);
  expect(applied.deletedBytes).toBe(eligibleMeta.size);
  expect(applied.prunedEmptyDirs).toBe(1);
  expect(existsSync(eligible)).toBe(false);
  expect(existsSync(join(evalHome, "sessions", "2026", "11", "25"))).toBe(false);
  expect(existsSync(join(evalHome, "sessions"))).toBe(true);
  expect(existsSync(recent)).toBe(true);
  expect(existsSync(unseen)).toBe(true);
  expect(existsSync(grew)).toBe(true);
  expect(existsSync(touched)).toBe(true);
  expect(existsSync(emptyParsed)).toBe(true);
  expect(existsSync(outsideTarget)).toBe(true);
  expect(existsSync(authPath)).toBe(true);
  expect(existsSync(stateDb)).toBe(true);
});
