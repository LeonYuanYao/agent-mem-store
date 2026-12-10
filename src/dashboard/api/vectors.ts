import { readActiveIndex as readActiveIndexFrom, type ActiveIndex } from "../../retrieval/index-vectors.js";
import type { DashboardContext } from "../context.js";

/**
 * The active retrieval index's embedding vectors, shared by the semantic star map
 * (layout) and the 3D palace (relationships). Read-only; the reading itself lives in
 * [retrieval/index-vectors.ts](../../retrieval/index-vectors.ts).
 */

export { readVectors, vectorSetKey, type ActiveIndex } from "../../retrieval/index-vectors.js";

/** The complete active index revision and its documents; undefined before the first build. */
export function readActiveIndex(context: DashboardContext): Promise<ActiveIndex | undefined> {
  return context.read((database) => readActiveIndexFrom(database));
}
