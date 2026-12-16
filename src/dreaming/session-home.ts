import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { isCatchAllRoot } from "./tier.js";

/**
 * Shared Session home resolution for dreaming eligibility, nightly scheduling
 * and recent-work notes (ADR-0209).
 *
 * A Session's home Project is decided in order:
 * 1. An explicit session route in `state/session-projects/*.json`, if valid and
 *    pointing to an existing Project.
 * 2. The first non-null `capture_events.project_id` that is NOT a catch-all
 *    Project (`isCatchAllRoot`), ordered by `(created_at, event_id)` — so a
 *    Session that started before its non-Git Project was registered falls
 *    forward to the real Project without rewriting immutable capture history,
 *    while real-to-real `cd` into a nested repository still stays with the
 *    starting Project and `skip_roots` / temporary roots are never skipped.
 * 3. Otherwise, the first non-null `capture_events.project_id` (preserving
 *    catch-all Sessions when `[dreaming].catch_all_projects` is true).
 */

const routeFileSchema = z.object({
  schemaVersion: z.literal(1),
  sessionId: z.string().min(1),
  projectId: z.string().regex(/^msproj_[0-9a-f-]{36}$/u),
  displayName: z.string().min(1),
  updatedAt: z.iso.datetime()
});

export interface SessionHomeParams {
  readonly routesJson: string;
  readonly catchAllJson: string;
  readonly catchAllSet: ReadonlySet<string>;
  readonly invalidRoutes: number;
}

/** Projects whose registered roots are non-empty and all satisfy `isCatchAllRoot`. */
export function catchAllProjectIds(database: DatabaseSync, home: string = homedir()): string[] {
  const roots = new Map<string, string[]>();
  for (const row of database.prepare("SELECT project_id, canonical_root FROM project_roots").all()) {
    const projectId = String(row.project_id);
    roots.set(projectId, [...(roots.get(projectId) ?? []), String(row.canonical_root)]);
  }
  const result: string[] = [];
  for (const [projectId, list] of roots) {
    if (list.length > 0 && list.every((root) => isCatchAllRoot(root, home))) {
      result.push(projectId);
    }
  }
  return result;
}

/**
 * Reads explicit session routes from `state/session-projects/*.json` once per
 * scheduling or worker step. Malformed files or routes pointing to deleted
 * Projects are counted and ignored so one broken file never stalls dreaming.
 */
async function readValidSessionRoutes(
  database: DatabaseSync,
  runtimeRoot: string
): Promise<{ readonly routes: Record<string, string>; readonly invalidRoutes: number }> {
  const directory = join(runtimeRoot, "state", "session-projects");
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return { routes: {}, invalidRoutes: 0 };
  }
  const jsonFiles = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".json"));
  if (jsonFiles.length === 0) return { routes: {}, invalidRoutes: 0 };
  const validProjects = new Set(
    database.prepare("SELECT project_id FROM projects").all().map((row) => String(row.project_id))
  );
  const routes: Record<string, string> = {};
  let invalidRoutes = 0;
  for (const entry of jsonFiles) {
    try {
      const parsed = routeFileSchema.safeParse(JSON.parse(await readFile(join(directory, entry.name), "utf8")));
      if (!parsed.success) {
        invalidRoutes += 1;
        continue;
      }
      const expectedName = `${createHash("sha256").update(parsed.data.sessionId).digest("hex")}.json`;
      if (entry.name !== expectedName || !validProjects.has(parsed.data.projectId)) {
        invalidRoutes += 1;
        continue;
      }
      routes[parsed.data.sessionId] = parsed.data.projectId;
    } catch {
      invalidRoutes += 1;
    }
  }
  return { routes, invalidRoutes };
}

/** Precomputes JSON bind parameters for `sessionHomeSql`. */
export async function sessionHomeParams(
  database: DatabaseSync,
  runtimeRoot: string,
  home: string = homedir()
): Promise<SessionHomeParams> {
  const [{ routes, invalidRoutes }, catchAll] = await Promise.all([
    readValidSessionRoutes(database, runtimeRoot),
    Promise.resolve(catchAllProjectIds(database, home))
  ]);
  return {
    routesJson: JSON.stringify(routes),
    catchAllJson: JSON.stringify(catchAll),
    catchAllSet: new Set(catchAll),
    invalidRoutes
  };
}

/**
 * SQL expression computing one Session's home `project_id`.
 * Expects two positional `?` bindings in order: `(routesJson, catchAllJson)`.
 */
export function sessionHomeSql(sessionIdExpr: string): string {
  return `COALESCE(
    (SELECT r.value FROM json_each(?) r WHERE r.key = ${sessionIdExpr}),
    (SELECT e.project_id FROM capture_events e
     WHERE e.session_id = ${sessionIdExpr} AND e.project_id IS NOT NULL
       AND e.project_id NOT IN (SELECT value FROM json_each(?))
     ORDER BY e.created_at, e.event_id LIMIT 1),
    (SELECT e.project_id FROM capture_events e
     WHERE e.session_id = ${sessionIdExpr} AND e.project_id IS NOT NULL
     ORDER BY e.created_at, e.event_id LIMIT 1)
  )`;
}
