// Layout of the 3D palace, without Three.js so it can be tested on its own.
//
// The Global hall (正殿) stands in the middle of a courtyard; every Project hall sits on a ring
// around it with its door facing the middle. The largest Project hall is at the back, the next
// ones flank it, so small halls are nearest the default camera. Units are tile pitches; y is up
// and the floor top is y = 0. A hall's local frame has +z pointing away from the courtyard and
// its door on the -z facade.

const MARGIN = 0.7;
const COURTYARD = 3.2;
const HALL_GAP = 1.8;
const BACK = -Math.PI / 2;

/** Columns along the facade and rows in depth: a little wider than deep. */
export function hallGrid(count) {
  const columns = Math.max(1, Math.ceil(Math.sqrt(Math.max(1, count) * 1.25)));
  return { columns, rows: Math.max(1, Math.ceil(Math.max(1, count) / columns)) };
}

/** Rotates a local (x, z) by `rotation` about y, as Three.js does. */
export function rotate(x, z, rotation) {
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  return { x: x * cos + z * sin, z: -x * sin + z * cos };
}

/** Angle a hall of width `width` takes on a ring whose inner face is `radius` from the middle. */
function angularSpan(width, radius) {
  return 2 * Math.asin(Math.min(1, (width / 2 + HALL_GAP / 2) / radius));
}

/** Largest first at index 0, then alternately to its right and left around the ring. */
function ringOrder(halls) {
  const sorted = [...halls].sort((left, right) => right.total - left.total || left.name.localeCompare(right.name));
  const right = [];
  const left = [];
  sorted.slice(1).forEach((hall, index) => (index % 2 === 0 ? right : left).push(hall));
  return { first: sorted[0], right, left };
}

/**
 * rooms: the floor plan's rooms ({ id, name, kind, total, human, memories: [{ label, ... }] }), tiles in order.
 * Returns halls with position, rotation and size, every tile's world position, and the extent.
 */
export function palaceLayout(rooms) {
  const halls = rooms.map((room) => {
    const { columns, rows } = hallGrid(room.memories.length);
    return {
      id: room.id,
      name: room.kind === "global" ? "正殿" : room.name,
      kind: room.kind,
      total: room.memories.length,
      human: room.human ?? 0,
      columns,
      rows,
      width: columns + 2 * MARGIN,
      depth: rows + 2 * MARGIN,
      x: 0,
      z: 0,
      rotation: 0,
      room
    };
  });
  const center = halls.find((hall) => hall.kind === "global");
  const ring = halls.filter((hall) => hall !== center);

  const centerHalf = center ? Math.hypot(center.width, center.depth) / 2 : 0;
  const deepest = ring.reduce((max, hall) => Math.max(max, hall.depth), 0);
  let radius = Math.max(centerHalf + COURTYARD, 4);
  // Grow the ring until every hall fits on it with its gap.
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const needed = ring.reduce((sum, hall) => sum + angularSpan(hall.width, radius), 0);
    if (needed <= Math.PI * 2 && ring.every((hall) => hall.width / 2 + HALL_GAP / 2 < radius)) break;
    radius += 0.5;
  }

  if (ring.length) {
    const spans = new Map(ring.map((hall) => [hall, angularSpan(hall.width, radius)]));
    const spare = Math.max(0, Math.PI * 2 - [...spans.values()].reduce((sum, value) => sum + value, 0)) / ring.length;
    const { first, right, left } = ringOrder(ring);
    const place = (hall, angle) => {
      const outward = { x: Math.cos(angle), z: Math.sin(angle) };
      const distance = radius + hall.depth / 2;
      hall.x = outward.x * distance;
      hall.z = outward.z * distance;
      // Local +z must point outward: rotate (0, 1) onto (cos angle, sin angle).
      hall.rotation = Math.PI / 2 - angle;
    };
    place(first, BACK);
    let cursor = BACK + (spans.get(first) ?? 0) / 2;
    for (const hall of right) {
      const span = (spans.get(hall) ?? 0) + spare;
      place(hall, cursor + spare / 2 + (spans.get(hall) ?? 0) / 2);
      cursor += span;
    }
    cursor = BACK - (spans.get(first) ?? 0) / 2;
    for (const hall of left) {
      const span = (spans.get(hall) ?? 0) + spare;
      place(hall, cursor - spare / 2 - (spans.get(hall) ?? 0) / 2);
      cursor -= span;
    }
  }

  const tiles = new Map();
  halls.forEach((hall, hallIndex) => {
    hall.room.memories.forEach((memory, index) => {
      const column = index % hall.columns;
      const row = Math.floor(index / hall.columns);
      const local = { x: -hall.columns / 2 + column + 0.5, z: -hall.rows / 2 + row + 0.5 };
      const turned = rotate(local.x, local.z, hall.rotation);
      tiles.set(memory.label, { x: hall.x + turned.x, z: hall.z + turned.z, hall: hallIndex, rotation: hall.rotation, memory });
    });
  });

  const extent = Math.max(
    centerHalf,
    ...ring.map((hall) => Math.hypot(hall.x, hall.z) + Math.hypot(hall.width, hall.depth) / 2)
  );
  // The box around every hall's corners, for framing the default view.
  const corners = halls.flatMap((hall) => [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sz]) => {
    const turned = rotate((sx * hall.width) / 2, (sz * hall.depth) / 2, hall.rotation);
    return { x: hall.x + turned.x, z: hall.z + turned.z };
  }));
  const bounds = {
    minX: Math.min(...corners.map((corner) => corner.x)),
    maxX: Math.max(...corners.map((corner) => corner.x)),
    minZ: Math.min(...corners.map((corner) => corner.z)),
    maxZ: Math.max(...corners.map((corner) => corner.z))
  };
  return { halls, tiles, radius, bounds, extent: Math.max(extent, radius + deepest) };
}

/**
 * Wall segments of a hall in its local frame, as [x1, z1, x2, z2]: a door in the facade
 * facing the courtyard, and doors on all four sides of the Global hall.
 */
export function hallWalls(hall) {
  const halfWidth = hall.width / 2;
  const halfDepth = hall.depth / 2;
  const door = (length) => Math.min(1.6, length * 0.45);
  const side = (x1, z1, x2, z2, withDoor) => {
    if (!withDoor) return [[x1, z1, x2, z2]];
    const length = Math.hypot(x2 - x1, z2 - z1);
    const gap = door(length) / length / 2;
    const at = (t) => [x1 + (x2 - x1) * t, z1 + (z2 - z1) * t];
    const [ax, az] = at(0.5 - gap);
    const [bx, bz] = at(0.5 + gap);
    return [[x1, z1, ax, az], [bx, bz, x2, z2]];
  };
  const global = hall.kind === "global";
  return [
    ...side(-halfWidth, -halfDepth, halfWidth, -halfDepth, true),
    ...side(halfWidth, -halfDepth, halfWidth, halfDepth, global),
    ...side(halfWidth, halfDepth, -halfWidth, halfDepth, global),
    ...side(-halfWidth, halfDepth, -halfWidth, -halfDepth, global)
  ];
}
