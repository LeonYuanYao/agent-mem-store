import { describe, expect, test } from "vitest";

import { dormantOf, hubsOf, relationRules, semanticRelations, type SemanticNode } from "../../../src/dashboard/api/relations.js";

const dimensions = 10;

/** Unit vector of `weights` over the first axes. */
function vector(weights: Readonly<Record<number, number>>): number[] {
  const values = Array.from({ length: dimensions }, (_, axis) => weights[axis] ?? 0);
  const length = Math.hypot(...values);
  return values.map((value) => value / length);
}

function build(entries: readonly (SemanticNode & { readonly vector: readonly number[] })[]): {
  readonly vectors: Float64Array;
  readonly nodes: SemanticNode[];
} {
  return {
    vectors: Float64Array.from(entries.flatMap((entry) => entry.vector)),
    nodes: entries.map(({ label, hall, human }) => ({ label, hall, human }))
  };
}

describe("semantic relations", () => {
  // cos(e1, e1 + 0.15 e2) = 0.989; cos(e3, e3 + 0.4 e4) = 0.928; cos(e7, e7 ± 0.35 e8) = 0.944 while
  // the two outer theme members are only 0.782 apart. Every other pair is orthogonal.
  const entries = [
    { label: "M:1", hall: "alpha", human: false, vector: vector({ 0: 1 }) },
    { label: "M:2", hall: "alpha", human: false, vector: vector({ 0: 1, 1: 0.15 }) },
    { label: "M:3", hall: "alpha", human: false, vector: vector({ 2: 1 }) },
    { label: "M:4", hall: "beta", human: true, vector: vector({ 2: 1, 3: 0.4 }) },
    { label: "M:5", hall: "alpha", human: true, vector: vector({ 4: 1 }) },
    { label: "M:6", hall: "beta", human: true, vector: vector({ 4: 1, 5: 0.4 }) },
    { label: "M:7", hall: "alpha", human: false, vector: vector({ 6: 1 }) },
    { label: "M:8", hall: "alpha", human: false, vector: vector({ 6: 1, 7: 0.35 }) },
    { label: "M:9", hall: "global", human: false, vector: vector({ 6: 1, 7: -0.35 }) },
    { label: "M:10", hall: "global", human: false, vector: vector({ 8: 1 }) }
  ] as const;

  test("finds duplicates, echoes across halls and themes of mutual neighbors", async () => {
    const { vectors, nodes } = build(entries);
    const result = await semanticRelations(vectors, dimensions, nodes);

    expect(result.duplicates).toEqual([{ a: "M:1", b: "M:2", similarity: 0.989 }]);
    // M:3/M:4 are in different halls and only one is Human-authored; M:5/M:6 are both Human-authored
    // (rules that share their form), so they are not an echo. M:7/M:9 is cross-hall too.
    expect(result.echoes).toEqual([
      { a: "M:7", b: "M:9", similarity: 0.944 },
      { a: "M:3", b: "M:4", similarity: 0.928 }
    ]);
    expect(result.themes).toEqual([{ center: "M:7", members: ["M:7", "M:8", "M:9"], halls: 2, cohesion: 0.944 }]);
  });

  test("lists each memory's nearest neighbors, most similar first", async () => {
    const { vectors, nodes } = build(entries);
    const result = await semanticRelations(vectors, dimensions, nodes);
    expect(Object.keys(result.neighbors)).toHaveLength(entries.length);
    for (const list of Object.values(result.neighbors)) {
      expect(list).toHaveLength(relationRules.neighborCount);
      expect(list.map((entry) => entry.similarity)).toEqual([...list.map((entry) => entry.similarity)].sort((left, right) => right - left));
    }
    expect(result.neighbors["M:1"]?.[0]).toEqual({ label: "M:2", similarity: 0.989 });
    expect(result.neighbors["M:7"]?.slice(0, 2).map((entry) => entry.label).sort()).toEqual(["M:8", "M:9"]);
  });

  test("two Human-authored rules never join a theme through each other", async () => {
    // H:1, H:2 and H:3 are mutual neighbors (0.99 alike) but all Human-authored: short rules that
    // share a phrasing. With one agent-derived Memory between them, only its own links count.
    const rules = [
      { label: "M:h1", hall: "global", human: true, vector: vector({ 0: 1, 1: 0.1 }) },
      { label: "M:h2", hall: "global", human: true, vector: vector({ 0: 1, 2: 0.1 }) },
      { label: "M:h3", hall: "global", human: true, vector: vector({ 0: 1, 3: 0.1 }) },
      { label: "M:a1", hall: "alpha", human: false, vector: vector({ 5: 1, 6: 0.1 }) },
      { label: "M:a2", hall: "alpha", human: false, vector: vector({ 5: 1, 7: 0.1 }) },
      { label: "M:a3", hall: "alpha", human: true, vector: vector({ 5: 1, 8: 0.1 }) }
    ];
    const { vectors, nodes } = build(rules);
    const result = await semanticRelations(vectors, dimensions, nodes);
    expect(result.themes.map((theme) => [...theme.members].sort())).toEqual([["M:a1", "M:a2", "M:a3"]]);
  });

  test("a pair that is similar but not each other's nearest neighbors is not a duplicate", async () => {
    // M:a is 0.96 like M:b and M:b is its nearest neighbor, but M:c, M:d and M:e are all nearer to M:b
    // (above 0.999), so M:a is outside M:b's top `duplicateRank` and the pair is not mutual.
    const crowd = [
      { label: "M:a", hall: "alpha", human: false, vector: vector({ 0: 1, 1: 0.29 }) },
      { label: "M:b", hall: "alpha", human: false, vector: vector({ 0: 1 }) },
      { label: "M:c", hall: "alpha", human: false, vector: vector({ 0: 1, 2: 0.02 }) },
      { label: "M:d", hall: "alpha", human: false, vector: vector({ 0: 1, 3: 0.03 }) },
      { label: "M:e", hall: "alpha", human: false, vector: vector({ 0: 1, 4: 0.04 }) }
    ];
    const { vectors, nodes } = build(crowd);
    const result = await semanticRelations(vectors, dimensions, nodes);
    const pairs = result.duplicates.map((pair) => [pair.a, pair.b].sort().join("-"));
    expect(pairs).not.toContain("M:a-M:b");
    expect(pairs).toContain("M:b-M:c");
  });
});

describe("usage relations", () => {
  test("hubs are memories injected together with at least two others", () => {
    const hubs = hubsOf([
      { a: "M:1", b: "M:2", count: 9, crossHall: false },
      { a: "M:1", b: "M:3", count: 2, crossHall: true },
      { a: "M:4", b: "M:5", count: 30, crossHall: false }
    ]);
    expect(hubs).toEqual([{ label: "M:1", partners: 2, count: 11 }]);
  });

  test("dormant memories were never injected and are older than the cutoff, split by whether retrieval offered them", () => {
    const now = "2026-12-10T00:00:00.000Z";
    const day = (days: number): string => new Date(Date.parse(now) - days * 86_400_000).toISOString();
    const memories = new Map([
      ["a", { label: "M:1", ref: 1, createdAt: day(45), injections: { count: 0, lastAt: null } }],
      ["b", { label: "M:2", ref: 2, createdAt: day(90), injections: { count: 0, lastAt: null } }],
      ["c", { label: "M:3", ref: 3, createdAt: day(90), injections: { count: 4, lastAt: day(2) } }],
      ["d", { label: "M:4", ref: 4, createdAt: day(relationRules.dormantDays - 1), injections: { count: 0, lastAt: null } }],
      ["e", { label: "M:5", ref: 5, createdAt: null, injections: { count: 0, lastAt: null } }]
    ]);
    expect(dormantOf(memories, now, new Map())).toEqual({ total: 2, unseen: ["M:2", "M:1"], passedOver: [] });
    const offered = new Map([["a", { jevRejected: 3, otherOmitted: 5 }], ["c", { jevRejected: 9, otherOmitted: 0 }]]);
    expect(dormantOf(memories, now, offered)).toEqual({
      total: 2, unseen: ["M:2"], passedOver: [{ label: "M:1", jevRejected: 3, otherOmitted: 5 }]
    });
  });
});
