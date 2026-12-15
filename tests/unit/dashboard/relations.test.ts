import { describe, expect, test } from "vitest";

import { dormantOf, hubsOf, relationRules, semanticRelations, type SemanticNode } from "../../../src/dashboard/api/relations.js";
import { centeredCosine, centeredStats, roundScore, vectorCentering } from "../../../src/quality/relations.js";

const dimensions = 18;
const commonWeight = 0.92;
const residualScale = Math.sqrt(1 - commonWeight * commonWeight);

/** Unit vector over `dimensions` axes. */
function unit(weights: Readonly<Record<number, number>>): number[] {
  const values = Array.from({ length: dimensions }, (_, axis) => weights[axis] ?? 0);
  const length = Math.hypot(...values);
  return values.map((value) => value / length);
}

/**
 * Anisotropic unit vector resembling multilingual-E5 embeddings (`‖μ‖ ≈ 0.92`): axis 0 holds the
 * shared direction and axes 1..dimensions-1 hold the unit residual direction.
 */
function anisotropic(residualWeights: Readonly<Record<number, number>>): number[] {
  const residual = Array.from({ length: dimensions }, (_, axis) => (axis === 0 ? 0 : (residualWeights[axis] ?? 0)));
  const length = Math.hypot(...residual) || 1;
  return residual.map((value, axis) => (axis === 0 ? commonWeight : (value / length) * residualScale));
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
  // Balanced residuals keep corpus mean ≈ [0.92, 0, ...], so centered cosine ≈ residual cosine
  // while raw cosine ≈ 0.8464 + 0.1536 * residual_cos (matching live multilingual-E5).
  const entries = [
    // Same-hall agent duplicate: residual cos ≈ 0.95 (raw ≈ 0.992)
    { label: "M:1", hall: "alpha", human: false, vector: anisotropic({ 1: 1 }) },
    { label: "M:2", hall: "alpha", human: false, vector: anisotropic({ 1: 1, 2: 0.32 }) },
    // Cross-hall high-similarity echo: residual cos ≈ 0.90 (raw ≈ 0.985) — must go to echoes, NOT duplicates!
    { label: "M:3", hall: "alpha", human: false, vector: anisotropic({ 3: 1 }) },
    { label: "M:4", hall: "beta", human: false, vector: anisotropic({ 3: 1, 4: 0.48 }) },
    // Cross-hall moderate echo: one human, one agent, residual cos ≈ 0.65 (raw ≈ 0.946)
    { label: "M:5", hall: "alpha", human: false, vector: anisotropic({ 5: 1 }) },
    { label: "M:6", hall: "global", human: true, vector: anisotropic({ 5: 1, 6: 1.15 }) },
    // Cross-hall both-human phrasing-like pair: residual cos ≈ 0.65 (< humanPairScore 0.80) — excluded!
    { label: "M:7", hall: "alpha", human: true, vector: anisotropic({ 7: 1 }) },
    { label: "M:8", hall: "beta", human: true, vector: anisotropic({ 7: 1, 8: 1.15 }) },
    // Cross-hall both-human verbatim copy: residual cos ≈ 0.92 (>= humanPairScore 0.80) — admitted to echoes!
    { label: "M:9", hall: "alpha", human: true, vector: anisotropic({ 9: 1 }) },
    { label: "M:10", hall: "global", human: true, vector: anisotropic({ 9: 1, 10: 0.42 }) },
    // Same-hall both-human verbatim copy: residual cos ≈ 0.92 (>= 0.80) — admitted to duplicates!
    { label: "M:11", hall: "beta", human: true, vector: anisotropic({ 11: 1 }) },
    { label: "M:12", hall: "beta", human: true, vector: anisotropic({ 11: 1, 12: 0.42 }) },
    // Same-hall both-human below 0.80: residual cos ≈ 0.70 — excluded!
    { label: "M:13", hall: "beta", human: true, vector: anisotropic({ 13: 1 }) },
    { label: "M:14", hall: "beta", human: true, vector: anisotropic({ 13: 1, 14: 1.0 }) },
    // Theme of 3 mutual raw neighbors (residual cos ≈ 0.70 => raw ≈ 0.954 >= 0.925), spanning 2 halls
    { label: "M:15", hall: "alpha", human: false, vector: anisotropic({ 15: 1 }) },
    { label: "M:16", hall: "alpha", human: false, vector: anisotropic({ 15: 1, 16: 0.95 }) },
    { label: "M:17", hall: "global", human: false, vector: anisotropic({ 15: 1, 16: -0.95 }) },
    // Opposite-sign anchors so the corpus residual mean stays close to zero
    { label: "M:18", hall: "global", human: false, vector: anisotropic({ 1: -1, 3: -1, 5: -1, 7: -1, 9: -1, 11: -1, 13: -1, 15: -1 }) },
    { label: "M:19", hall: "global", human: false, vector: anisotropic({ 1: -1, 3: -1, 5: -1, 7: -1, 9: -1, 11: -1, 13: -1, 15: -1, 17: 1 }) }
  ] as const;

  test("enforces orthogonal same-hall duplicates vs cross-hall echoes and unified human-pair threshold", async () => {
    const { vectors, nodes } = build(entries);
    const result = await semanticRelations(vectors, dimensions, nodes);
    const hallOf = new Map<string, string>(entries.map((entry) => [entry.label, entry.hall]));
    const pairId = (pair: { readonly a: string; readonly b: string }): string => [pair.a, pair.b].sort().join("-");

    // Disjoint buckets, strict hall invariant, sorted by score desc, rounded score >= threshold.
    const dupIds = new Set(result.duplicates.map(pairId));
    const echoIds = new Set(result.echoes.map(pairId));
    for (const id of dupIds) expect(echoIds.has(id)).toBe(false);

    for (const pair of result.duplicates) {
      expect(hallOf.get(pair.a)).toBe(hallOf.get(pair.b));
      expect(pair.score).toBeGreaterThanOrEqual(relationRules.duplicateScore);
    }
    for (const pair of result.echoes) {
      expect(hallOf.get(pair.a)).not.toBe(hallOf.get(pair.b));
      expect(pair.score).toBeGreaterThanOrEqual(relationRules.echoScore);
    }
    expect(result.duplicates.map((pair) => pair.score)).toEqual([...result.duplicates.map((pair) => pair.score)].sort((l, r) => r - l));
    expect(result.echoes.map((pair) => pair.score)).toEqual([...result.echoes.map((pair) => pair.score)].sort((l, r) => r - l));

    // Same-hall agent duplicate + same-hall verbatim human duplicate admitted; same-hall human <0.80 excluded.
    expect(dupIds.has("M:1-M:2")).toBe(true);
    expect(dupIds.has("M:11-M:12")).toBe(true);
    expect(dupIds.has("M:13-M:14")).toBe(false);
    // High-similarity cross-hall pair goes to echoes, NOT duplicates.
    expect(dupIds.has("M:3-M:4")).toBe(false);
    expect(echoIds.has("M:3-M:4")).toBe(true);
    // Mixed human/agent echo admitted; phrasing-like cross-hall both-human excluded; verbatim cross-hall both-human admitted.
    expect(echoIds.has("M:5-M:6")).toBe(true);
    expect(echoIds.has("M:7-M:8")).toBe(false);
    expect(echoIds.has("M:10-M:9")).toBe(true);
  });

  test("preserves raw-cosine themes unchanged (golden test) and excludes human-to-human theme links", async () => {
    const fixture = [
      { label: "M:h1", hall: "global", human: true, vector: unit({ 0: 1, 1: 0.1 }) },
      { label: "M:h2", hall: "global", human: true, vector: unit({ 0: 1, 2: 0.1 }) },
      { label: "M:h3", hall: "global", human: true, vector: unit({ 0: 1, 3: 0.1 }) },
      { label: "M:a1", hall: "alpha", human: false, vector: unit({ 5: 1 }) },
      { label: "M:a2", hall: "alpha", human: false, vector: unit({ 5: 1, 6: 0.35 }) },
      { label: "M:a3", hall: "global", human: true, vector: unit({ 5: 1, 6: -0.35 }) }
    ];
    const { vectors, nodes } = build(fixture);
    const result = await semanticRelations(vectors, dimensions, nodes);
    // Exact same raw-cosine theme center, members, halls and cohesion as ADR-0199/0200.
    expect(result.themes).toEqual([{ center: "M:a1", members: ["M:a1", "M:a2", "M:a3"], halls: 2, cohesion: 0.944 }]);
  });

  test("lists each memory's nearest centered neighbors, most similar by score first, matching vectorCentering", async () => {
    const { vectors, nodes } = build(entries);
    const result = await semanticRelations(vectors, dimensions, nodes);
    const centering = vectorCentering(vectors, dimensions);
    expect(Object.keys(result.neighbors)).toHaveLength(entries.length);
    for (const list of Object.values(result.neighbors)) {
      expect(list).toHaveLength(relationRules.neighborCount);
      expect(list.map((entry) => entry.score)).toEqual([...list.map((entry) => entry.score)].sort((left, right) => right - left));
    }
    const first = result.neighbors["M:1"]?.[0];
    expect(first?.label).toBe("M:2");
    // Cross-check algebraic helper directly against semanticRelations output.
    const leftStats = centeredStats(vectors, 0, centering);
    const rightStats = centeredStats(vectors, 1, centering);
    let rawDot = 0;
    for (let column = 0; column < dimensions; column += 1) rawDot += (vectors[column] ?? 0) * (vectors[dimensions + column] ?? 0);
    expect(first?.score).toBe(roundScore(centeredCosine(rawDot, leftStats, rightStats, centering) ?? 0));
    expect(first?.similarity).toBe(roundScore(rawDot));
  });

  test("a pair that is similar but not each other's nearest neighbors is excluded", async () => {
    const crowd = [
      { label: "M:a", hall: "alpha", human: false, vector: anisotropic({ 1: 1, 2: 0.7 }) },
      { label: "M:b", hall: "alpha", human: false, vector: anisotropic({ 1: 1 }) },
      { label: "M:c", hall: "alpha", human: false, vector: anisotropic({ 1: 1, 3: 0.05 }) },
      { label: "M:d", hall: "alpha", human: false, vector: anisotropic({ 1: 1, 4: 0.06 }) },
      { label: "M:e", hall: "alpha", human: false, vector: anisotropic({ 1: 1, 5: 0.07 }) },
      { label: "M:f", hall: "global", human: false, vector: anisotropic({ 1: -1, 6: 1 }) },
      { label: "M:g", hall: "global", human: false, vector: anisotropic({ 1: -1, 7: 1 }) },
      { label: "M:h", hall: "global", human: false, vector: anisotropic({ 1: -1, 8: 1 }) }
    ];
    const { vectors, nodes } = build(crowd);
    const result = await semanticRelations(vectors, dimensions, nodes);
    const pairs = result.duplicates.map((pair) => [pair.a, pair.b].sort().join("-"));
    expect(pairs).not.toContain("M:a-M:b");
    expect(pairs).toContain("M:b-M:c");
  });

  test("compares thresholds against rounded 3-decimal score so displayed 0.650 is never rejected", async () => {
    // Symmetric residuals keep mean residual = 0; choose theta with cos(theta) = 0.6496 -> rounds to 0.650.
    const targetCos = 0.6496;
    const sinTheta = Math.sqrt(1 - targetCos * targetCos);
    const boundary = [
      { label: "M:1", hall: "alpha", human: false, vector: anisotropic({ 1: 1 }) },
      { label: "M:2", hall: "alpha", human: false, vector: anisotropic({ 1: targetCos, 2: sinTheta }) },
      { label: "M:3", hall: "global", human: false, vector: anisotropic({ 1: -1 }) },
      { label: "M:4", hall: "global", human: false, vector: anisotropic({ 1: -targetCos, 2: -sinTheta }) }
    ];
    const { vectors, nodes } = build(boundary);
    const result = await semanticRelations(vectors, dimensions, nodes);
    const pair = result.duplicates.find((entry) => entry.a === "M:1" && entry.b === "M:2");
    expect(pair?.score).toBe(0.65);
  });

  test("handles tiny and zero-residual corpora (n = 0, 1, 2) without crashing or emitting pairs", async () => {
    for (const sample of [
      [],
      [{ label: "M:1", hall: "alpha", human: false, vector: anisotropic({ 1: 1 }) }],
      [
        { label: "M:1", hall: "alpha", human: false, vector: anisotropic({ 1: 1 }) },
        { label: "M:2", hall: "alpha", human: false, vector: anisotropic({ 1: 1 }) }
      ],
      [
        { label: "M:1", hall: "alpha", human: false, vector: anisotropic({ 1: 1 }) },
        { label: "M:2", hall: "beta", human: false, vector: anisotropic({ 2: 1 }) }
      ]
    ] as const) {
      const { vectors, nodes } = build(sample);
      const result = await semanticRelations(vectors, dimensions, nodes);
      expect(result.duplicates).toEqual([]);
      expect(result.echoes).toEqual([]);
      expect(result.themes).toEqual([]);
    }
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
