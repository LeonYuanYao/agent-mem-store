// 立体宫殿: the palace in 3D with relationships derived from the data (#/map?view=3d).
// Loaded by map.js only when the view is opened, so Three.js downloads only then.

import { h, mount } from "../lib/dom.js";
import { legend } from "../lib/charts.js";
import { floorplanCategories } from "../lib/floorplan.js";
import { AUTHORITY_LABELS, CATEGORY_LABELS, label, num } from "../lib/format.js";
import { button, empty, hideTooltip, panel, showTooltip } from "../lib/ui.js";
import { createPalaceScene } from "../lib/palace3d/scene.js";

const LAYERS = [
  { kind: "together", label: "常一起被用", color: "var(--azurite)" },
  { kind: "echo", label: "跨厅回响", color: "var(--gamboge)" },
  { kind: "duplicate", label: "疑似重复", color: "var(--cinnabar)" }
];
const ITEM_PREVIEW = 8;

const SEMANTIC_REASONS = {
  no_active_index: "还没有检索索引",
  index_files_unreadable: "读不到检索索引的向量文件",
  no_indexed_memories: "检索索引里还没有在用的记忆",
  too_many_memories: "记忆太多，两两比较太慢，已跳过"
};

function clip(text, length) {
  const compact = (text ?? "").replace(/\s+/g, " ").trim();
  return compact.length > length ? `${compact.slice(0, length - 1)}…` : compact;
}

function titleOf(memory) {
  if (!memory) return "（已不在宫殿里）";
  if (memory.title) return memory.title;
  if (memory.sensitivity === "private") return "私密记忆";
  return clip(memory.text, 48) || "（无摘要）";
}

/** label → { memory, room } for every tile on the plan. */
function indexRooms(rooms) {
  const index = new Map();
  for (const room of rooms) for (const memory of room.memories) index.set(memory.label, { memory, room });
  return index;
}

function roomName(room) {
  return room?.kind === "global" ? "正殿" : room?.name ?? "";
}

// ---------- What the data says about one memory ----------

function relatedTo(target, relations) {
  const other = (pair) => (pair.a === target ? pair.b : pair.a);
  const touches = (pair) => pair.a === target || pair.b === target;
  return {
    duplicates: relations.duplicates.filter(touches).map((pair) => ({ label: other(pair), note: `相似度 ${pair.similarity.toFixed(3)}` })),
    echoes: relations.echoes.filter(touches).map((pair) => ({ label: other(pair), note: `相似度 ${pair.similarity.toFixed(3)}` })),
    together: relations.together.filter(touches).map((pair) => ({ label: other(pair), note: `一起注入 ${num(pair.count)} 次` })),
    neighbors: (relations.neighbors[target] ?? []).map((entry) => ({ label: entry.label, note: `相似度 ${entry.similarity.toFixed(3)}` })),
    theme: relations.themes.find((theme) => theme.members.includes(target)) ?? null
  };
}

function focusForMemory(target, related) {
  const edges = [
    ...related.duplicates.map((entry) => ({ a: target, b: entry.label, kind: "duplicate" })),
    ...related.echoes.map((entry) => ({ a: target, b: entry.label, kind: "echo" })),
    ...related.together.map((entry) => ({ a: target, b: entry.label, kind: "together" }))
  ];
  const linked = new Set(edges.map((edge) => edge.b));
  for (const entry of related.neighbors) {
    if (!linked.has(entry.label)) edges.push({ a: target, b: entry.label, kind: "neighbor" });
  }
  return { labels: [target, ...edges.map((edge) => edge.b)], edges };
}

// ---------- Insights ----------

function pairItems(pairs, kind, note) {
  return pairs.map((pair) => ({ kind: "pair", pair, note: note(pair), labels: [pair.a, pair.b], edges: [{ a: pair.a, b: pair.b, kind }] }));
}

function buildInsights(relations, index) {
  const rules = relations.rules;
  const semanticNote = relations.semanticUnavailable ? `${SEMANTIC_REASONS[relations.semanticUnavailable] ?? "语义关联暂时算不出来"}，这一项暂时没有。` : null;
  const hallsOf = (labels) => new Set(labels.map((item) => index.get(item)?.room.id)).size;
  const dormantByHall = new Map();
  for (const item of relations.dormant.labels) {
    const room = index.get(item)?.room;
    if (!room) continue;
    const entry = dormantByHall.get(room.id) ?? { room, labels: [] };
    entry.labels.push(item);
    dormantByHall.set(room.id, entry);
  }
  return [
    {
      key: "duplicate", title: "疑似重复", unit: "对", color: "var(--cinnabar)", unavailable: semanticNote,
      text: `向量几乎一样（相似度 ≥ ${rules.duplicateSimilarity}）又互为最近邻的两条，多半在说同一件事。可以合并，或者归档其中一条。`,
      items: pairItems(relations.duplicates, "duplicate", (pair) => `相似度 ${pair.similarity.toFixed(3)}${hallsOf([pair.a, pair.b]) > 1 ? " · 跨厅" : ""}`)
    },
    {
      key: "echo", title: "跨厅回响", unit: "对", color: "var(--gamboge)", unavailable: semanticNote,
      text: "不同厅里讲同一件事的两条。全局里已经有的，项目里的副本可以去掉；几个项目都用得上的，可以考虑升为全局。",
      items: pairItems(relations.echoes, "echo", (pair) => `相似度 ${pair.similarity.toFixed(3)}`)
    },
    {
      key: "together", title: "常一起被用", unit: "对", color: "var(--azurite)",
      text: `同一次提问里一起被注入过 ${rules.togetherMinimum} 次以上。总是一起出现的几条，可以合成一条，或者写进同一份文档。`,
      items: pairItems(relations.together, "together", (pair) => `一起注入 ${num(pair.count)} 次${pair.crossHall ? " · 跨厅" : ""}`)
    },
    {
      key: "theme", title: "主题群", unit: "个", color: "var(--ochre)", unavailable: semanticNote,
      text: `语义上互为近邻的记忆连成的群（至少 ${rules.themeMinimumSize} 条），以最有代表性的一条命名。横跨几个厅的群，说明同一类知识散在不同项目里，适合整理成一份文档或 skill。`,
      summary: relations.themes.filter((theme) => theme.halls > 1).length
        ? `其中 ${num(relations.themes.filter((theme) => theme.halls > 1).length)} 个横跨多个厅` : null,
      items: relations.themes.map((theme) => ({
        kind: "theme", theme, labels: theme.members,
        note: `${num(theme.members.length)} 条${theme.halls > 1 ? ` · ${num(theme.halls)} 个厅` : ""}`,
        edges: theme.members.slice(1).map((member) => ({ a: theme.center, b: member, kind: "theme" }))
      }))
    },
    {
      key: "hub", title: "枢纽记忆", unit: "条", color: "var(--azurite)",
      text: "和最多记忆一起被注入的几条，处在常用知识的中心。改动它们影响面最大。",
      items: relations.hubs.map((hub) => {
        const pairs = relations.together.filter((pair) => pair.a === hub.label || pair.b === hub.label);
        return {
          kind: "memory", target: hub.label, note: `和 ${num(hub.partners)} 条一起被用，共 ${num(hub.count)} 次`,
          labels: [hub.label, ...pairs.map((pair) => (pair.a === hub.label ? pair.b : pair.a))],
          edges: pairs.map((pair) => ({ a: pair.a, b: pair.b, kind: "together" }))
        };
      })
    },
    {
      key: "dormant", title: "沉睡记忆", unit: "条", color: "var(--ink-3)", count: relations.dormant.total,
      text: `写入 ${rules.dormantDays} 天以上、从没被自动注入过的记忆。它们在宫殿里是平铺的地砖；长期用不上的，可以考虑归档。`,
      items: [...dormantByHall.values()]
        .sort((left, right) => right.labels.length - left.labels.length)
        .map((entry) => ({ kind: "hall", room: entry.room, note: `${num(entry.labels.length)} 条`, labels: entry.labels, edges: [] }))
    }
  ];
}

// ---------- View ----------

/** Builds the 3D view; returns { element, cleanup }. */
export function palace3dView(app, query, rooms, relations) {
  if (!rooms.length) {
    return { element: panel({ body: empty("宫殿还是空的", "写下第一条记忆，或者等 Dreaming 夜里从你的会话里提炼。") }), cleanup: () => {} };
  }
  const index = indexRooms(rooms);
  const insights = buildInsights(relations, index);
  const state = { layers: new Set(LAYERS.map((layer) => layer.kind)), insight: null, item: null, selected: null };
  /** Insights whose whole item list is shown. */
  const expanded = new Set();

  const stage = h("div", { class: "p3d-stage" });
  const selectionHost = h("div");
  const insightHost = h("div", { class: "p3d-insights" });
  const layerHost = h("div", { class: "palace-toggles", role: "group", "aria-label": "显示哪些关联" });

  let scene;
  try {
    scene = createPalaceScene(stage, rooms, {
      onHover: (memory, event) => {
        if (memory && event) showTooltip(event, tooltip(memory));
        else hideTooltip();
      },
      onSelect: (target) => select(target),
      onOpen: (target) => app.navigate(app.href(`/memory/${encodeURIComponent(target)}`)),
      onHall: () => {}
    });
  } catch (error) {
    console.error(error);
    return {
      element: panel({
        body: empty("这个浏览器画不出 3D 宫殿", "没能创建 WebGL 画布（可能关了硬件加速）。平面图和语义星图不受影响。",
          h("a", { class: "btn btn--small", href: app.href("/map") }, "回到平面图"))
      }),
      cleanup: () => {}
    };
  }

  scene.setBaseEdges({
    together: relations.together,
    echo: relations.echoes,
    duplicate: relations.duplicates
  });

  function memoryLink(target) {
    return h("a", {
      class: "ref p3d-ref", href: app.href(`/memory/${encodeURIComponent(target)}`), title: "打开这条记忆",
      onClick: (event) => event.stopPropagation()
    }, target);
  }

  function tooltip(memory) {
    const entry = index.get(memory.label);
    const related = relatedTo(memory.label, relations);
    const counts = [
      related.duplicates.length ? `疑似重复 ${related.duplicates.length}` : null,
      related.echoes.length ? `跨厅回响 ${related.echoes.length}` : null,
      related.together.length ? `常一起被用 ${related.together.length}` : null
    ].filter(Boolean);
    return [
      h("div", { class: "floorplan-tip__head" },
        memory.authority === "human_authored" ? h("span", { class: "floorplan-tip__seal" }, "印") : null,
        h("span", { class: "floorplan-tip__ref" }, memory.label),
        h("span", null, `${roomName(entry?.room)} · ${label(CATEGORY_LABELS, memory.category)}`)),
      h("div", { class: "tooltip__title" }, titleOf(memory)),
      memory.sensitivity !== "private" && memory.title && memory.text ? h("div", { class: "floorplan-tip__text" }, clip(memory.text, 110)) : null,
      h("div", { class: "floorplan-tip__meta" },
        `${AUTHORITY_LABELS[memory.authority] ?? memory.authority} · ${memory.injections ? `注入 ${num(memory.injections)} 次` : "还没被注入过"}`),
      counts.length ? h("div", { class: "floorplan-tip__meta" }, counts.join(" · ")) : null,
      h("div", { class: "floorplan-tip__meta" }, "点一下看关联，双击打开")
    ];
  }

  // ---------- Focus ----------

  /** `sync` records the selection in the URL; only user actions do, never the first render. */
  function applyFocus({ frame = false, sync = true } = {}) {
    let focus = null;
    if (state.selected) {
      focus = focusForMemory(state.selected, relatedTo(state.selected, relations));
    } else if (state.insight) {
      const insight = insights.find((item) => item.key === state.insight);
      const items = state.item === null ? insight?.items ?? [] : [insight?.items[state.item]].filter(Boolean);
      focus = { labels: items.flatMap((item) => item.labels), edges: items.flatMap((item) => item.edges) };
    }
    scene.focus(focus);
    scene.select(state.selected);
    if (frame && focus?.labels.length) scene.frame(focus.labels);
    if (sync) history.replaceState(null, "", app.href("/map", { view: "3d", sel: state.selected ?? "" }));
  }

  function select(target, { frame = false, sync = true } = {}) {
    state.selected = target && index.has(target) ? target : null;
    drawSelection();
    applyFocus({ frame, sync });
  }

  /** Opens an insight (or one of its items); clicking the open one again closes it. */
  function chooseInsight(key, item = null) {
    if (state.insight === key && state.item === item) showInsight(null);
    else showInsight(key, item);
  }

  function showInsight(key, item = null) {
    state.insight = key;
    state.item = key === null ? null : item;
    // An item further down than the preview must be on screen to show it is the active one.
    if (key !== null && item !== null && item >= ITEM_PREVIEW) expanded.add(key);
    state.selected = null;
    drawSelection();
    drawInsights();
    applyFocus({ frame: state.insight !== null });
  }

  // ---------- Side panel: the selected memory ----------

  function relatedList(title, entries, color) {
    if (!entries.length) return null;
    return h("div", { class: "p3d-related" },
      h("div", { class: "p3d-related__title" },
        h("span", { class: "p3d-swatch", style: { background: color } }), title, h("span", { class: "muted" }, num(entries.length))),
      entries.map((entry) => h("button", { type: "button", class: "p3d-row", onClick: () => select(entry.label, { frame: true }) },
        memoryLink(entry.label),
        h("span", { class: "p3d-row__text" }, titleOf(index.get(entry.label)?.memory)),
        h("span", { class: "p3d-row__note" }, entry.note))));
  }

  function drawSelection() {
    if (!state.selected) {
      mount(selectionHost);
      return;
    }
    const { memory, room } = index.get(state.selected);
    const related = relatedTo(state.selected, relations);
    const none = !related.duplicates.length && !related.echoes.length && !related.together.length && !related.neighbors.length;
    mount(selectionHost, h("section", { class: "p3d-card p3d-card--selected", "aria-label": "选中的记忆" },
      h("div", { class: "p3d-card__head" },
        memory.authority === "human_authored" ? h("span", { class: "floorplan-tip__seal" }, "印") : null,
        memoryLink(memory.label),
        h("span", { class: "muted small" }, `${roomName(room)} · ${label(CATEGORY_LABELS, memory.category)}`),
        h("span", { class: "spacer" }),
        button("", () => select(null), { small: true, variant: "ghost", iconName: "x", title: "取消选中（Esc）" })),
      h("p", { class: "p3d-card__title" }, titleOf(memory)),
      memory.sensitivity !== "private" && memory.text ? h("p", { class: "p3d-card__text" }, clip(memory.text, 160)) : null,
      h("p", { class: "muted small" }, `${AUTHORITY_LABELS[memory.authority] ?? memory.authority} · ${memory.injections ? `注入 ${num(memory.injections)} 次` : "还没被注入过"}`),
      relatedList("疑似重复", related.duplicates, "var(--cinnabar)"),
      relatedList("跨厅回响", related.echoes, "var(--gamboge)"),
      relatedList("常一起被用", related.together, "var(--azurite)"),
      relatedList("语义最近的几条", related.neighbors, "var(--malachite)"),
      related.theme ? h("button", {
        type: "button", class: "p3d-row p3d-row--theme",
        onClick: () => showInsight("theme", insights.find((item) => item.key === "theme").items.findIndex((item) => item.theme === related.theme))
      },
      h("span", { class: "p3d-swatch", style: { background: "var(--ochre)" } }),
      h("span", { class: "p3d-row__text" }, `属于主题群「${titleOf(index.get(related.theme.center)?.memory)}」`),
      h("span", { class: "p3d-row__note" }, `${num(related.theme.members.length)} 条`)) : null,
      none ? h("p", { class: "muted small" }, "数据里没找到和它明显相关的记忆。") : null,
      h("a", { class: "btn btn--small", href: app.href(`/memory/${encodeURIComponent(memory.label)}`) }, "打开这条记忆")));
  }

  // ---------- Side panel: insights ----------

  function itemRow(insight, item, position) {
    const active = state.insight === insight.key && state.item === position;
    let body;
    if (item.kind === "pair") {
      body = [
        h("span", { class: "p3d-pair" },
          memoryLink(item.pair.a), h("span", { class: "p3d-row__text" }, titleOf(index.get(item.pair.a)?.memory))),
        h("span", { class: "p3d-pair" },
          memoryLink(item.pair.b), h("span", { class: "p3d-row__text" }, titleOf(index.get(item.pair.b)?.memory)))
      ];
    } else if (item.kind === "theme") {
      body = [h("span", { class: "p3d-pair" }, memoryLink(item.theme.center), h("span", { class: "p3d-row__text" }, titleOf(index.get(item.theme.center)?.memory)))];
    } else if (item.kind === "memory") {
      body = [h("span", { class: "p3d-pair" }, memoryLink(item.target), h("span", { class: "p3d-row__text" }, titleOf(index.get(item.target)?.memory)))];
    } else {
      body = [h("span", { class: "p3d-row__text" }, roomName(item.room))];
    }
    return h("button", {
      type: "button", class: ["p3d-row", "p3d-row--item", active && "is-active"], "aria-pressed": String(active),
      onClick: () => chooseInsight(insight.key, position)
    }, h("span", { class: "p3d-row__body" }, body), h("span", { class: "p3d-row__note" }, item.note));
  }

  function drawInsights() {
    mount(insightHost,
      h("h2", { class: "p3d-side__title" }, "从数据里看出的关联"),
      insights.map((insight) => {
        const count = insight.count ?? insight.items.length;
        const open = state.insight === insight.key;
        const shown = expanded.has(insight.key) ? insight.items : insight.items.slice(0, ITEM_PREVIEW);
        return h("section", { class: ["p3d-card", open && "is-open"] },
          h("button", {
            type: "button", class: "p3d-card__toggle", "aria-expanded": String(open),
            disabled: count === 0, onClick: () => chooseInsight(insight.key)
          },
          h("span", { class: "p3d-swatch", style: { background: insight.color } }),
          h("span", { class: "p3d-card__name" }, insight.title),
          h("span", { class: "p3d-card__count" }, `${num(count)} ${insight.unit}`)),
          h("p", { class: "p3d-card__text" }, insight.unavailable ?? insight.text, insight.summary ? `（${insight.summary}）` : null),
          open && insight.items.length ? h("div", { class: "p3d-items" },
            shown.map((item, position) => itemRow(insight, item, position)),
            insight.items.length > shown.length
              ? button(`再显示 ${num(insight.items.length - shown.length)} 项`, () => { expanded.add(insight.key); drawInsights(); }, { small: true, variant: "ghost" })
              : null) : null);
      }));
  }

  function drawLayers() {
    mount(layerHost, LAYERS.map((layer) => {
      const count = layer.kind === "together" ? relations.together.length : layer.kind === "echo" ? relations.echoes.length : relations.duplicates.length;
      const on = state.layers.has(layer.kind);
      return h("button", {
        type: "button", class: "palace-toggle", "aria-pressed": String(on),
        title: on ? `隐藏「${layer.label}」的连线` : `显示「${layer.label}」的连线`,
        onClick: () => {
          if (on) state.layers.delete(layer.kind);
          else state.layers.add(layer.kind);
          scene.setLayers(state.layers);
          drawLayers();
        }
      }, h("span", { class: "palace-toggle__swatch palace-toggle__swatch--line", style: { background: layer.color } }), layer.label,
      h("span", { class: "palace-toggle__count" }, num(count)));
    }));
  }

  drawLayers();
  drawInsights();
  const initial = query.get("sel");
  // The selection is already in the URL; writing it again could land on another page if the
  // user left while this view was loading.
  if (initial && index.has(initial)) select(initial, { frame: true, sync: false });

  const onKeyDown = (event) => {
    if (event.key !== "Escape") return;
    if (state.selected) select(null);
    else if (state.insight) chooseInsight(state.insight, state.item);
  };
  document.addEventListener("keydown", onKeyDown);

  const total = rooms.reduce((sum, room) => sum + room.memories.length, 0);
  app.setTitle("宫殿地图", `${num(rooms.length)} 个厅，${num(total)} 条在用记忆`);
  const element = h("section", { class: "p3d", "aria-label": "立体宫殿" },
    h("div", { class: "palace-toolbar" },
      layerHost,
      h("span", { class: "spacer" }),
      button("俯视", () => scene.topView(), { small: true, variant: "ghost", title: "从正上方看，像平面图" }),
      button("复位", () => scene.reset(), { small: true, variant: "ghost", title: "回到初始视角" })),
    h("div", { class: "p3d-main" },
      h("div", { class: "p3d-stage-wrap" }, stage,
        h("p", { class: "p3d-hint" }, "拖动旋转 · 右键或 Shift 拖动平移 · 滚轮缩放 · 点方块看关联 · 双击打开")),
      h("aside", { class: "p3d-side" }, selectionHost, insightHost)),
    h("p", { class: "muted small" },
      "正殿在中央，每个项目是围着它的一座厅，门朝正殿。一块方块是一条记忆，颜色是类别，高度随被注入的次数增长（对数），从没被注入过的平铺在地上；朱红小印是用户手写。弧线是从现有数据里算出的关联：同一次提问里一起被注入（石青）、不同厅里讲同一件事（藤黄）、几乎重复（朱砂）；选中一条时另画出语义最近的几条（石绿）。"),
    legend(floorplanCategories(rooms).map((item) => ({ label: item.label, color: item.color }))));

  return {
    element,
    cleanup: () => {
      document.removeEventListener("keydown", onKeyDown);
      hideTooltip();
      scene.dispose();
    }
  };
}
