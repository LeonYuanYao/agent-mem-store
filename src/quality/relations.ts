/**
 * Semantic relationships between active Memories, from the retrieval index's vectors alone: no
 * model call and nothing written. The dashboard's 3D palace shows them (ADR-0199) and the weekly
 * merge suggestions start from the themes (ADR-0200).
 *
 * - similar pairs: near-identical embeddings that are each other's nearest neighbors. Most are
 *   facets of one topic that dreaming's reconciliation already judged to be different facts; a few
 *   are the same fact written twice;
 * - echoes: the same knowledge in two halls (a Project and Global, or two Projects);
 * - themes: groups of mutual semantic neighbors;
 * - neighbors: each Memory's nearest others.
 *
 * Similarities are cosine similarities of the retrieval embeddings (multilingual E5, where
 * unrelated texts still score about 0.85), so every rule also asks for mutual nearest-neighbor
 * rank: an absolute threshold alone links texts that share only their form. For the same reason
 * two Human-authored Memories never form an echo or join a theme through each other: short
 * hand-written rules resemble each other by their phrasing.
 */

export const semanticRules = {
  /** Similar pairs: at least this similar and within each other's top `duplicateRank` neighbors. */
  duplicateSimilarity: 0.95,
  duplicateRank: 3,
  /** Echoes: different halls, at least this similar, mutual top `echoRank`; not both Human-authored. */
  echoSimilarity: 0.92,
  echoRank: 3,
  /** Themes: connected components of mutual top-`themeRank` neighbors at least this similar, not both Human-authored. */
  themeSimilarity: 0.925,
  themeRank: 5,
  themeMinimumSize: 3,
  /** Nearest neighbors returned per Memory, for the selected Memory's links. */
  neighborCount: 5
} as const;

/** Above this many Memories the pairwise pass (n² dot products) is skipped. */
export const maximumSemanticMemories = 3_000;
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
  readonly similarity: number;
}

export interface Theme {
  /** The member most similar to the others, which names the theme. */
  readonly center: string;
  readonly members: readonly string[];
  /** How many halls the members live in. */
  readonly halls: number;
  /** Mean similarity of the members to the center. */
  readonly cohesion: number;
}

export interface SemanticRelations {
  readonly duplicates: readonly SimilarPair[];
  readonly echoes: readonly SimilarPair[];
  readonly themes: readonly Theme[];
  readonly neighbors: Readonly<Record<string, readonly { readonly label: string; readonly similarity: number }[]>>;
}

export const emptySemanticRelations: SemanticRelations = { duplicates: [], echoes: [], themes: [], neighbors: {} };

const round = (value: number): number => Math.round(value * 1000) / 1000;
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
  // Each row keeps its `keptNeighbors` most similar others, most similar first.
  const top: { index: number; similarity: number }[][] = nodes.map(() => []);
  const offer = (row: number, index: number, similarity: number): void => {
    const list = top[row] ?? [];
    if (list.length === keptNeighbors && similarity <= (list.at(-1)?.similarity ?? -Infinity)) return;
    let position = list.length;
    while (position > 0 && (list[position - 1]?.similarity ?? -Infinity) < similarity) position -= 1;
    list.splice(position, 0, { index, similarity });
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
    for (let right = left + 1; right < count; right += 1) {
      const similarity = dot(left, right);
      offer(left, right, similarity);
      offer(right, left, similarity);
    }
    if (left % 64 === 63) await yieldToEventLoop();
  }
  const rank = (row: number, index: number): number => (top[row] ?? []).findIndex((entry) => entry.index === index);
  const mutual = (left: number, right: number, within: number): boolean => {
    const leftRank = rank(left, right);
    const rightRank = rank(right, left);
    return leftRank >= 0 && leftRank < within && rightRank >= 0 && rightRank < within;
  };
  const bothHuman = (left: number, right: number): boolean => nodes[left]?.human === true && nodes[right]?.human === true;
  const label = (index: number): string => nodes[index]?.label ?? "";

  const duplicates: SimilarPair[] = [];
  const echoes: SimilarPair[] = [];
  const seen = new Set<string>();
  for (let row = 0; row < count; row += 1) {
    for (const { index, similarity } of top[row] ?? []) {
      const key = row < index ? `${String(row)}:${String(index)}` : `${String(index)}:${String(row)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const [a, b] = row < index ? [row, index] : [index, row];
      const pair = { a: label(a), b: label(b), similarity: round(similarity) };
      if (similarity >= semanticRules.duplicateSimilarity && mutual(a, b, semanticRules.duplicateRank)) {
        duplicates.push(pair);
      } else if (
        similarity >= semanticRules.echoSimilarity && nodes[a]?.hall !== nodes[b]?.hall &&
        !bothHuman(a, b) && mutual(a, b, semanticRules.echoRank)
      ) {
        echoes.push(pair);
      }
    }
  }
  const bySimilarity = (left: SimilarPair, right: SimilarPair): number =>
    right.similarity - left.similarity || left.a.localeCompare(right.a) || left.b.localeCompare(right.b);
  duplicates.sort(bySimilarity);
  echoes.sort(bySimilarity);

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
    for (const { index, similarity } of (top[row] ?? []).slice(0, semanticRules.themeRank)) {
      if (similarity < semanticRules.themeSimilarity || bothHuman(row, index) || !mutual(row, index, semanticRules.themeRank)) continue;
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
      cohesion: round(best / (members.length - 1))
    });
  }
  themes.sort((left, right) => right.members.length - left.members.length || right.cohesion - left.cohesion || left.center.localeCompare(right.center));

  const neighbors: Record<string, { label: string; similarity: number }[]> = {};
  for (let row = 0; row < count; row += 1) {
    neighbors[label(row)] = (top[row] ?? []).slice(0, semanticRules.neighborCount)
      .map((entry) => ({ label: label(entry.index), similarity: round(entry.similarity) }));
  }
  return { duplicates, echoes, themes: themes.slice(0, options.themeLimit ?? themeLimit), neighbors };
}
