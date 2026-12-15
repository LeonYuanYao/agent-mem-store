// 宫殿地图: the floor plan at full size, a semantic star map of every active memory, and the
// palace in 3D with the relationships between memories (palace3d.js, loaded on demand).

import { h, s, mount } from "../lib/dom.js";
import { proportion } from "../lib/charts.js";
import { floorplan, floorplanCategories } from "../lib/floorplan.js";
import { CATEGORY_LABELS, AUTHORITY_LABELS, categoryColor, label, num } from "../lib/format.js";
import { button, empty, hideTooltip, load, panel, segmented, showTooltip, tabs } from "../lib/ui.js";

const VIEWS = [
  { value: "plan", label: "平面图" },
  { value: "stars", label: "语义星图" },
  { value: "3d", label: "立体宫殿" }
];

/** Project hues for the star map: Global keeps the gamboge of the central hall; three more, then 其他项目. */
const STAR_COLORS = ["var(--star-1)", "var(--star-2)", "var(--star-3)"];

// ---------- Floor plan view ----------

function categoryToggles(rooms, current, onPick) {
  return h("div", { class: "palace-toggles", role: "group", "aria-label": "按类别突出显示" },
    floorplanCategories(rooms).map((item) => h("button", {
      type: "button",
      class: "palace-toggle",
      "aria-pressed": String(current === item.category),
      title: current === item.category ? "再点一次取消突出" : `只突出「${item.label}」`,
      onClick: () => onPick(current === item.category ? "" : item.category)
    },
    h("span", { class: "palace-toggle__swatch", style: { background: item.color } }),
    item.label,
    h("span", { class: "palace-toggle__count" }, num(item.count)))));
}

function hallTable(app, rooms) {
  return h("div", { class: "table-wrap" }, h("table", { class: "table palace-halls" },
    h("thead", null, h("tr", null,
      h("th", null, "厅"), h("th", { class: "num" }, "记忆"), h("th", { class: "num" }, "用户手写"),
      h("th", null, "类别构成"), h("th", { class: "num" }, "被注入次数"))),
    h("tbody", null, rooms.map((room) => {
      const target = room.kind === "global" ? app.href("/memories", { scope: "global" }) : app.href(`/project/${encodeURIComponent(room.id)}`);
      const injected = room.memories.reduce((sum, memory) => sum + (memory.injections ?? 0), 0);
      return h("tr", { dataset: { href: target }, onClick: (event) => { if (!event.target.closest?.("a")) app.navigate(target); } },
        h("td", null, h("a", { class: ["palace-halls__name", room.kind === "global" && "palace-halls__name--global"], href: target },
          room.kind === "global" ? "正殿" : room.name),
        room.kind === "global" ? h("span", { class: "muted small" }, "　全局记忆") : null),
        h("td", { class: "num" }, num(room.total)),
        h("td", { class: "num" }, room.human ? num(room.human) : h("span", { class: "muted" }, "0")),
        h("td", { class: "palace-halls__mix" }, proportion(Object.keys(CATEGORY_LABELS)
          .concat("unknown")
          .filter((category) => room.categories[category])
          .map((category) => ({ label: label(CATEGORY_LABELS, category), value: room.categories[category], color: categoryColor(category) })))),
        h("td", { class: "num" }, num(injected)));
    }))));
}

function planView(app, query, result, onCleanup) {
  const rooms = result.rooms;
  if (!rooms.length) {
    return panel({ body: empty("宫殿还是空的", "写下第一条记忆，或者等 Dreaming 夜里从你的会话里提炼。",
      h("a", { class: "btn btn--primary", href: app.href("/remember") }, "新建记忆")) });
  }
  const state = { category: query.get("cat") ?? "", human: query.get("human") === "1" };
  const plan = floorplan(rooms, {
    height: (width) => {
      const maxByViewport = Math.max(420, Math.round(window.innerHeight - 270));
      const minHeight = width < 560 ? 320 : 420;
      return Math.round(Math.min(maxByViewport, Math.max(minHeight, width * 0.48)));
    },
    highlightCategory: state.category,
    highlightHuman: state.human
  });
  onCleanup?.(() => plan.disconnect?.());
  const sync = () => {
    plan.update({ highlightCategory: state.category, highlightHuman: state.human });
    // Record the filter in the URL without a hashchange, which would re-render the page.
    history.replaceState(null, "", app.href("/map", { view: "plan", cat: state.category, human: state.human ? "1" : "" }));
  };
  const toolbarHost = h("div", { class: "palace-toolbar" });
  const drawToolbar = () => mount(toolbarHost,
    categoryToggles(rooms, state.category, (category) => { state.category = category; drawToolbar(); sync(); }),
    h("span", { class: "spacer" }),
    segmented([{ value: "all", label: "全部" }, { value: "human", label: "只看用户手写" }], state.human ? "human" : "all", (value) => {
      state.human = value === "human";
      drawToolbar();
      sync();
    }, "按作者筛选"));
  drawToolbar();
  const total = rooms.reduce((sum, room) => sum + room.total, 0);
  const human = rooms.reduce((sum, room) => sum + room.human, 0);
  app.setTitle("宫殿地图", `${num(rooms.length)} 个厅，${num(total)} 条在用记忆`);
  return [
    h("section", { class: "palace-plan", "aria-label": "宫殿平面图" },
      toolbarHost,
      plan,
      h("p", { class: "muted small" },
        `每个项目是一个厅，全局记忆在正殿；厅的大小按记忆数。一格是一条记忆，颜色是类别，朱红小印表示用户手写（共 ${num(human)} 条，占 ${num(Math.round((human / Math.max(1, total)) * 100))}%）。点一格打开那条记忆，点厅名打开项目。`)),
    panel({ title: "各厅", hint: `${num(rooms.length)} 个厅，${num(total)} 条在用记忆`, flush: true, body: hallTable(app, rooms) })
  ];
}

// ---------- Semantic star map ----------

function starGroups(result, colorBy) {
  if (colorBy === "category") {
    const present = new Set(result.points.map((point) => point.category));
    return Object.keys(CATEGORY_LABELS).concat("unknown").filter((category) => present.has(category)).map((category) => ({
      key: category,
      label: category === "unknown" ? "未分类" : CATEGORY_LABELS[category],
      color: categoryColor(category),
      count: result.points.filter((point) => point.category === category).length,
      match: (point) => point.category === category
    }));
  }
  const groups = [];
  const named = [];
  let colorIndex = 0;
  for (const project of result.projects) {
    if (project.id === "global") {
      groups.push({ key: "global", label: "全局（正殿）", color: "var(--star-global)", count: project.count, match: (point) => point.scopeKind === "global" });
    } else if (colorIndex < STAR_COLORS.length) {
      named.push(project.id);
      groups.push({ key: project.id, label: project.name, color: STAR_COLORS[colorIndex], count: project.count, match: (point) => point.projectId === project.id });
      colorIndex += 1;
    }
  }
  const others = result.projects.filter((project) => project.id !== "global" && !named.includes(project.id));
  if (others.length) {
    groups.push({
      key: "other",
      label: `其他 ${others.length} 个项目`,
      color: "var(--ink-3)",
      hollow: true,
      count: others.reduce((sum, project) => sum + project.count, 0),
      title: others.map((project) => `${project.name} ${project.count}`).join("，"),
      match: (point) => point.scopeKind === "project" && !named.includes(point.projectId)
    });
  }
  return groups;
}

function starTooltip(point) {
  return [
    h("div", { class: "floorplan-tip__head" },
      point.authority === "human_authored" ? h("span", { class: "floorplan-tip__seal" }, "印") : null,
      h("span", { class: "floorplan-tip__ref" }, point.label),
      h("span", null, `${point.scopeKind === "global" ? "全局" : point.projectName} · ${label(CATEGORY_LABELS, point.category)}`)),
    h("div", { class: "tooltip__title" }, point.title || point.excerpt || (point.sensitivity === "private" ? "私密记忆" : "（无摘要）")),
    h("div", { class: "floorplan-tip__meta" },
      `${AUTHORITY_LABELS[point.authority] ?? point.authority} · ${point.injections ? `注入 ${num(point.injections)} 次` : "还没被注入过"}`)
  ];
}

/** Scatter of the semantic layout with wheel zoom, drag pan and hover; sizes itself to its container. */
function starMap(app, result, groups, highlight) {
  const points = result.points;
  const host = h("div", { class: "starmap" });
  const maxInjections = Math.max(1, ...points.map((point) => point.injections));
  const radius = (point) => 2.6 + 5 * Math.sqrt(point.injections / maxInjections);
  const groupOf = points.map((point) => groups.find((group) => group.match(point)));
  const bounds = points.reduce((box, point) => ({
    minX: Math.min(box.minX, point.x), maxX: Math.max(box.maxX, point.x),
    minY: Math.min(box.minY, point.y), maxY: Math.max(box.maxY, point.y)
  }), { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity });
  const view = { scale: 1, x: 0, y: 0 };
  let marks = [];
  let base = { scale: 1, offsetX: 0, offsetY: 0, width: 0, height: 0 };
  let svg;

  const project = (point) => ({
    x: (base.offsetX + (point.x - bounds.minX) * base.scale) * view.scale + view.x,
    y: (base.offsetY + (point.y - bounds.minY) * base.scale) * view.scale + view.y
  });
  const position = () => {
    marks.forEach((mark, index) => {
      const { x, y } = project(points[index]);
      const r = Number(mark.dataset.r);
      if (mark.tagName === "rect") {
        mark.setAttribute("x", (x - r).toFixed(1));
        mark.setAttribute("y", (y - r).toFixed(1));
      } else {
        mark.setAttribute("cx", x.toFixed(1));
        mark.setAttribute("cy", y.toFixed(1));
      }
    });
    host.classList.toggle("starmap--zoomed", view.scale !== 1 || view.x !== 0 || view.y !== 0);
  };
  const applyHighlight = () => {
    marks.forEach((mark, index) => mark.classList.toggle("is-dim", Boolean(highlight.key) && groupOf[index]?.key !== highlight.key));
  };

  const draw = (width, height) => {
    const pad = 22;
    const spanX = Math.max(1e-6, bounds.maxX - bounds.minX);
    const spanY = Math.max(1e-6, bounds.maxY - bounds.minY);
    const scale = Math.min((width - 2 * pad) / spanX, (height - 2 * pad) / spanY);
    base = { scale, offsetX: (width - spanX * scale) / 2, offsetY: (height - spanY * scale) / 2, width, height };
    svg = s("svg", { class: "starmap__svg", width, height, viewBox: `0 0 ${width} ${height}`, role: "img",
      "aria-label": `语义星图：${num(points.length)} 条记忆，语义相近的靠得更近` });
    svg.appendChild(s("rect", { class: "starmap__frame", x: 0.5, y: 0.5, width: width - 1, height: height - 1, rx: 6 }));
    const layer = s("g", { class: "starmap__points" });
    // Draw rarely injected points first so the busiest memories stay on top.
    const order = points.map((_, index) => index).sort((left, right) => points[left].injections - points[right].injections);
    marks = new Array(points.length);
    for (const index of order) {
      const point = points[index];
      const group = groupOf[index];
      const r = radius(point);
      const attributes = {
        class: ["starmap__point", group?.hollow && "starmap__point--hollow", point.authority === "human_authored" && "starmap__point--human"],
        dataset: { index, r: point.authority === "human_authored" ? r * 0.9 : r },
        style: { "--c": group?.color ?? "var(--ink-3)" }
      };
      const mark = point.authority === "human_authored"
        ? s("rect", { ...attributes, width: r * 1.8, height: r * 1.8, rx: 1 })
        : s("circle", { ...attributes, r });
      marks[index] = mark;
      layer.appendChild(mark);
    }
    svg.appendChild(layer);
    position();
    applyHighlight();

    const pointAt = (target) => {
      const node = typeof target?.closest === "function" ? target.closest(".starmap__point") : null;
      return node ? points[Number(node.dataset.index)] : undefined;
    };
    let drag;
    svg.addEventListener("mousemove", (event) => {
      if (drag) {
        const dx = event.clientX - drag.x;
        const dy = event.clientY - drag.y;
        if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
        view.x = drag.viewX + dx;
        view.y = drag.viewY + dy;
        position();
        hideTooltip();
        return;
      }
      const point = pointAt(event.target);
      if (point) showTooltip(event, starTooltip(point));
      else hideTooltip();
    });
    svg.addEventListener("mouseleave", () => { drag = undefined; hideTooltip(); });
    svg.addEventListener("mousedown", (event) => {
      if (event.button !== 0) return;
      drag = { x: event.clientX, y: event.clientY, viewX: view.x, viewY: view.y, moved: false };
    });
    svg.addEventListener("mouseup", (event) => {
      const wasDrag = drag?.moved;
      drag = undefined;
      if (wasDrag) return;
      const point = pointAt(event.target);
      if (point) {
        hideTooltip();
        app.navigate(app.href(`/memory/${encodeURIComponent(point.label)}`));
      }
    });
    svg.addEventListener("wheel", (event) => {
      event.preventDefault();
      const box = svg.getBoundingClientRect();
      const cursorX = event.clientX - box.left;
      const cursorY = event.clientY - box.top;
      const next = Math.min(10, Math.max(1, view.scale * Math.exp(-event.deltaY * 0.0015)));
      const ratio = next / view.scale;
      view.x = cursorX - (cursorX - view.x) * ratio;
      view.y = cursorY - (cursorY - view.y) * ratio;
      view.scale = next;
      if (next === 1) { view.x = 0; view.y = 0; }
      position();
    }, { passive: false });
    svg.addEventListener("dblclick", () => host.reset());
    return svg;
  };

  let lastWidth = 0;
  let lastHeight = 0;
  const observer = new ResizeObserver((entries) => {
    const rect = entries[0]?.contentRect;
    const width = Math.floor(rect?.width ?? 0);
    const height = Math.floor(rect?.height ?? 0);
    if (width > 0 && height > 0 && (Math.abs(width - lastWidth) > 4 || Math.abs(height - lastHeight) > 4)) {
      lastWidth = width;
      lastHeight = height;
      mount(host, draw(width, height));
    }
    if (!host.isConnected) observer.disconnect();
  });
  observer.observe(host);
  host.disconnect = () => observer.disconnect();
  host.reset = () => {
    view.scale = 1;
    view.x = 0;
    view.y = 0;
    position();
  };
  host.highlight = (key) => {
    highlight.key = key;
    applyHighlight();
  };
  return host;
}

function starLegend(groups, current, onPick) {
  return h("div", { class: "palace-toggles", role: "group", "aria-label": "图例，点击突出一组" }, groups.map((group) => h("button", {
    type: "button",
    class: "palace-toggle",
    "aria-pressed": String(current === group.key),
    title: group.title ?? (current === group.key ? "再点一次取消突出" : `只突出「${group.label}」`),
    onClick: () => onPick(current === group.key ? "" : group.key)
  },
  h("span", { class: ["palace-toggle__swatch", "palace-toggle__swatch--dot", group.hollow && "palace-toggle__swatch--hollow"], style: { "--c": group.color } }),
  group.label,
  h("span", { class: "palace-toggle__count" }, num(group.count)))));
}

const EMPTY_REASONS = {
  no_active_index: ["还没有检索索引", "后台 worker 写入记忆后会自动构建检索索引。稍后刷新本页；一直没有的话，到系统状态页看看 worker 是否在运行。"],
  index_files_unreadable: ["读不到检索索引的向量文件", "索引目录可能已被清理。等 worker 重建索引后再刷新；系统状态页能看到索引的情况。"],
  no_indexed_memories: ["检索索引里还没有在用的记忆", "新写入的记忆要等 worker 重建索引后才会出现在星图上。"]
};

function starsView(app, query, result, onCleanup) {
  if (!result.points.length) {
    const [title, text] = EMPTY_REASONS[result.reason] ?? ["星图暂时画不出来", "稍后刷新本页再试。"];
    return panel({ body: empty(title, text, h("a", { class: "btn btn--small", href: app.href("/system") }, "查看系统状态")) });
  }
  const state = { color: query.get("color") === "category" ? "category" : "project", focus: query.get("focus") ?? "" };
  const groups = starGroups(result, state.color);
  if (!groups.some((group) => group.key === state.focus)) state.focus = "";
  const highlight = { key: state.focus };
  const map = starMap(app, result, groups, highlight);
  onCleanup?.(() => map.disconnect?.());
  const legendHost = h("div");
  // Record the focus in the URL without a hashchange, which would re-render the map and reset zoom.
  const sync = () => history.replaceState(null, "", app.href("/map", { view: "stars", color: state.color === "category" ? "category" : "", focus: state.focus }));
  const drawLegend = () => mount(legendHost, starLegend(groups, state.focus, (key) => {
    state.focus = key;
    map.highlight(key);
    drawLegend();
    sync();
  }));
  drawLegend();
  const methodNote = result.method === "tsne" ? "t-SNE" : "主成分分析（PCA）";
  return h("section", { class: "palace-stars", "aria-label": "语义星图" },
    h("div", { class: "palace-toolbar" },
      segmented([{ value: "project", label: "按项目着色" }, { value: "category", label: "按类别着色" }], state.color, (value) => {
        app.navigate(app.href("/map", { view: "stars", color: value === "category" ? "category" : "" }), { replace: true });
      }, "着色方式"),
      h("p", { class: "muted small palace-stars__note" },
        `语义相近的记忆靠得更近。位置由检索索引里的向量经 ${methodNote} 降到平面，坐标轴本身没有含义；点越大，被注入得越多；方块是用户手写。`),
      h("span", { class: "spacer" }),
      button("复位", () => map.reset(), { small: true, variant: "ghost", title: "恢复缩放和平移（也可双击图）" })),
    legendHost,
    map,
    h("p", { class: "muted small" }, `${num(result.points.length)} 条在用记忆 · 滚轮缩放，拖动平移，双击复位 · 索引 ${result.indexRevisionId ?? ""}`));
}

// ---------- Page ----------

/** Loads Three.js and the 3D view with the data it draws. */
async function loadPalace3d(app) {
  let module;
  try {
    module = await import("./palace3d.js");
  } catch (error) {
    console.error(error);
    throw new Error("没能加载 3D 宫殿的脚本（Three.js 由 Dashboard 从 MemStore 的依赖里提供）。在 MemStore 目录运行 pnpm install 后重启 Dashboard 再试。");
  }
  const [rooms, relations] = await Promise.all([app.api.get("/api/map/floorplan"), app.api.get("/api/map/relations")]);
  return { module, rooms: rooms.rooms, relations };
}

export default async function render({ root, query, app }) {
  const requested = query.get("view");
  const view = VIEWS.some((item) => item.value === requested) ? requested : "plan";
  app.setTitle("宫殿地图", "");
  const body = h("div", { class: "stack palace-map" });
  root.append(
    tabs(VIEWS, view, (value) => app.navigate(app.href("/map", { view: value === "plan" ? "" : value }))),
    body);
  let cleanupView;
  const setCleanup = (fn) => {
    cleanupView?.();
    cleanupView = fn;
  };
  if (view === "plan") {
    await load(body, () => app.api.get("/api/map/floorplan"), (result) => planView(app, query, result, setCleanup));
  } else if (view === "stars") {
    await load(body, () => app.api.get("/api/map/semantic"), (result) => starsView(app, query, result, setCleanup));
  } else {
    await load(body, () => loadPalace3d(app), ({ module, rooms, relations }) => {
      const built = module.palace3dView(app, query, rooms, relations);
      setCleanup(built.cleanup);
      return built.element;
    });
  }
  return () => {
    hideTooltip();
    cleanupView?.();
  };
}
