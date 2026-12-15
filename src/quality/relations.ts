/**
 * Semantic relationships between active Memories, from the retrieval index's vectors alone: no
 * model call and nothing written. The dashboard's 3D palace shows them (ADR-0199, ADR-0208) and
 * the weekly merge suggestions start from the themes (ADR-0200).
 *
 * - similar pairs: same-hall Memories with high centered similarity that are each other's nearest
 *   neighbors. Most are facets of one topic that dreaming's reconciliation already judged to be
 *   different facts; a few are the same fact written twice;
 * - echoes: cross-hall Memories with high centered similarity that are each other's nearest
 *   neighbors — either the same knowledge written twice or a Memory placed in the wrong hall;
 * - themes: groups of mutual raw semantic neighbors (kept on raw cosine so weekly automatic
 *   merging stays calibrated to ADR-0200/0201);
 * - neighbors: each Memory's nearest others by centered similarity.
 *
 * Multilingual E5 vectors are strongly anisotropic (the corpus mean has norm ~0.92 and unrelated
 * pairs still score ~0.85 raw cosine), so pairs and neighbors subtract the active corpus mean
 * vector before computing cosine similarity (`score`: ~0 = unrelated, 1 = identical; ADR-0208).
 * Every pair rule also requires mutual top-`pairRank` centered rank, and two Human-authored
 * Memories require `humanPairScore` in either bucket so short hand-written rules do not match by
 * phrasing alone.
 */

export const semanticRules = {
  /** Similar pairs: same hall, rounded centered score at least this, mutual top `pairRank`. */
  duplicateScore: 0.65,
  /** Echoes: different halls, rounded centered score at least this, mutual top `pairRank`. */
  echoScore: 0.55,
  /** Two Human-authored Memories require at least this rounded centered score in either bucket. */
  humanPairScore: 0.8,
  /** Similar pairs and echoes both require mutual top-`pairRank` centered neighbors. */
  pairRank: 3,
  /** Themes: connected components of mutual top-`themeRank` raw neighbors at least this similar, not both Human-authored. */
  themeSimilarity: 0.925,
  themeRank: 5,
  themeMinimumSize: 3,
  /** Nearest neighbors returned per Memory, for the selected Memory's links. */
  neighborCount: 5
} as const;

/** Above this many Memories the pairwise pass (n² dot products) is skipped. */
export const maximumSemanticMemories = 3_000;
/** Rows whose centered residual norm falls below this are skipped (no meaningful direction left). */
export const minimumCenteredNorm = 1e-6;
const keptNeighbors = 10;
const themeLimit = 40;

export interface SemanticNode {
  readonly label: string;
  /** `global` or the Project ID. */
  readonly hall: string;
  readonly human: boolean;
}

export interface SimilarPair {
  readonly a: string;
  readonly b: string;
  /** Mean-centered cosine similarity, rounded to 3 decimals (ADR-0208). */
  readonly score: number;
  /** Raw cosine similarity over the index vectors, rounded to 3 decimals. */
  readonly similarity: number;
}

export interface SemanticNeighbor {
  readonly label: string;
  readonly score: number;
  readonly similarity: number;
}

export interface Theme {
  /** The member most similar to the others, which names the theme. */
  readonly center: string;
  readonly members: readonly string[];
  /** How many halls the members live in. */
  readonly halls: number;
  /** Mean raw similarity of the members to the center. */
  readonly cohesion: number;
}

export interface SemanticRelations {
  readonly duplicates: readonly SimilarPair[];
  readonly echoes: readonly SimilarPair[];
  readonly themes: readonly Theme[];
  readonly neighbors: Readonly<Record<string, readonly SemanticNeighbor[]>>;
}

export interface VectorCentering {
  readonly dimensions: number;
  readonly mean: Float64Array;
  readonly meanNormSquared: number;
}

export interface CenteredRowStats {
  readonly dotMean: number;
  readonly residualNorm: number;
}

export const emptySemanticRelations: SemanticRelations = { duplicates: [], echoes: [], themes: [], neighbors: {} };

export function roundScore(value: number): number {
  const rounded = Math.round(value * 1000) / 1000;
  return rounded === 0 ? 0 : rounded;
}

/**
 * Computes the corpus mean vector over `rows` (or every row when omitted) of a row-major vector
 * table. Shared with `GET /api/memories/:ref` so palace and detail pages always use identical
 * centering over the active indexed Memory set (ADR-0208).
 */
export function vectorCentering(
  vectors: Float64Array | Float32Array,
  dimensions: number,
  rows?: readonly number[]
): VectorCentering {
  const mean = new Float64Array(dimensions);
  const count = rows === undefined ? Math.floor(vectors.length / dimensions) : rows.length;
  if (count > 0) {
    for (let position = 0; position < count; position += 1) {
      const row = rows === undefined ? position : (rows[position] ?? 0);
      const base = row * dimensions;
      for (let column = 0; column < dimensions; column += 1) {
        mean[column] = (mean[column] ?? 0) + (vectors[base + column] ?? 0);
      }
    }
    for (let column = 0; column < dimensions; column += 1) {
      mean[column] = (mean[column] ?? 0) / count;
    }
  }
  let meanNormSquared = 0;
  for (let column = 0; column < dimensions; column += 1) {
    const value = mean[column] ?? 0;
    meanNormSquared += value * value;
  }
  return { dimensions, mean, meanNormSquared };
}

/**
 * Projection onto the corpus mean (`dot(v, mean)`) and residual norm (`‖v - mean‖`) for one row.
 * Computing residual norm directly avoids catastrophic cancellation near zero and Float32 drift.
 */
export function centeredStats(
  vectors: Float64Array | Float32Array,
  row: number,
  centering: VectorCentering
): CenteredRowStats {
  const { dimensions, mean } = centering;
  const base = row * dimensions;
  let dotMean = 0;
  let residualSquared = 0;
  for (let column = 0; column < dimensions; column += 1) {
    const value = vectors[base + column] ?? 0;
    const meanValue = mean[column] ?? 0;
    dotMean += value * meanValue;
    const diff = value - meanValue;
    residualSquared += diff * diff;
  }
  return { dotMean, residualNorm: Math.sqrt(residualSquared) };
}

/**
 * Mean-centered cosine similarity derived algebraically from the raw dot product `dot(v_a, v_b)`
 * and both rows' centered stats. Returns `null` when either row has negligible residual norm.
 */
export function centeredCosine(
  rawDot: number,
  left: CenteredRowStats,
  right: CenteredRowStats,
  centering: VectorCentering
): number | null {
  if (left.residualNorm < minimumCenteredNorm || right.residualNorm < minimumCenteredNorm) return null;
  const value = (rawDot - left.dotMean - right.dotMean + centering.meanNormSquared) / (left.residualNorm * right.residualNorm);
  return Math.max(-1, Math.min(1, value));
}

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

/**
 * The semantic relations of `nodes`, whose vectors are rows of `vectors` (unit length, as the
 * retrieval index stores them). Deterministic; yields to the event loop while it works. Returns the
 * 40 largest themes unless `themeLimit` says otherwise.
 */
export async function semanticRelations(
  vectors: Float64Array,
  dimensions: number,
  nodes: readonly SemanticNode[],
  options: { readonly themeLimit?: number } = {}
): Promise<SemanticRelations> {
  const count = nodes.length;
  const centering = vectorCentering(vectors, dimensions);
  const stats = nodes.map((_, row) => centeredStats(vectors, row, centering));

  // Raw top-10 kept exclusively for themes (unchanged from ADR-0199/0200).
  const rawTop: { index: number; similarity: number }[][] = nodes.map(() => []);
  // Centered top-10 used for duplicates, echoes and neighbors (ADR-0208).
  const scoreTop: { index: number; score: number; similarity: number }[][] = nodes.map(() => []);

  const offerRaw = (row: number, index: number, similarity: number): void => {
    const list = rawTop[row] ?? [];
    if (list.length === keptNeighbors && similarity <= (list.at(-1)?.similarity ?? -Infinity)) return;
    let position = list.length;
    while (position > 0 && (list[position - 1]?.similarity ?? -Infinity) < similarity) position -= 1;
    list.splice(position, 0, { index, similarity });
    if (list.length > keptNeighbors) list.pop();
  };
  const offerScore = (row: number, index: number, score: number, similarity: number): void => {
    const list = scoreTop[row] ?? [];
    if (list.length === keptNeighbors && score <= (list.at(-1)?.score ?? -Infinity)) return;
    let position = list.length;
    while (position > 0 && (list[position - 1]?.score ?? -Infinity) < score) position -= 1;
    list.splice(position, 0, { index, score, similarity });
    if (list.length > keptNeighbors) list.pop();
  };
  const dot = (left: number, right: number): number => {
    let sum = 0;
    const leftBase = left * dimensions;
    const rightBase = right * dimensions;
    for (let column = 0; column < dimensions; column += 1) sum += (vectors[leftBase + column] ?? 0) * (vectors[rightBase + column] ?? 0);
    return sum;
  };
  for (let left = 0; left < count; left += 1) {
    const leftStats = stats[left];
    for (let right = left + 1; right < count; right += 1) {
      const similarity = dot(left, right);
      offerRaw(left, right, similarity);
      offerRaw(right, left, similarity);
      const rightStats = stats[right];
      if (leftStats !== undefined && rightStats !== undefined) {
        const centered = centeredCosine(similarity, leftStats, rightStats, centering);
        if (centered !== null) {
          offerScore(left, right, centered, similarity);
          offerScore(right, left, centered, similarity);
        }
      }
    }
    if (left % 64 === 63) await yieldToEventLoop();
  }
  const rawRank = (row: number, index: number): number => (rawTop[row] ?? []).findIndex((entry) => entry.index === index);
  const mutualRaw = (left: number, right: number, within: number): boolean => {
    const leftRank = rawRank(left, right);
    const rightRank = rawRank(right, left);
    return leftRank >= 0 && leftRank < within && rightRank >= 0 && rightRank < within;
  };
  const scoreRank = (row: number, index: number): number => (scoreTop[row] ?? []).findIndex((entry) => entry.index === index);
  const mutualScore = (left: number, right: number, within: number): boolean => {
    const leftRank = scoreRank(left, right);
    const rightRank = scoreRank(right, left);
    return leftRank >= 0 && leftRank < within && rightRank >= 0 && rightRank < within;
  };
  const bothHuman = (left: number, right: number): boolean => nodes[left]?.human === true && nodes[right]?.human === true;
  const label = (index: number): string => nodes[index]?.label ?? "";

  const duplicates: SimilarPair[] = [];
  const echoes: SimilarPair[] = [];
  const seen = new Set<string>();
  for (let row = 0; row < count; row += 1) {
    for (const { index, score: rawScore, similarity: rawSimilarity } of scoreTop[row] ?? []) {
      const key = row < index ? `${String(row)}:${String(index)}` : `${String(index)}:${String(row)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const [a, b] = row < index ? [row, index] : [index, row];
      if (!mutualScore(a, b, semanticRules.pairRank)) continue;
      const score = roundScore(rawScore);
      if (bothHuman(a, b) && score < semanticRules.humanPairScore) continue;
      const sameHall = nodes[a]?.hall === nodes[b]?.hall;
      const threshold = sameHall ? semanticRules.duplicateScore : semanticRules.echoScore;
      if (score < threshold) continue;
      const pair: SimilarPair = { a: label(a), b: label(b), score, similarity: roundScore(rawSimilarity) };
      if (sameHall) duplicates.push(pair);
      else echoes.push(pair);
    }
  }
  const byScore = (left: SimilarPair, right: SimilarPair): number =>
    right.score - left.score || right.similarity - left.similarity || left.a.localeCompare(right.a) || left.b.localeCompare(right.b);
  duplicates.sort(byScore);
  echoes.sort(byScore);

  const parent = nodes.map((_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (parent[root] !== root) root = parent[root] ?? root;
    while (parent[index] !== root) {
      const next = parent[index] ?? root;
      parent[index] = root;
      index = next;
    }
    return root;
  };
  for (let row = 0; row < count; row += 1) {
    for (const { index, similarity } of (rawTop[row] ?? []).slice(0, semanticRules.themeRank)) {
      if (similarity < semanticRules.themeSimilarity || bothHuman(row, index) || !mutualRaw(row, index, semanticRules.themeRank)) continue;
      const rootRow = find(row);
      const rootIndex = find(index);
      if (rootRow !== rootIndex) parent[Math.max(rootRow, rootIndex)] = Math.min(rootRow, rootIndex);
    }
  }
  const components = new Map<number, number[]>();
  for (let row = 0; row < count; row += 1) {
    const root = find(row);
    const members = components.get(root) ?? [];
    members.push(row);
    components.set(root, members);
  }
  const themes: Theme[] = [];
  for (const members of components.values()) {
    if (members.length < semanticRules.themeMinimumSize) continue;
    let center = members[0] ?? 0;
    let best = -Infinity;
    for (const candidate of members) {
      let total = 0;
      for (const other of members) if (other !== candidate) total += dot(candidate, other);
      if (total > best) {
        best = total;
        center = candidate;
      }
    }
    themes.push({
      center: label(center),
      members: [center, ...members.filter((member) => member !== center)].map(label),
      halls: new Set(members.map((member) => nodes[member]?.hall)).size,
      cohesion: roundScore(best / (members.length - 1))
    });
  }
  themes.sort((left, right) => right.members.length - left.members.length || right.cohesion - left.cohesion || left.center.localeCompare(right.center));

  const neighbors: Record<string, SemanticNeighbor[]> = {};
  for (let row = 0; row < count; row += 1) {
    neighbors[label(row)] = (scoreTop[row] ?? []).slice(0, semanticRules.neighborCount)
      .map((entry) => ({ label: label(entry.index), score: roundScore(entry.score), similarity: roundScore(entry.similarity) }));
  }
  return { duplicates, echoes, themes: themes.slice(0, options.themeLimit ?? themeLimit), neighbors };
}
