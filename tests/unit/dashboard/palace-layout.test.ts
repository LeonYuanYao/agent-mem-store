import { describe, expect, test } from "vitest";

interface Hall {
  readonly id: string;
  readonly kind: "global" | "project";
  readonly x: number;
  readonly z: number;
  readonly rotation: number;
  readonly width: number;
  readonly depth: number;
}

interface LayoutModule {
  palaceLayout(rooms: readonly unknown[]): {
    readonly halls: readonly Hall[];
    readonly tiles: ReadonlyMap<string, { readonly x: number; readonly z: number; readonly hall: number }>;
    readonly bounds: { readonly minX: number; readonly maxX: number; readonly minZ: number; readonly maxZ: number };
  };
  rotate(x: number, z: number, rotation: number): { readonly x: number; readonly z: number };
}

// The dashboard's browser modules are plain JavaScript without type declarations.
const layoutModule = (await import(new URL("../../../src/dashboard/web/lib/palace3d/layout.js", import.meta.url).href)) as LayoutModule;

function room(id: string, count: number, kind: "global" | "project" = "project"): unknown {
  return {
    id, name: id, kind, total: count, human: 0,
    memories: Array.from({ length: count }, (_, index) => ({ label: `${id}:${String(index)}` }))
  };
}

const rooms = [room("global", 40, "global"), room("big", 260), room("second", 170), room("small", 12), room("tiny", 1), room("mid", 30)];

describe("3D palace layout", () => {
  const layout = layoutModule.palaceLayout(rooms);

  test("places every memory once", () => {
    expect(layout.tiles.size).toBe(40 + 260 + 170 + 12 + 1 + 30);
  });

  test("puts the Global hall in the middle and the largest Project hall at the back", () => {
    const global = layout.halls.find((hall) => hall.kind === "global");
    expect(global).toMatchObject({ x: 0, z: 0 });
    const big = layout.halls.find((hall) => hall.id === "big");
    expect(big?.z).toBeLessThan(0);
    expect(Math.abs(big?.x ?? 1)).toBeLessThan(1e-9);
  });

  test("turns every Project hall's door toward the middle", () => {
    for (const hall of layout.halls.filter((item) => item.kind === "project")) {
      // The door is on the local -z facade.
      const door = layoutModule.rotate(0, -1, hall.rotation);
      const toMiddle = { x: -hall.x, z: -hall.z };
      const cosine = (door.x * toMiddle.x + door.z * toMiddle.z) / Math.hypot(toMiddle.x, toMiddle.z);
      expect(cosine, hall.id).toBeGreaterThan(0.999);
    }
  });

  test("no two memories of different halls share floor", () => {
    const tiles = [...layout.tiles.values()];
    let closest = Infinity;
    for (let left = 0; left < tiles.length; left += 1) {
      for (let right = left + 1; right < tiles.length; right += 1) {
        const a = tiles[left];
        const b = tiles[right];
        if (a === undefined || b === undefined || a.hall === b.hall) continue;
        closest = Math.min(closest, Math.hypot(a.x - b.x, a.z - b.z));
      }
    }
    expect(closest).toBeGreaterThan(2);
  });

  test("the bounds contain every memory", () => {
    for (const tile of layout.tiles.values()) {
      expect(tile.x).toBeGreaterThanOrEqual(layout.bounds.minX);
      expect(tile.x).toBeLessThanOrEqual(layout.bounds.maxX);
      expect(tile.z).toBeGreaterThanOrEqual(layout.bounds.minZ);
      expect(tile.z).toBeLessThanOrEqual(layout.bounds.maxZ);
    }
  });

  test("a palace with only the Global hall, or only Projects, still lays out", () => {
    expect(layoutModule.palaceLayout([room("global", 3, "global")]).tiles.size).toBe(3);
    const projects = layoutModule.palaceLayout([room("a", 5), room("b", 2)]);
    expect(projects.tiles.size).toBe(7);
    expect(projects.halls.every((hall) => Number.isFinite(hall.x) && Number.isFinite(hall.z))).toBe(true);
  });
});
