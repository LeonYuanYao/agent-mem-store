// #/injection/:id — one retrieval receipt: the prompt, where the time went, the memories that
// were injected and the candidates that were left out, with the reasons in plain words.

import { h } from "../lib/dom.js";
import { legend } from "../lib/charts.js";
import { BAND_LABELS, CALLER_LABELS, READ_OPERATION_COMMANDS, ago, dateTime, label, ms, num } from "../lib/format.js";
import { button, empty, keyValues, load, memoryRow, panel, withTooltip } from "../lib/ui.js";
import { BAND_COLORS, EMPTY_REASON_LABELS, OMISSION_LABELS, jevLabel, readSummary, reasonLabel } from "./injections.js";

/** Timing keys in pipeline order; values are milliseconds. */
const STAGES = [
  { key: "epochLoadMs", label: "读取会话上下文", color: "var(--ink-3)" },
  { key: "scopeLoadMs", label: "确定检索范围", color: "var(--ochre)" },
  { key: "embeddingMs", label: "向量化提问", color: "var(--malachite)" },
  { key: "assistantContext.embeddingMs", label: "向量化上一条回复", color: "color-mix(in srgb, var(--malachite) 55%, var(--surface))" },
  { key: "vectorScanMs", label: "向量检索", color: "var(--cat-durable_reference)" },
  { key: "rankingAndRelationshipMs", label: "打分与关联", color: "var(--cat-preference_constraint)" },
  { key: "jev.elapsedMs", label: "Jev 相关性判断", color: "var(--azurite)" },
  { key: "receiptWriteMs", label: "写入回执", color: "var(--gamboge)" }
];
const OMITTED_PREVIEW = 20;

function pick(object, path) {
  return path.split(".").reduce((value, key) => (value && typeof value === "object" ? value[key] : undefined), object);
}

export default async function render({ root, params, app }) {
  app.setTitle("一次注入", "");
  app.setTools(h("a", { class: "btn btn--ghost", href: app.href("/injections") }, "返回注入记录"));
  await load(root, () => app.api.get(`/api/injections/${encodeURIComponent(params.id)}`), (receipt) => {
    app.setTitle(receipt.callerKind === "user_prompt" ? "一次提问" : label(CALLER_LABELS, receipt.callerKind), dateTime(receipt.createdAt));
    return view(receipt, app);
  });
}

function view(receipt, app) {
  if (receipt.callerKind === "read") return readView(receipt);
  const selected = receipt.items.filter((item) => item.outcome === "selected");
  const omitted = receipt.items.filter((item) => item.outcome !== "selected");
  return [
    summaryPanel(receipt, app),
    timingPanel(receipt),
    panel({
      title: "注入的记忆",
      hint: selected.length ? `${num(selected.length)} 条，约 ${num(receipt.tokens)} tokens，按注入顺序` : null,
      flush: selected.length > 0,
      body: selected.length
        ? h("div", { class: "memlist" }, selected.map((item) => itemRow(item)))
        : empty("这次没有注入记忆", receipt.emptyReason ? `原因：${EMPTY_REASON_LABELS[receipt.emptyReason] ?? receipt.emptyReason}。` : null)
    }),
    omitted.length ? omittedPanel(omitted, receipt) : null
  ];
}

/**
 * A read of one Memory by its ID (`recall show`, `provenance`, `related`, or the MCP tools). The
 * receipt records that the Memory was used; nothing was searched or ranked, so there is no query,
 * timing breakdown, relevance band or score to show.
 */
function readView(receipt) {
  const item = receipt.items.find((candidate) => candidate.outcome === "selected") ?? receipt.items[0];
  const command = READ_OPERATION_COMMANDS[receipt.query];
  return [
    panel({
      title: "读取",
      body: h("div", { class: "stack act-receipt-head" },
        h("p", null, readSummary(receipt.query, item?.memory?.label ?? item?.memoryId)),
        h("p", { class: "muted small" },
          "agent 或命令行按编号读取一条记忆时，也会写一张回执，记下这条记忆被用过一次。读取不经过检索排序，所以没有查询文本、相关度和分数。"),
        keyValues([
          ["时间", h("span", { title: receipt.createdAt }, dateTime(receipt.createdAt))],
          ["类型", label(CALLER_LABELS, receipt.callerKind)],
          command ? ["对应命令", h("code", null, command)] : null,
          ["读取内容", `约 ${num(receipt.tokens)} tokens`],
          ["来源", h("span", { class: "mono small" }, receipt.callerIdentity)],
          ["回执", h("span", { class: "mono small" }, receipt.receiptId)]
        ]))
    }),
    panel({
      title: "读取的记忆",
      flush: Boolean(item?.memory),
      body: item ? itemRow(item, { read: true }) : empty("回执里没有记忆", null)
    })
  ];
}

function summaryPanel(receipt, app) {
  const isPrompt = receipt.callerKind === "user_prompt";
  const jevReason = receipt.timing?.jev?.reason;
  const outcome = receipt.selected
    ? `注入 ${num(receipt.selected)} 条记忆，约 ${num(receipt.tokens)} tokens`
    : `没有注入：${EMPTY_REASON_LABELS[receipt.emptyReason ?? "none"] ?? receipt.emptyReason}`;
  const budget = [
    receipt.budgetTier ? `预算档 ${receipt.budgetTier}` : null,
    receipt.automaticEpochTotal !== null ? `本会话累计注入 ${num(receipt.automaticEpochTotal)} tokens` : null,
    receipt.softTargetRestricted ? "已过软目标" : null,
    receipt.hardLimitBlocked ? "已到硬上限" : null
  ].filter(Boolean).join("，");
  const queryBlock = receipt.callerKind === "session_start"
    ? h("p", { class: "muted" }, "会话开场时按项目注入，没有提问文本。")
    : receipt.query
      ? h("blockquote", { class: "act-prompt" }, receipt.query)
      : h("p", { class: "muted" }, "这次检索没有记录查询文本。");
  return panel({
    title: isPrompt ? "提问" : "查询",
    body: h("div", { class: "stack act-receipt-head" },
      queryBlock,
      keyValues([
        ["时间", h("span", { title: receipt.createdAt }, ago(receipt.createdAt).includes("/")
          ? dateTime(receipt.createdAt)
          : `${dateTime(receipt.createdAt)}（${ago(receipt.createdAt)}）`)],
        ["类型", label(CALLER_LABELS, receipt.callerKind)],
        ["项目", receipt.projectId
          ? h("a", { href: app.href(`/project/${encodeURIComponent(receipt.projectId)}`) }, receipt.projectName ?? receipt.projectId)
          : "未关联项目"],
        ["结果", outcome],
        isPrompt ? ["Jev", jevLabel(receipt.jevState, jevReason)] : null,
        ["耗时", ms(receipt.latencyMs)],
        budget ? ["预算", budget] : null,
        ["来源", h("span", { class: "mono small" }, receipt.callerIdentity)],
        ["回执", h("span", { class: "mono small" }, receipt.receiptId)]
      ]))
  });
}

function timingPanel(receipt) {
  const timing = receipt.timing ?? {};
  const parts = STAGES
    .map((stage) => ({ ...stage, value: Number(pick(timing, stage.key)) }))
    .filter((stage) => Number.isFinite(stage.value) && stage.value > 0);
  const total = Number(timing.totalMs ?? receipt.latencyMs) || 0;
  if (!parts.length) {
    return panel({
      title: "耗时",
      hint: ms(receipt.latencyMs),
      body: h("p", { class: "muted" }, "这次检索没有记录分阶段耗时，只有总耗时。")
    });
  }
  const sum = parts.reduce((acc, part) => acc + part.value, 0);
  if (total > sum + 0.5) parts.push({ key: "other", label: "其他", color: "var(--act-none)", value: total - sum });
  const scale = Math.max(total, sum);
  return panel({
    title: "耗时分解",
    hint: `共 ${ms(total)}`,
    body: h("div", { class: "stack" },
      h("div", { class: "act-timing", role: "img", "aria-label": parts.map((part) => `${part.label} ${ms(part.value)}`).join("，") },
        parts.map((part) => withTooltip(h("span", {
          class: "act-timing__part",
          style: { width: `${(part.value / scale) * 100}%`, background: part.color }
        }), () => `${part.label}：${ms(part.value)}`))),
      legend(parts.map((part) => ({ label: `${part.label} ${ms(part.value)}`, color: part.color }))),
      sum > total + 0.5 ? h("p", { class: "muted small" }, "部分阶段并行进行，所以各段之和超过总耗时。") : null)
  });
}

function itemMeta(item) {
  return [
    h("span", { class: "act-band" },
      h("span", { class: "legend__swatch", style: { background: BAND_COLORS[item.band] ?? "var(--ink-3)" } }),
      label(BAND_LABELS, item.band)),
    h("span", { title: "排序位置" }, `第 ${num(item.rank + 1)} 位`),
    h("span", { title: "本地检索打分" }, `分数 ${num(item.score)}`),
    item.outcome === "selected" ? h("span", { title: "注入时的表示形式和 token 数" }, `${item.representation} · ${num(item.tokens)} tokens`) : null,
    // Omitted items are grouped under their omission reason, so the row does not repeat it.
    item.reasons.length ? h("span", { class: "act-reasons" }, item.reasons.map((reason) => h("span", { class: "act-reason", title: reason }, reasonLabel(reason)))) : null
  ];
}

function readMeta(item) {
  return [h("span", { title: "读取时的表示形式和 token 数" }, `${item.representation} · ${num(item.tokens)} tokens`)];
}

function itemRow(item, { read = false } = {}) {
  const meta = read ? readMeta(item) : itemMeta(item);
  if (!item.memory) {
    return h("div", { class: "memrow act-missing" },
      h("span", { class: "memrow__bar", style: { background: "var(--line-strong)" } }),
      h("div", { class: "memrow__main" },
        h("div", { class: "memrow__title" },
          h("span", { class: "ref" }, item.memoryId),
          h("span", { class: "memrow__title-text muted" }, "这条记忆已不在记忆目录里（可能已被清除）")),
        h("div", { class: "memrow__meta" }, meta)),
      h("div", { class: "memrow__side" }));
  }
  return memoryRow(item.memory, { extraMeta: meta, side: [] });
}

function omittedPanel(omitted, receipt) {
  const groups = new Map();
  for (const item of omitted) {
    const key = item.omissionReason ?? "unknown";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  const ordered = [...groups.entries()].sort((left, right) => right[1].length - left[1].length);
  const summary = ordered.map(([reason, items]) => `${OMISSION_LABELS[reason] ?? reason} ${num(items.length)}`).join(" · ");
  const body = h("div", { class: "stack act-omitted" }, ordered.map(([reason, items]) => {
    const list = h("div", { class: "memlist" });
    const renderRows = (count) => {
      list.replaceChildren(...items.slice(0, count).map((item) => itemRow(item)));
    };
    renderRows(OMITTED_PREVIEW);
    const more = items.length > OMITTED_PREVIEW
      ? button(`再显示 ${num(items.length - OMITTED_PREVIEW)} 条`, (event) => {
        renderRows(items.length);
        event.currentTarget.remove();
      }, { small: true })
      : null;
    return h("section", { class: "act-omitted__group" },
      h("h3", { class: "act-omitted__title" }, OMISSION_LABELS[reason] ?? reason, h("span", { class: "muted small" }, ` ${num(items.length)} 条`)),
      list,
      more ? h("div", { class: "act-omitted__more" }, more) : null);
  }));
  const details = h("details", { class: "act-details" },
    h("summary", { class: "act-details__summary" },
      h("span", { class: "panel__title" }, `没注入的候选 ${num(omitted.length)} 条`),
      h("span", { class: "muted small" }, summary)),
    receipt.omissionDetailsTruncated ? h("p", { class: "muted small act-note" }, "候选太多，回执只保存了一部分。") : null,
    body);
  return h("section", { class: "panel act-details-panel" }, details);
}
