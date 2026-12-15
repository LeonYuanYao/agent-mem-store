// 立体宫殿: the palace in 3D with relationships derived from the data (#/map?view=3d).
// Loaded by map.js only when the view is opened, so Three.js downloads only then.

import { h, mount } from "../lib/dom.js";
import { legend } from "../lib/charts.js";
import { floorplanCategories } from "../lib/floorplan.js";
import { AUTHORITY_LABELS, CATEGORY_LABELS, label, num } from "../lib/format.js";
import { button, confirmAction, empty, hideTooltip, panel, showTooltip } from "../lib/ui.js";
import { openPairRescope } from "../lib/rescope.js";
import { createPalaceScene } from "../lib/palace3d/scene.js";

const LAYERS = [
  { kind: "together", label: "常一起被用", color: "var(--azurite)" },
  { kind: "echo", label: "跨厅回响", color: "var(--gamboge)" },
  { kind: "duplicate", label: "高度相似", color: "var(--cinnabar)" }
];
const ITEM_PREVIEW = 8;

/**
 * What the view looked like before an action reloaded it (archive, not the same), so the reload
 * keeps the camera and the open insight. Taken by the next palace3dView and then cleared.
 */
let carried = null;

const SEMANTIC_REASONS = {
  no_active_index: "还没有检索索引",
  index_files_unreadable: "读不到检索索引的向量文件",
  no_indexed_memories: "检索索引里还没有在用的记忆",
  too_many_memories: "记忆太多，两两比较太慢，已跳过"
};

const MERGE_AUTO_LABELS = {
  off: "待你处理",
  checking: "等自动核对",
  revising: "自动改稿中",
  queued: "核对通过，将自动合并",
  safety: "含安全记忆，需你确认",
  declined: "曾拒绝/撤销过，需你确认",
  failed: "自动核对未通过，需你确认",
  interrupted: "上次合并中断，需继续完成"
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
    duplicates: relations.duplicates.filter(touches).map((pair) => ({
      label: other(pair), note: `相似度 ${pair.score.toFixed(3)}`, noteTitle: `原始余弦 ${pair.similarity.toFixed(3)}`
    })),
    echoes: relations.echoes.filter(touches).map((pair) => ({
      label: other(pair), note: `相似度 ${pair.score.toFixed(3)}`, noteTitle: `原始余弦 ${pair.similarity.toFixed(3)}`
    })),
    together: relations.together.filter(touches).map((pair) => ({ label: other(pair), note: `一起注入 ${num(pair.count)} 次` })),
    neighbors: (relations.neighbors[target] ?? []).map((entry) => ({
      label: entry.label, note: `相似度 ${entry.score.toFixed(3)}`, noteTitle: `原始余弦 ${entry.similarity.toFixed(3)}`
    })),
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

function pairItems(pairs, kind, note, noteTitle) {
  return pairs.map((pair) => ({
    kind: "pair",
    pair,
    note: note(pair),
    noteTitle: noteTitle ? noteTitle(pair) : undefined,
    labels: [pair.a, pair.b],
    edges: [{ a: pair.a, b: pair.b, kind }]
  }));
}

/** When an echo spans the Global hall and a Project, returns `{ global, project }`; otherwise null. */
function globalSides(pair, index) {
  const roomA = index.get(pair.a)?.room;
  const roomB = index.get(pair.b)?.room;
  if (roomA?.kind === "global" && roomB && roomB.kind !== "global") return { global: pair.a, project: pair.b };
  if (roomB?.kind === "global" && roomA && roomA.kind !== "global") return { global: pair.b, project: pair.a };
  return null;
}

function buildInsights(relations, index) {
  const rules = relations.rules;
  const semanticNote = relations.semanticUnavailable ? `${SEMANTIC_REASONS[relations.semanticUnavailable] ?? "语义关联暂时算不出来"}，这一项暂时没有。` : null;
  const passedOver = new Map(relations.dormant.passedOver.map((entry) => [entry.label, entry]));
  const mergeMembership = relations.mergeMembership ?? {};
  const inPendingMerge = (pair) => Boolean(mergeMembership[pair.a] || mergeMembership[pair.b]);
  /** Memories grouped by hall, largest group first, as insight items. */
  const byHall = (labels, extra) => {
    const halls = new Map();
    for (const item of labels) {
      const room = index.get(item)?.room;
      if (!room) continue;
      const entry = halls.get(room.id) ?? { room, labels: [] };
      entry.labels.push(item);
      halls.set(room.id, entry);
    }
    return [...halls.values()]
      .sort((left, right) => right.labels.length - left.labels.length)
      .map((entry) => {
        const note = extra(entry.labels);
        return { kind: "hall", room: entry.room, note: `${num(entry.labels.length)} 条${note ? ` · ${note}` : ""}`, labels: entry.labels, edges: [] };
      });
  };
  return [
    {
      key: "duplicate", title: "高度相似", unit: "对", color: "var(--cinnabar)", unavailable: semanticNote,
      text: `同一个厅里去掉全体记忆共有成分后仍高度相近（相似度 ≥ ${rules.duplicateScore}）且互为最近邻的两条（0 左右无关，越近 1 越像；两条都是手写需 ≥ ${rules.humanPairScore}）。多数是同一个话题拆成的几条，少数是同一件事写了两遍。点开一对可以归档其中一条，或者标记「不是一回事」。`,
      items: pairItems(relations.duplicates, "duplicate",
        (pair) => `相似度 ${pair.score.toFixed(3)}${inPendingMerge(pair) ? " · 待合并" : ""}`,
        (pair) => `原始余弦 ${pair.similarity.toFixed(3)}`)
    },
    {
      key: "echo", title: "跨厅回响", unit: "对", color: "var(--gamboge)", unavailable: semanticNote,
      text: `不同厅里去掉全体记忆共有成分后仍相近（相似度 ≥ ${rules.echoScore}）且互为最近邻的两条（0 左右无关，越近 1 越像；两条都是手写需 ≥ ${rules.humanPairScore}）。可能是同一件事写了两遍，也可能是放错了厅或互补。点开一对可以对照原文归档，或移动到更合适的厅。`,
      items: pairItems(relations.echoes, "echo",
        (pair) => `相似度 ${pair.score.toFixed(3)}${globalSides(pair, index) ? " · 一条在正殿" : ""}${inPendingMerge(pair) ? " · 待合并" : ""}`,
        (pair) => `原始余弦 ${pair.similarity.toFixed(3)}`)
    },
    {
      key: "together", title: "常一起被用", unit: "对", color: "var(--azurite)",
      text: `同一次提问里一起被注入过 ${rules.togetherMinimum} 次以上。总是一起出现的几条，可以合成一条，或者写进同一份文档。`,
      items: pairItems(relations.together, "together", (pair) => `一起注入 ${num(pair.count)} 次${pair.crossHall ? " · 跨厅" : ""}`)
    },
    {
      key: "theme", title: "主题群", unit: "个", color: "var(--ochre)", unavailable: semanticNote,
      text: `语义上互为近邻的记忆连成的群（至少 ${rules.themeMinimumSize} 条），以最有代表性的一条命名；两条手写规则之间只是句式像，不算连线。横跨几个厅的群，说明同一类知识散在不同项目里，适合整理成一份文档或 skill；同一个厅里全是 Dreaming 写的群，每周会起草一次合并建议，放在「待处理」里。`,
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
      key: "unseen", title: "从没被检索到", unit: "条", color: "var(--ink-3)", count: relations.dormant.unseen.length,
      text: `写入 ${rules.dormantDays} 天以上、从没出现在任何一次提问的候选里的记忆，在宫殿里是平铺的地砖。可能是措辞让提问找不到它，也可能是用不上的知识。`,
      items: byHall(relations.dormant.unseen, () => "")
    },
    {
      key: "passed", title: "检索到但没被选上", unit: "条", color: "var(--ink-3)", count: relations.dormant.passedOver.length,
      text: `写入 ${rules.dormantDays} 天以上、进过提问的候选却从没被注入的记忆：每次都被 Jev 判为不相关，或者在本地排序里落在后面。多半价值不高，但也可能是 Jev 漏判，归档前先看看内容。`,
      items: byHall(relations.dormant.passedOver.map((entry) => entry.label),
        (labels) => `Jev 拒绝 ${num(labels.reduce((sum, item) => sum + (passedOver.get(item)?.jevRejected ?? 0), 0))} 次`)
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
  const restored = carried;
  carried = null;
  const state = {
    layers: new Set(restored?.layers ?? LAYERS.map((layer) => layer.kind)),
    // The item list may have changed, so a reload reopens the insight without picking an item.
    insight: insights.some((insight) => insight.key === restored?.insight) ? restored.insight : null,
    item: null,
    selected: null
  };
  /** Insights whose whole item list is shown. */
  const expanded = new Set(restored?.expanded ?? []);
  const passedOver = new Map(relations.dormant.passedOver.map((entry) => [entry.label, entry]));
  const unseen = new Set(relations.dormant.unseen);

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
    }, { view: restored?.view });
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
  scene.setLayers(state.layers);

  /** Reloads the view after a change, keeping the camera and the open insight. */
  function reload() {
    carried = { view: scene.view, insight: state.insight, expanded: [...expanded], layers: [...state.layers] };
    app.rerender();
  }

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
      related.duplicates.length ? `高度相似 ${related.duplicates.length}` : null,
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
        h("span", { class: "p3d-row__note", title: entry.noteTitle }, entry.note))));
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
      dormantLine(memory.label),
      relatedList("高度相似", related.duplicates, "var(--cinnabar)"),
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

  function dormantLine(target) {
    const entry = passedOver.get(target);
    if (entry) {
      return h("p", { class: "muted small" },
        `写入 ${relations.rules.dormantDays} 天以上：进过 ${num(entry.jevRejected + entry.otherOmitted)} 次提问的候选，Jev 判不相关 ${num(entry.jevRejected)} 次、本地排序没选 ${num(entry.otherOmitted)} 次，从没被注入。`);
    }
    if (unseen.has(target)) return h("p", { class: "muted small" }, `写入 ${relations.rules.dormantDays} 天以上，从没进过任何一次提问的候选。`);
    return null;
  }

  // ---------- Actions on a pair ----------

  const mergeMembership = relations.mergeMembership ?? {};

  function mergeWarningNode(target, verb) {
    const merge = mergeMembership[target];
    if (!merge) return null;
    const status = MERGE_AUTO_LABELS[merge.auto] ?? merge.auto;
    return h("p", { class: "care-item__warn" },
      `注意：${target} 当前属于待处理合并建议「${merge.title}」（${status}），${verb}后该草稿会失效。`,
      " ",
      h("a", { href: app.href("/inbox") }, "去待处理查看"));
  }

  function memoryPreview(target, verb) {
    const memory = index.get(target)?.memory;
    return h("div", { class: "preview-box p3d-preview" },
      h("div", { class: "p3d-preview__head" }, h("strong", null, `${verb} ${target}`), h("span", { class: "muted small" }, roomName(index.get(target)?.room))),
      h("div", null, titleOf(memory)),
      memory?.sensitivity !== "private" && memory?.text ? h("div", { class: "muted small" }, clip(memory.text, 220)) : null);
  }

  function archiveOne(insight, pair, target) {
    const keep = target === pair.a ? pair.b : pair.a;
    const path = `/api/memories/${encodeURIComponent(target)}/lifecycle`;
    const reason = insight.key === "echo" ? `跨厅回响：与 ${keep} 重复，保留 ${keep}` : `与 ${keep} 高度相似，保留 ${keep}`;
    confirmAction({
      title: `归档 ${target}`,
      preview: () => app.api.post(path, { action: "archive", apply: false }),
      describe: (preview) => h("div", { class: "stack" },
        memoryPreview(target, "归档"),
        memoryPreview(keep, "保留"),
        mergeWarningNode(target, "归档"),
        h("p", { class: "small" }, `归档后 ${target} 不再被注入或检索，${preview?.purgeAfter ? `正文保留到 ${preview.purgeAfter.slice(0, 10)}，` : ""}在那之前可以在它的详情页恢复。`)),
      confirmLabel: "归档",
      danger: true,
      apply: () => app.api.post(path, { action: "archive", reason, apply: true }),
      onDone: () => {
        app.toast(`${target} 已归档`, "ok");
        void app.refreshInbox();
        reload();
      }
    });
  }

  function moveEcho(pair) {
    const entries = [pair.a, pair.b].map((target) => {
      const hit = index.get(target);
      if (!hit) return null;
      return {
        label: target,
        title: titleOf(hit.memory),
        hallName: roomName(hit.room),
        isGlobal: hit.room?.kind === "global",
        projectId: hit.room?.kind === "global" ? null : hit.room?.id ?? null
      };
    }).filter(Boolean);
    openPairRescope(entries, app, {
      extraNotice: (target) => h("div", { class: "stack" },
        mergeWarningNode(target, "移动"),
        h("p", { class: "muted small" }, "如果两条讲的是同一件事，移过去会变成同厅重复，应该归档其中一条。"),
        h("p", { class: "muted small" }, "新记忆要等检索索引重建后才会出现在关联里。")),
      onDone: () => reload()
    });
  }

  function dismissPair(insight, pair) {
    const body = { a: pair.a, b: pair.b, kind: insight.key };
    const hiddenNow = insight.key === "echo" ? (relations.hidden?.echoes ?? 0) : (relations.hidden?.duplicates ?? 0);
    confirmAction({
      title: "标记为不是一回事",
      preview: () => app.api.post("/api/map/relations/dismiss", { ...body, apply: false }),
      describe: () => h("div", { class: "stack" },
        h("p", null, `以后不再把 ${pair.a} 和 ${pair.b} 列为「${insight.title}」。两条记忆都不变。`),
        hiddenNow ? null : h("p", { class: "muted small" }, "标错了可以在这张卡片底部「重新显示」。")),
      confirmLabel: "不是一回事",
      apply: () => app.api.post("/api/map/relations/dismiss", { ...body, apply: true }),
      onDone: () => reload()
    });
  }

  function restorePairs() {
    confirmAction({
      title: "重新显示隐藏的关联",
      preview: () => app.api.post("/api/map/relations/restore", { apply: false }),
      describe: (preview) => h("p", null, `清除全部 ${num(preview?.hidden ?? 0)} 条「不是一回事」标记（高度相似与跨厅回响两张卡片共用，包含已归档或不再达标的对），重新显示仍满足条件的关联。`),
      confirmLabel: "重新显示",
      apply: () => app.api.post("/api/map/relations/restore", { apply: true }),
      onDone: () => reload()
    });
  }

  function mergeNotesForPair(pair) {
    const grouped = new Map();
    for (const target of [pair.a, pair.b]) {
      const merge = mergeMembership[target];
      if (!merge) continue;
      const entry = grouped.get(merge.id) ?? { merge, labels: [] };
      entry.labels.push(target);
      grouped.set(merge.id, entry);
    }
    return [...grouped.values()].map(({ merge, labels }) => {
      const status = MERGE_AUTO_LABELS[merge.auto] ?? merge.auto;
      return h("p", { class: "muted small" },
        `${labels.join("、")} 属于待处理合并建议「${merge.title}」（${status}） · `,
        h("a", { href: app.href("/inbox") }, "去待处理"));
    });
  }

  /** Under the open pair: archive either side, move (echoes only), or say they are not the same knowledge. */
  function pairActions(insight, item) {
    const pair = item.pair;
    const sides = insight.key === "echo" ? globalSides(pair, index) : null;
    const order = sides ? [sides.project, sides.global] : [pair.a, pair.b];
    return h("div", { class: "p3d-actions" },
      sides ? h("p", { class: "muted small" },
        `正殿里有相近的 ${sides.global}；如果讲的是同一件事，项目里的 ${sides.project} 是多余的副本；如果是项目里的细节处处都用得上，可以把它移到正殿。`) : null,
      ...mergeNotesForPair(pair),
      h("div", { class: "p3d-actions__row" },
        order.map((target) => button(`归档 ${target}`, () => archiveOne(insight, pair, target),
          { small: true, variant: "ghost", iconName: "archive" })),
        insight.key === "echo"
          ? button("移动…", () => moveEcho(pair), { small: true, variant: "ghost", iconName: "move", title: "把其中一条改到更合适的厅或正殿" })
          : null,
        button("不是一回事", () => dismissPair(insight, pair), { small: true, variant: "ghost", title: "以后不再把这两条列在这里" })));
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
    }, h("span", { class: "p3d-row__body" }, body), h("span", { class: "p3d-row__note", title: item.noteTitle }, item.note));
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
            shown.map((item, position) => [
              itemRow(insight, item, position),
              item.kind === "pair" && (insight.key === "duplicate" || insight.key === "echo") &&
                state.insight === insight.key && state.item === position ? pairActions(insight, item) : null
            ]),
            insight.items.length > shown.length
              ? button(`再显示 ${num(insight.items.length - shown.length)} 项`, () => { expanded.add(insight.key); drawInsights(); }, { small: true, variant: "ghost" })
              : null) : null,
          open && (insight.key === "duplicate" || insight.key === "echo") &&
            (insight.key === "echo" ? relations.hidden?.echoes : relations.hidden?.duplicates) > 0
            ? h("p", { class: "muted small p3d-card__foot" },
              `另有 ${num(insight.key === "echo" ? relations.hidden.echoes : relations.hidden.duplicates)} 对标记过「不是一回事」，已隐藏。`,
              button("重新显示", () => restorePairs(), { small: true, variant: "ghost" }))
            : null);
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
  else if (state.insight) applyFocus({ sync: false });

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
      "正殿在中央，每个项目是围着它的一座厅，门朝正殿。一块方块是一条记忆，颜色是类别，高度随被注入的次数增长（对数），从没被注入过的平铺在地上；朱红小印是用户手写。弧线是从现有数据里算出的关联：同一次提问里一起被注入（石青）、跨厅回响（藤黄）、同厅高度相似（朱砂）；选中一条时另画出语义最近的几条（石绿）。"),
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
