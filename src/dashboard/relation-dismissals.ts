import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { z } from "zod";

/**
 * Pairs the user marked 「不是一回事」 in the 3D palace (ADR-0200): a similar pair or an echo that
 * is not the same knowledge. They are left out of `GET /api/map/relations` from then on. This is
 * the dashboard's own state, kept in the runtime; nothing about the Memories changes.
 */

export const dismissibleKinds = ["duplicate", "echo"] as const;
export type DismissibleKind = (typeof dismissibleKinds)[number];

const stateSchema = z.object({
  version: z.literal(1),
  /** `<memory id>|<memory id>` (sorted) to when and as what the pair was dismissed. */
  pairs: z.record(z.string(), z.object({ kind: z.enum(dismissibleKinds), at: z.string() }))
});
export type RelationDismissals = z.infer<typeof stateSchema>;

export function relationDismissalsPath(runtimeRoot: string): string {
  return join(runtimeRoot, "state", "dashboard-relation-dismissals.json");
}

export const pairKey = (left: string, right: string): string => (left < right ? `${left}|${right}` : `${right}|${left}`);

export async function readRelationDismissals(runtimeRoot: string): Promise<RelationDismissals> {
  const text = await readFile(relationDismissalsPath(runtimeRoot), "utf8").catch(() => undefined);
  if (text === undefined) return { version: 1, pairs: {} };
  try {
    const parsed = stateSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : { version: 1, pairs: {} };
  } catch {
    return { version: 1, pairs: {} };
  }
}

async function write(runtimeRoot: string, state: RelationDismissals): Promise<void> {
  const path = relationDismissalsPath(runtimeRoot);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(`${path}.tmp`, `${JSON.stringify(state, null, 1)}\n`, { mode: 0o600 });
  await rename(`${path}.tmp`, path);
}

/** Records that the two Memories are not the same knowledge; true when the pair was not dismissed yet. */
export async function dismissRelation(request: {
  readonly runtimeRoot: string; readonly left: string; readonly right: string; readonly kind: DismissibleKind; readonly now: string;
}): Promise<boolean> {
  const state = await readRelationDismissals(request.runtimeRoot);
  const key = pairKey(request.left, request.right);
  if (state.pairs[key] !== undefined) return false;
  await write(request.runtimeRoot, { version: 1, pairs: { ...state.pairs, [key]: { kind: request.kind, at: request.now } } });
  return true;
}

/** Shows every dismissed pair again; returns how many there were. */
export async function clearRelationDismissals(runtimeRoot: string): Promise<number> {
  const state = await readRelationDismissals(runtimeRoot);
  const count = Object.keys(state.pairs).length;
  if (count > 0) await write(runtimeRoot, { version: 1, pairs: {} });
  return count;
}
