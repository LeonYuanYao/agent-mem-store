// The palace floor plan: Projects are halls, Global memories live in the central hall (正殿),
// every Memory is one floor tile colored by its category, Human-authored tiles carry a cinnabar seal.
// Drawn like an architectural plan: a stone platform (台基), poché ink walls, doorways between halls,
// an entrance with steps (踏跺) on the south side, and a scale bar where one tile is one Memory.

import { h, s, mount } from "./dom.js";
import { href } from "./router.js";
import { hideTooltip, showTooltip } from "./ui.js";
import { AUTHORITY_LABELS, CATEGORY_LABELS, categoryColor, categoryRank, clip, label, num } from "./format.js";

const MODES = {
  full: {
    margin: 4, platform: 14, steps: 12, outerWall: 8, innerWall: 4, pad: 10, labelHeight: 30,
    nameSize: 15, countSize: 11.5, door: 22, entrance: 34, minPitch: 5, maxPitch: 32, scaleBar: 26
  },
  compact: {
    margin: 2, platform: 9, steps: 8, outerWall: 6, innerWall: 3, pad: 6, labelHeight: 20,
    nameSize: 13, countSize: 10.5, door: 14, entrance: 24, minPitch: 4, maxPitch: 22, scaleBar: 0
  }
};

const EPSILON = 0.5;
const SEAL_LABEL = AUTHORITY_LABELS.human_authored;

// ---------- Text measurement ----------

let measureContext;
function textWidth(text, font) {
  measureContext ??= document.createElement("canvas").getContext("2d");
  measureContext.font = font;
  return measureContext.measureText(text).width;
}

function cssFont(variable) {
  return getComputedStyle(document.documentElement).getPropertyValue(variable).trim() || "serif";
}

/** Longest prefix of `text` (plus an ellipsis) that fits in `max` pixels. */
function fitText(text, font, max) {
  if (textWidth(text, font) <= max) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (textWidth(`${text.slice(0, middle)}…`, font) <= max) low = middle;
    else high = middle - 1;
  }
  return low === 0 ? "" : `${text.slice(0, low)}…`;
}

// ---------- Squarified treemap (Bruls, Huizing, van Wijk) ----------

function worst(areas, side) {
  const sum = areas.reduce((total, area) => total + area, 0);
  const max = Math.max(...areas);
  const min = Math.min(...areas);
  return Math.max((side * side * max) / (sum * sum), (sum * sum) / (side * side * min));
}

/** Lays `items` ({ weight }) into `rect`; returns rects in the same order as `items`. */
function squarify(items, rect) {
  const total = items.reduce((sum, item) => sum + item.weight, 0) || 1;
  const scale = (rect.w * rect.h) / total;
  const order = items.map((item, index) => ({ index, area: Math.max(item.weight * scale, 1e-6) }))
    .sort((left, right) => right.area - left.area);
  const result = new Array(items.length);
  let free = { ...rect };
  let row = [];
  const place = () => {
    const sum = row.reduce((total, entry) => total + entry.area, 0);
    if (free.w >= free.h) {
      const width = sum / free.h;
      let y = free.y;
      for (const entry of row) {
        const height = entry.area / width;
        result[entry.index] = { x: free.x, y, w: width, h: height };
        y += height;
      }
      free = { x: free.x + width, y: free.y, w: free.w - width, h: free.h };
    } else {
      const height = sum / free.w;
      let x = free.x;
      for (const entry of row) {
        const width = entry.area / height;
        result[entry.index] = { x, y: free.y, w: width, h: height };
        x += width;
      }
      free = { x: free.x, y: free.y + height, w: free.w, h: free.h - height };
    }
    row = [];
  };
  for (const entry of order) {
    const side = Math.min(free.w, free.h);
    if (row.length === 0 || worst([...row.map((item) => item.area), entry.area], side) <= worst(row.map((item) => item.area), side)) {
      row.push(entry);
    } else {
      place();
      row.push(entry);
    }
  }
  if (row.length) place();
  return result;
}

// ---------- Plan geometry ----------

/** Grout between floor tiles grows with the tile so the paving reads at every size. */
function gapFor(pitch) {
  return Math.min(3.5, Math.max(1, Math.round(pitch * 0.17 * 2) / 2));
}

/** The floor of a hall: its treemap cell minus half an inner wall on every side it shares with another hall. */
function floorOf(rect, inner, wall) {
  const half = wall / 2;
  const left = Math.abs(rect.x - inner.x) < EPSILON ? 0 : half;
  const top = Math.abs(rect.y - inner.y) < EPSILON ? 0 : half;
  const right = Math.abs(rect.x + rect.w - (inner.x + inner.w)) < EPSILON ? 0 : half;
  const bottom = Math.abs(rect.y + rect.h - (inner.y + inner.h)) < EPSILON ? 0 : half;
  return { x: rect.x + left, y: rect.y + top, w: rect.w - left - right, h: rect.h - top - bottom };
}

function tileGrid(floor, count, pitch, mode) {
  const gap = gapFor(pitch);
  const width = floor.w - 2 * mode.pad;
  const height = floor.h - mode.labelHeight - mode.pad;
  const cols = Math.max(0, Math.floor((width + gap) / pitch));
  const rows = cols > 0 ? Math.ceil(count / cols) : Infinity;
  return { cols, rows, gap, fits: count === 0 || (cols > 0 && rows * pitch - gap <= height + 0.01) };
}

/**
 * Axial palace: the central hall (正殿, Global) heads the middle column at the north end, smaller
 * halls stand below it toward the gate, and the large halls form the two wings, each a squarified
 * treemap. Undefined when there is no Global hall or fewer than two Projects (plain treemap then).
 */
function axialAssignment(rooms) {
  const globalIndex = rooms.findIndex((room) => room.kind === "global");
  const projects = rooms.map((room, index) => ({ room, index }))
    .filter((entry) => entry.index !== globalIndex)
    .sort((left, right) => right.room.total - left.room.total);
  if (globalIndex < 0 || projects.length < 2) return undefined;
  // Sizes in tiles, with a fixed allowance for each hall's label band.
  const size = (room) => room.total + 12;
  const all = rooms.reduce((sum, room) => sum + size(room), 0);
  const centerSize = (wings) => size(rooms[globalIndex]) + projects.slice(wings).reduce((sum, entry) => sum + size(entry.room), 0);
  let wings = 2;
  while (wings < projects.length && centerSize(wings) / all > 0.34) wings += 1;
  const sides = { left: [], right: [], leftSize: 0, rightSize: 0 };
  for (const entry of projects.slice(0, wings)) {
    if (sides.leftSize <= sides.rightSize) {
      sides.left.push(entry.index);
      sides.leftSize += size(entry.room);
    } else {
      sides.right.push(entry.index);
      sides.rightSize += size(entry.room);
    }
  }
  return { global: globalIndex, center: projects.slice(wings).map((entry) => entry.index), left: sides.left, right: sides.right };
}

function layoutAt(rooms, inner, pitch, mode, labelWidths, nameWidths, axial) {
  const weights = rooms.map((room, index) => {
    const side = Math.sqrt(room.total) * pitch;
    const width = Math.max(side, labelWidths[index]) + 2 * mode.pad + mode.innerWall;
    const height = side + mode.labelHeight + mode.pad + mode.innerWall;
    return width * height;
  });
  const rects = new Array(rooms.length);
  const place = (indexes, rect) => {
    squarify(indexes.map((index) => ({ weight: weights[index] })), rect).forEach((placed, order) => {
      rects[indexes[order]] = placed;
    });
  };
  if (!axial) {
    place(rooms.map((_, index) => index), inner);
    return finishLayout(rooms, rects, inner, pitch, mode, inner.x + inner.w / 2);
  }
  const sum = (indexes) => indexes.reduce((total, index) => total + weights[index], 0);
  const total = weights.reduce((acc, weight) => acc + weight, 0);
  const centerIndexes = [axial.global, ...axial.center];
  const labelNeed = Math.max(...centerIndexes.map((index) => labelWidths[index])) + 2 * mode.pad + mode.innerWall;
  const baseWidth = Math.max((inner.w * sum(centerIndexes)) / total, labelNeed);
  const maxWidth = inner.w * 0.5;
  let centerWidth = Math.min(maxWidth, baseWidth);
  let sideRows;
  if (axial.center.length > 0 && axial.center.length <= 6) {
    // Side halls line the axis toward the gate, each row just deep enough for its tiles; the
    // central hall (正殿) takes everything north of them. Rows hold one, two or three halls,
    // whichever leaves the central hall room for its own tiles; the column widens so names fit.
    const gap = gapFor(pitch);
    const colsIn = (width) => Math.max(1, Math.floor((width - mode.innerWall - 2 * mode.pad + gap) / pitch));
    const depthOf = (index, width) => mode.labelHeight + mode.pad + mode.innerWall + Math.ceil(rooms[index].total / colsIn(width)) * pitch;
    for (let perRow = 1; perRow <= Math.min(3, axial.center.length); perRow += 1) {
      const rows = [];
      for (let start = 0; start < axial.center.length; start += perRow) rows.push(axial.center.slice(start, start + perRow));
      const nameNeed = Math.max(...rows.map((row) => row.length * Math.max(...row.map((index) => nameWidths[index] + 2 * mode.pad + mode.innerWall + 6))));
      const width = Math.min(maxWidth, Math.max(baseWidth, nameNeed));
      if (perRow > 1 && width < nameNeed) break;
      const depths = rows.map((row) => Math.max(...row.map((index) => depthOf(index, width / row.length))));
      sideRows = { rows, depths, width };
      if (inner.h - depths.reduce((acc, depth) => acc + depth, 0) >= depthOf(axial.global, width)) break;
    }
    centerWidth = sideRows.width;
  }
  const wingWeight = sum(axial.left) + sum(axial.right);
  const leftWidth = ((inner.w - centerWidth) * sum(axial.left)) / wingWeight;
  const center = { x: inner.x + leftWidth, y: inner.y, w: centerWidth, h: inner.h };
  place(axial.left, { x: inner.x, y: inner.y, w: leftWidth, h: inner.h });
  place(axial.right, { x: center.x + centerWidth, y: inner.y, w: inner.x + inner.w - center.x - centerWidth, h: inner.h });
  if (sideRows) {
    const sideTotal = sideRows.depths.reduce((acc, depth) => acc + depth, 0);
    const minGlobal = mode.labelHeight + mode.pad + mode.innerWall + pitch;
    if (inner.h - sideTotal >= minGlobal) {
      let y = inner.y + inner.h - sideTotal;
      rects[axial.global] = { x: center.x, y: inner.y, w: centerWidth, h: y - inner.y };
      sideRows.rows.forEach((row, rowIndex) => {
        const depth = sideRows.depths[rowIndex];
        const width = centerWidth / row.length;
        row.forEach((index, column) => {
          const x = center.x + column * width;
          rects[index] = { x, y, w: column === row.length - 1 ? center.x + centerWidth - x : width, h: depth };
        });
        y += depth;
      });
    } else {
      const hallHeight = Math.max(minGlobal, (inner.h * weights[axial.global]) / sum(centerIndexes));
      const clampedGlobal = Math.min(hallHeight, inner.h * 0.45);
      rects[axial.global] = { x: center.x, y: inner.y, w: centerWidth, h: clampedGlobal };
      place(axial.center, { x: center.x, y: inner.y + clampedGlobal, w: centerWidth, h: Math.max(0, inner.h - clampedGlobal) });
    }
  } else if (axial.center.length > 6) {
    const hallHeight = (inner.h * weights[axial.global]) / sum(centerIndexes);
    rects[axial.global] = { x: center.x, y: inner.y, w: centerWidth, h: hallHeight };
    place(axial.center, { x: center.x, y: inner.y + hallHeight, w: centerWidth, h: inner.h - hallHeight });
  } else {
    rects[axial.global] = center;
  }
  return finishLayout(rooms, rects, inner, pitch, mode, center.x + centerWidth / 2);
}

function finishLayout(rooms, rects, inner, pitch, mode, axis) {
  const halls = rects.map((rect, index) => {
    const floor = floorOf(rect, inner, mode.innerWall);
    return { room: rooms[index], rect, floor, grid: tileGrid(floor, rooms[index].total, pitch, mode) };
  });
  return { halls, axis };
}

/** Without an axis, mirrors the plan so the central hall (Global) sits on the upper left, where reading starts. */
function orient(halls, inner) {
  const global = halls.find((hall) => hall.room.kind === "global");
  if (!global) return halls;
  const centerX = global.rect.x + global.rect.w / 2;
  const centerY = global.rect.y + global.rect.h / 2;
  const flipX = centerX > inner.x + inner.w / 2 + EPSILON;
  const flipY = centerY > inner.y + inner.h / 2 + EPSILON;
  if (!flipX && !flipY) return halls;
  const mirror = (rect) => ({
    x: flipX ? inner.x + inner.x + inner.w - rect.x - rect.w : rect.x,
    y: flipY ? inner.y + inner.y + inner.h - rect.y - rect.h : rect.y,
    w: rect.w,
    h: rect.h
  });
  return halls.map((hall) => ({ ...hall, rect: mirror(hall.rect) }));
}

/** Column bases (柱础) where walls meet: every hall corner, snapped onto the wall centerlines. */
function columnBases(halls, inner, mode) {
  const seen = new Map();
  const snap = (value, start, end) => {
    if (Math.abs(value - start) < EPSILON) return { value: start - mode.outerWall / 2, outer: true };
    if (Math.abs(value - end) < EPSILON) return { value: end + mode.outerWall / 2, outer: true };
    return { value, outer: false };
  };
  for (const { rect } of halls) {
    for (const [x, y] of [[rect.x, rect.y], [rect.x + rect.w, rect.y], [rect.x, rect.y + rect.h], [rect.x + rect.w, rect.y + rect.h]]) {
      const sx = snap(x, inner.x, inner.x + inner.w);
      const sy = snap(y, inner.y, inner.y + inner.h);
      const outer = sx.outer || sy.outer;
      const key = `${Math.round(sx.value)}:${Math.round(sy.value)}`;
      if (!seen.has(key) || outer) seen.set(key, { x: sx.value, y: sy.value, size: (outer ? mode.outerWall : mode.innerWall) + 4 });
    }
  }
  return [...seen.values()];
}

/** Openings in shared walls: a spanning tree from the entrance hall so every hall can be reached. */
function doorways(halls, mode, startIndex) {
  const edges = [];
  const minimum = mode.door + 2 * mode.innerWall + 6;
  halls.forEach((a, i) => {
    halls.forEach((b, j) => {
      if (j <= i) return;
      const ra = a.rect;
      const rb = b.rect;
      const vertical = [[ra.x + ra.w, rb.x], [rb.x + rb.w, ra.x]].find(([one, two]) => Math.abs(one - two) < EPSILON);
      if (vertical) {
        const top = Math.max(ra.y, rb.y);
        const bottom = Math.min(ra.y + ra.h, rb.y + rb.h);
        if (bottom - top >= minimum) edges.push({ i, j, length: bottom - top, door: { orientation: "v", x: vertical[0], y: (top + bottom) / 2 } });
      }
      const horizontal = [[ra.y + ra.h, rb.y], [rb.y + rb.h, ra.y]].find(([one, two]) => Math.abs(one - two) < EPSILON);
      if (horizontal) {
        const left = Math.max(ra.x, rb.x);
        const right = Math.min(ra.x + ra.w, rb.x + rb.w);
        if (right - left >= minimum) edges.push({ i, j, length: right - left, door: { orientation: "h", x: (left + right) / 2, y: horizontal[0] } });
      }
    });
  });
  edges.sort((left, right) => right.length - left.length);
  const reached = new Set([startIndex]);
  const doors = [];
  let progress = true;
  while (progress && reached.size < halls.length) {
    progress = false;
    for (const edge of edges) {
      if (reached.has(edge.i) === reached.has(edge.j)) continue;
      reached.add(edge.i);
      reached.add(edge.j);
      doors.push(edge.door);
      progress = true;
      break;
    }
  }
  return doors;
}

function computePlan(rooms, width, height, mode) {
  const displayFont = cssFont("--font-display");
  const uiFont = cssFont("--font-ui");
  const nameFont = `600 ${mode.nameSize}px ${displayFont}`;
  const countFont = `400 ${mode.countSize}px ${uiFont}`;
  const platform = {
    x: mode.margin, y: mode.margin,
    w: width - 2 * mode.margin,
    h: height - 2 * mode.margin - mode.steps - mode.scaleBar
  };
  const outer = { x: platform.x + mode.platform, y: platform.y + mode.platform, w: platform.w - 2 * mode.platform, h: platform.h - 2 * mode.platform };
  const inner = { x: outer.x + mode.outerWall, y: outer.y + mode.outerWall, w: outer.w - 2 * mode.outerWall, h: outer.h - 2 * mode.outerWall };
  const labelWidths = rooms.map((room) => Math.min(
    textWidth(roomName(room), nameFont) + textWidth(` ${num(room.total)}`, countFont) + 14,
    mode === MODES.compact ? 132 : 180
  ));
  const nameWidths = rooms.map((room) => textWidth(roomName(room), nameFont));
  const axial = axialAssignment(rooms);
  // Largest tile pitch at which every hall holds all of its tiles.
  let low = mode.minPitch;
  let high = mode.maxPitch;
  let best = null;
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const pitch = attempt === 0 ? high : (low + high) / 2;
    const { halls } = layoutAt(rooms, inner, pitch, mode, labelWidths, nameWidths, axial);
    if (halls.every((hall) => hall.grid.fits)) {
      best = { pitch };
      if (attempt === 0) break;
      low = pitch;
    } else {
      high = pitch;
    }
  }
  const tiled = best !== null;
  const pitch = tiled ? Math.floor(best.pitch * 2) / 2 : mode.minPitch;
  let { halls, axis } = layoutAt(rooms, inner, pitch, mode, labelWidths, nameWidths, axial);
  if (tiled && !halls.every((hall) => hall.grid.fits)) ({ halls, axis } = layoutAt(rooms, inner, best.pitch, mode, labelWidths, nameWidths, axial));
  if (!axial) halls = orient(halls, inner);
  halls = halls.map((hall) => {
    const floor = floorOf(hall.rect, inner, mode.innerWall);
    return { ...hall, floor, grid: tileGrid(floor, hall.room.total, tiled ? pitch : mode.minPitch, mode) };
  });
  // The entrance opens the south wall on the central axis; its hall is where the doorway tree starts.
  let entranceIndex = halls.findIndex((hall) => Math.abs(hall.rect.y + hall.rect.h - (inner.y + inner.h)) < EPSILON &&
    hall.rect.x <= axis && hall.rect.x + hall.rect.w >= axis);
  if (entranceIndex < 0) entranceIndex = 0;
  const entranceHall = halls[entranceIndex];
  const entranceX = Math.min(
    Math.max(axis, entranceHall.floor.x + mode.entrance / 2 + 4),
    entranceHall.floor.x + entranceHall.floor.w - mode.entrance / 2 - 4
  );
  return {
    width, height, platform, outer, inner, halls, tiled, pitch: tiled ? pitch : mode.minPitch,
    doors: doorways(halls, mode, entranceIndex),
    columns: columnBases(halls, inner, mode),
    entrance: { x: entranceX, hall: entranceHall },
    nameFont, countFont
  };
}

function roomName(room) {
  return room.kind === "global" ? "正殿" : room.name;
}

function roomHref(room) {
  return room.kind === "global" ? href("/memories", { scope: "global" }) : href(`/project/${encodeURIComponent(room.id)}`);
}

// ---------- Tooltips ----------

function tileTooltip(memory, room) {
  const firstLine = (memory.text || "").split("\n").map((line) => line.replace(/^[#>*\-\s]+/, "").trim()).find(Boolean);
  const title = memory.title || (memory.sensitivity === "private" ? "私密记忆" : clip(firstLine ?? "", 60)) || "（无摘要）";
  return [
    h("div", { class: "floorplan-tip__head" },
      memory.authority === "human_authored" ? h("span", { class: "floorplan-tip__seal", "aria-label": SEAL_LABEL }, "印") : null,
      h("span", { class: "floorplan-tip__ref" }, memory.label),
      h("span", { class: "floorplan-tip__where" }, `${roomName(room)}${room.kind === "global" ? "（全局）" : ""} · ${label(CATEGORY_LABELS, memory.category)}`)),
    h("div", { class: "tooltip__title" }, title),
    memory.sensitivity === "private"
      ? h("div", { class: "floorplan-tip__private" }, "私密记忆：内容不在这里显示，点开查看")
      : memory.title && memory.text ? h("div", { class: "floorplan-tip__text" }, clip(memory.text, 120)) : null,
    h("div", { class: "floorplan-tip__meta" },
      `${AUTHORITY_LABELS[memory.authority] ?? memory.authority} · ${memory.injections ? `注入 ${num(memory.injections)} 次` : "还没被注入过"}`)
  ];
}

function roomTooltip(room) {
  const categories = Object.entries(room.categories ?? {}).sort((left, right) => right[1] - left[1]);
  return [
    h("div", { class: "tooltip__title" }, room.kind === "global" ? "正殿 · 全局记忆" : room.name),
    h("div", null, `${num(room.total)} 条在用记忆${room.human ? `，其中 ${num(room.human)} 条是用户手写` : ""}`),
    categories.length ? h("div", { class: "floorplan-tip__meta" },
      categories.map(([category, count]) => `${label(CATEGORY_LABELS, category)} ${num(count)}`).join(" · ")) : null,
    h("div", { class: "floorplan-tip__meta" }, room.kind === "global" ? "点击查看全部全局记忆" : "点击打开这个项目")
  ];
}

// ---------- Drawing ----------

function rectAttributes(rect) {
  return { x: rect.x, y: rect.y, width: Math.max(0, rect.w), height: Math.max(0, rect.h) };
}

function drawPlan(plan, mode, options, reveal) {
  const { width, height, platform, outer, inner, halls } = plan;
  const svg = s("svg", {
    class: ["floorplan", options.compact && "floorplan--compact", reveal && "floorplan--reveal"],
    width, height, viewBox: `0 0 ${width} ${height}`, role: "group",
    "aria-label": `宫殿平面图：${halls.length} 个厅，${num(halls.reduce((sum, hall) => sum + hall.room.total, 0))} 条在用记忆`
  });

  // Platform (台基) with its steps, then the building as one block of ink: the floors are carved out of it.
  const steps = s("g", { class: "floorplan__steps" });
  const stepWidth = mode.entrance + 2 * mode.platform;
  const stepLeft = plan.entrance.x - stepWidth / 2;
  const stepTop = platform.y + platform.h;
  const side = Math.max(3, mode.platform * 0.4);
  steps.appendChild(s("rect", { class: "floorplan__platform", x: stepLeft, y: stepTop - 1, width: stepWidth, height: mode.steps + 1 }));
  for (const x of [stepLeft + side, stepLeft + stepWidth - side]) {
    steps.appendChild(s("line", { class: "floorplan__step", x1: x, x2: x, y1: stepTop, y2: stepTop + mode.steps }));
  }
  const isCompact = mode === MODES.compact;
  const treads = isCompact ? 2 : 3;
  for (let index = 1; index <= treads; index += 1) {
    const y = stepTop + (mode.steps * index) / (treads + 1);
    steps.appendChild(s("line", { class: "floorplan__step", x1: stepLeft + side, x2: stepLeft + stepWidth - side, y1: y, y2: y }));
  }
  svg.appendChild(s("rect", { class: "floorplan__platform", ...rectAttributes(platform) }));
  svg.appendChild(steps);
  svg.appendChild(s("rect", { class: "floorplan__walls", ...rectAttributes(outer) }));

  for (const hall of halls) {
    svg.appendChild(s("rect", {
      class: ["floorplan__room", hall.room.kind === "global" && "floorplan__room--global"],
      ...rectAttributes(hall.floor)
    }));
  }
  for (const door of plan.doors) {
    const rect = door.orientation === "v"
      ? { x: door.x - mode.innerWall / 2 - 0.5, y: door.y - mode.door / 2, w: mode.innerWall + 1, h: mode.door }
      : { x: door.x - mode.door / 2, y: door.y - mode.innerWall / 2 - 0.5, w: mode.door, h: mode.innerWall + 1 };
    svg.appendChild(s("rect", { class: "floorplan__door", ...rectAttributes(rect) }));
  }
  const entranceHall = plan.entrance.hall;
  svg.appendChild(s("rect", {
    class: ["floorplan__door", entranceHall.room.kind === "global" && "floorplan__door--global"],
    ...rectAttributes({ x: plan.entrance.x - mode.entrance / 2, y: inner.y + inner.h - 0.5, w: mode.entrance, h: mode.outerWall + 1 })
  }));

  // The central hall is drawn with an eave line (檐线) inside its walls, the one hall that gets it.
  for (const hall of halls) {
    if (hall.room.kind !== "global") continue;
    const inset = isCompact ? 3 : 4;
    svg.appendChild(s("rect", {
      class: "floorplan__eave",
      ...rectAttributes({ x: hall.floor.x + inset, y: hall.floor.y + inset, w: hall.floor.w - 2 * inset, h: hall.floor.h - 2 * inset })
    }));
  }
  const columns = s("g", { class: "floorplan__columns", "aria-hidden": "true" });
  for (const column of plan.columns) {
    columns.appendChild(s("rect", { x: column.x - column.size / 2, y: column.y - column.size / 2, width: column.size, height: column.size }));
  }
  svg.appendChild(columns);

  // Floor tiles: one per Memory, grouped by category in reading order.
  const tiles = s("g", { class: "floorplan__tiles" });
  const seals = s("g", { class: "floorplan__seals" });
  const tileNodes = [];
  halls.forEach((hall, hallIndex) => {
    const { gap } = hall.grid;
    let { cols } = hall.grid;
    if (!plan.tiled || cols === 0) return;
    const size = plan.pitch - gap;
    let originX = hall.floor.x + mode.pad;
    let originY = hall.floor.y + mode.labelHeight;
    if (hall.room.kind === "global") {
      // The central hall's tiles sit as one balanced block in the middle of its floor, like a dais.
      const count = hall.room.memories.length;
      const width = hall.floor.w - 2 * mode.pad;
      const height = hall.floor.h - mode.labelHeight - mode.pad;
      const maxRows = Math.max(1, Math.floor((height + gap) / plan.pitch));
      cols = Math.min(cols, Math.max(Math.ceil(count / maxRows), Math.ceil(Math.sqrt((count * width) / Math.max(1, height)))));
      const rows = Math.ceil(count / cols);
      originX += Math.max(0, (width - (cols * plan.pitch - gap)) / 2);
      originY += Math.max(0, (height - (rows * plan.pitch - gap)) / 2);
    }
    const count = hall.room.memories.length;
    const lastRowStart = Math.floor((count - 1) / cols) * cols;
    // The central hall's last, partial row is centered too, so the dais stays symmetric.
    const lastRowShift = hall.room.kind === "global" ? ((cols - (count - lastRowStart)) * plan.pitch) / 2 : 0;
    hall.room.memories.forEach((memory, index) => {
      const x = originX + (index % cols) * plan.pitch + (index >= lastRowStart ? lastRowShift : 0);
      const y = originY + Math.floor(index / cols) * plan.pitch;
      const delay = reveal ? Math.round(hallIndex * 80 + Math.min(index, 240) * 3) : 0;
      const tile = s("rect", {
        class: "floorplan__tile", x, y, width: size, height: size, rx: size > 8 ? 1.2 : 0.6,
        fill: categoryColor(memory.category),
        dataset: { hall: hallIndex, index, category: memory.category, human: memory.authority === "human_authored" ? "1" : undefined },
        style: reveal ? { "--d": `${delay}ms` } : undefined
      });
      tiles.appendChild(tile);
      tileNodes.push(tile);
      if (memory.authority === "human_authored") {
        const seal = Math.max(3, Math.round(size * 0.42 * 2) / 2);
        seals.appendChild(s("rect", {
          class: "floorplan__seal", x: x + size - seal, y, width: seal, height: seal,
          dataset: { hall: hallIndex, index },
          style: reveal ? { "--d": `${delay + 120}ms` } : undefined
        }));
      }
    });
  });
  svg.appendChild(tiles);
  if (options.showSeals !== false) svg.appendChild(seals);

  // Hall labels: name in Songti, count and seal count to the right; each links to its hall.
  for (const hall of halls) {
    const { floor, room } = hall;
    const baseline = floor.y + mode.labelHeight - (mode === MODES.compact ? 6 : 10);
    const available = floor.w - 2 * mode.pad;
    if (available < 18) continue;
    const countText = room.kind === "global" ? `全局 ${num(room.total)}` : num(room.total);
    const countWidth = textWidth(countText, plan.countFont);
    const sealWidth = room.human && !isCompact ? textWidth(num(room.human), plan.countFont) + mode.countSize + 4 : 0;
    const fullName = roomName(room);
    const nameWidth = textWidth(fullName, plan.nameFont);
    // The name wins over the count: counts are also in the tooltip and the hall table.
    const showCount = available >= nameWidth + countWidth + sealWidth + 12;
    const name = fitText(fullName, plan.nameFont, available);
    const link = s("a", {
      class: ["floorplan__label-link", room.kind === "global" && "floorplan__label-link--global"],
      href: roomHref(room),
      "aria-label": room.kind === "global" ? `正殿（全局），${room.total} 条` : `${room.name}，${room.total} 条`
    },
    s("rect", { class: "floorplan__label-hit", x: floor.x + 2, y: floor.y + 2, width: Math.max(0, floor.w - 4), height: mode.labelHeight - 4 }),
    name ? s("text", { class: "floorplan__label", x: floor.x + mode.pad, y: baseline, style: { fontSize: `${mode.nameSize}px` } }, name) : null);
    if (showCount) {
      let right = floor.x + floor.w - mode.pad;
      const meta = s("g", { class: "floorplan__meta" });
      meta.appendChild(s("text", { class: "floorplan__count", x: right, y: baseline, "text-anchor": "end", style: { fontSize: `${mode.countSize}px` } }, countText));
      right -= countWidth + 6;
      if (sealWidth) {
        const humanText = num(room.human);
        meta.appendChild(s("text", { class: "floorplan__count floorplan__count--human", x: right, y: baseline, "text-anchor": "end", style: { fontSize: `${mode.countSize}px` } }, humanText));
        right -= textWidth(humanText, plan.countFont) + 3;
        const mark = mode.countSize - 3;
        meta.appendChild(s("rect", { class: "floorplan__seal floorplan__seal--key", x: right - mark, y: baseline - mark, width: mark, height: mark }));
      }
      link.appendChild(meta);
    }
    link.addEventListener("mousemove", (event) => showTooltip(event, roomTooltip(room)));
    link.addEventListener("mouseleave", hideTooltip);
    svg.appendChild(link);
  }

  if (!plan.tiled) {
    // Too many Memories to pave at this size: each hall shows its category shares instead.
    for (const hall of halls) {
      const { floor, room } = hall;
      let x = floor.x + mode.pad;
      const y = floor.y + mode.labelHeight;
      const barWidth = Math.max(0, floor.w - 2 * mode.pad);
      const shares = Object.entries(room.categories ?? {}).sort(([left], [right]) => categoryRank(left) - categoryRank(right));
      const shareHeight = Math.max(0, Math.min(10, floor.h - mode.labelHeight - mode.pad));
      if (shareHeight <= 0) continue;
      for (const [category, count] of shares) {
        const width = (count / Math.max(1, room.total)) * barWidth;
        svg.appendChild(s("rect", { class: "floorplan__share", x, y, width, height: shareHeight, fill: categoryColor(category) }));
        x += width;
      }
    }
  }

  // Scale bar and north arrow, as on any drawing: ten tiles are ten Memories; the central hall faces south.
  if (mode.scaleBar && plan.tiled) {
    const baseline = height - mode.margin - 4;
    const barY = baseline - 17;
    const segment = plan.pitch * 5;
    const x0 = platform.x + 1;
    const scale = s("g", { class: "floorplan__scale", "aria-hidden": "true" },
      s("rect", { class: "floorplan__scale-fill", x: x0, y: barY, width: segment, height: 4 }),
      s("rect", { class: "floorplan__scale-open", x: x0 + segment, y: barY, width: segment, height: 4 }),
      s("text", { x: x0, y: baseline, "text-anchor": "start" }, "0"),
      s("text", { x: x0 + segment, y: baseline, "text-anchor": "middle" }, "5"),
      s("text", { x: x0 + 2 * segment, y: baseline, "text-anchor": "middle" }, "10"),
      s("text", { x: x0 + 2 * segment + 12, y: baseline }, "条记忆（一格一条）"));
    const arrowX = platform.x + platform.w - 8;
    const north = s("g", { class: "floorplan__north", "aria-hidden": "true" },
      s("path", { class: "floorplan__north-fill", d: `M${arrowX},${barY - 7} L${arrowX - 5},${baseline} L${arrowX},${baseline - 3} Z` }),
      s("path", { class: "floorplan__north-open", d: `M${arrowX},${barY - 7} L${arrowX + 5},${baseline} L${arrowX},${baseline - 3} Z` }),
      s("text", { x: arrowX - 10, y: baseline, "text-anchor": "end" }, "北"));
    svg.append(scale, north);
  }

  // One tooltip and one click handler for all tiles.
  const memoryAt = (target) => {
    const node = typeof target?.closest === "function" ? target.closest("[data-index]") : null;
    if (!node) return undefined;
    const hall = halls[Number(node.dataset.hall)];
    const memory = hall?.room.memories[Number(node.dataset.index)];
    return memory ? { memory, room: hall.room } : undefined;
  };
  tiles.addEventListener("mousemove", (event) => {
    const found = memoryAt(event.target);
    if (found) showTooltip(event, tileTooltip(found.memory, found.room));
  });
  tiles.addEventListener("mouseleave", hideTooltip);
  tiles.addEventListener("click", (event) => {
    const found = memoryAt(event.target);
    if (!found) return;
    hideTooltip();
    if (options.onTile) options.onTile(found.memory, found.room);
    else location.hash = href(`/memory/${encodeURIComponent(found.memory.label)}`);
  });
  return { svg, tileNodes, seals };
}

function applyHighlight(drawn, options) {
  if (!drawn) return;
  const category = options.highlightCategory || "";
  const humanOnly = Boolean(options.highlightHuman);
  drawn.svg.classList.toggle("floorplan--filtered", Boolean(category) || humanOnly);
  for (const tile of drawn.tileNodes) {
    const dim = (category && tile.dataset.category !== category) || (humanOnly && tile.dataset.human !== "1");
    tile.classList.toggle("is-dim", Boolean(dim));
  }
  for (const seal of drawn.seals.children) {
    const tile = drawn.tileNodes.find((node) => node.dataset.hall === seal.dataset.hall && node.dataset.index === seal.dataset.index);
    seal.classList.toggle("is-dim", Boolean(tile?.classList.contains("is-dim")));
  }
}

/**
 * Renders the palace floor plan into an element that fills its container's width.
 * rooms: the /api/map/floorplan rooms. options:
 *   height (px, or (width) => px), compact, onTile(memory, room), highlightCategory,
 *   highlightHuman (dim Agent-derived tiles), showSeals (default true).
 * The returned element has `update({ highlightCategory, highlightHuman })` to change highlights in place.
 */
export function floorplan(rooms, options = {}) {
  const state = { ...options };
  const host = h("div", { class: ["floorplan-host", options.compact && "floorplan-host--compact"] });
  let lastWidth = 0;
  let lastHeight = 0;
  let drawn;
  let revealed = false;
  let frame = 0;
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const heightFor = (width) => (typeof options.height === "function" ? options.height(width) : options.height ?? Math.round(width * 0.5));
  const draw = (width, height) => {
    const activeMode = options.compact || width < 560 ? MODES.compact : MODES.full;
    host.style.height = `${height}px`;
    const plan = computePlan(rooms, width, height, activeMode);
    const reveal = !revealed && !reduceMotion;
    revealed = true;
    drawn = drawPlan(plan, activeMode, state, reveal);
    applyHighlight(drawn, state);
    mount(host, drawn.svg);
  };
  const sync = (measuredWidth) => {
    if (!host.isConnected) {
      cleanup();
      return;
    }
    const width = Math.floor(measuredWidth ?? host.getBoundingClientRect().width);
    if (width <= 0) return;
    const height = Math.max(160, Math.round(heightFor(width)));
    if (Math.abs(width - lastWidth) > 4 || Math.abs(height - lastHeight) > 4) {
      lastWidth = width;
      lastHeight = height;
      draw(width, height);
    }
  };
  const onWindowResize = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      sync();
    });
  };
  const observer = new ResizeObserver((entries) => {
    sync(entries[0]?.contentRect.width);
  });
  const cleanup = () => {
    observer.disconnect();
    window.removeEventListener("resize", onWindowResize);
    if (frame) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
  };
  observer.observe(host);
  if (typeof options.height === "function") window.addEventListener("resize", onWindowResize);
  host.update = (next) => {
    Object.assign(state, next);
    applyHighlight(drawn, state);
  };
  host.disconnect = cleanup;
  return host;
}

/** Category legend entries present in the rooms, in display order (the five knowledge categories, then legacy ones). */
export function floorplanCategories(rooms) {
  const counts = new Map();
  for (const room of rooms) {
    for (const [category, count] of Object.entries(room.categories ?? {})) counts.set(category, (counts.get(category) ?? 0) + count);
  }
  return Object.keys(CATEGORY_LABELS)
    .filter((category) => counts.has(category))
    .map((category) => ({ category, count: counts.get(category) ?? 0, label: CATEGORY_LABELS[category], color: categoryColor(category) }))
    .concat(counts.has("unknown") ? [{ category: "unknown", count: counts.get("unknown"), label: "未分类", color: categoryColor("unknown") }] : []);
}
