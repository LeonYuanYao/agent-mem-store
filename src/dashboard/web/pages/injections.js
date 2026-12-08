// #/injections — how memories reach agent prompts: daily injection rate, why prompts got nothing,
// latency, the most injected memories, per-project rates and a filterable list of receipts.

import { debounce, h, mount } from "../lib/dom.js";
import { bars, legend, proportion } from "../lib/charts.js";
import { BAND_LABELS, CALLER_LABELS, READ_OPERATION_LABELS, ago, categoryColor, clip, dateTime, label, ms, num, pct, shortDate } from "../lib/format.js";
import { authorityMark, chip, empty, figures, load, pager, panel, segmented, select } from "../lib/ui.js";

// ---------- Labels shared with #/injection/:id ----------

/** Why a receipt selected nothing. */
export const EMPTY_REASON_LABELS = {
  jev_no_relevant_memory: "Jev 判断没有相关记忆",
  no_relevant_memory: "没有足够相关的记忆",
  unfiltered_low_confidence: "Jev 没给出判断，本地结果把握不够",
  already_present: "相关记忆本会话已经注入过",
  continuation_only: "只是“继续”之类的接话",
  agent_notification: "Agent 发来的通知，不是提问",
  empty_prompt: "提问为空",
  hard_limit_blocked: "本会话注入量已到上限",
  soft_target_restricted: "本会话注入量已过软目标，没有够格的记忆",
  session_start_disabled: "会话开场注入已关闭",
  index_unavailable: "检索索引不可用",
  no_match: "没有匹配的记忆",
  none: "未记录原因"
};

/** Why a candidate was left out of the injected pack. */
export const OMISSION_LABELS = {
  weak_relevance: "相关性太弱",
  jev_below_threshold: "Jev 判断不够相关",
  item_limit: "超出条数上限",
  already_present: "本会话已注入过",
  post_soft_ineligible: "已过软目标，只放行高相关的高权威记忆",
  unfiltered_low_confidence: "没经 Jev 判断，把握不够",
  representation_unavailable: "没有可注入的精简文本",
  budget_or_item_limit: "超出 token 预算或条数上限"
};

export const JEV_STATE_LABELS = {
  filtered: "Jev 已筛选",
  fallback: "Jev 未完成，用本地结果",
  disabled: "Jev 已关闭",
  empty: "没有候选，未调用 Jev",
  timeout: "Jev 超时",
  none: "未调用 Jev"
};

export const JEV_REASON_LABELS = {
  timeout: "超时",
  deadline_budget: "剩余时间不够",
  cancelled: "被取消",
  network_error: "网络错误",
  http_error: "HTTP 错误",
  rate_limited: "被限流",
  unauthorized: "鉴权失败",
  invalid_response: "返回内容无效",
  cooldown: "失败后冷却中",
  configuration_unavailable: "读不到配置",
  missing_credentials: "缺少凭据",
  sensitive_input: "提问含敏感内容",
  input_limit: "输入太长"
};

/** Retrieval signals recorded per item. `jev_score:x` is handled by reasonLabel(). */
export const SIGNAL_LABELS = {
  memory_identity: "直接点名这条记忆",
  exact_metadata: "元数据精确命中",
  semantic_top1_lift: "语义最接近",
  semantic_strong_lift_corroborated: "语义明显靠前且有佐证",
  semantic_lift_corroborated: "语义靠前且有佐证",
  semantic_match: "语义相近",
  recent_prompt_context: "和最近几次提问相关",
  lexical_strong: "关键词大部分命中",
  lexical_moderate: "关键词部分命中",
  lexical_match: "关键词命中",
  session_signal: "符合会话信号",
  applicability: "符合适用条件",
  current_project: "当前项目",
  jev_pool_candidate: "进入 Jev 候选池",
  jev_weak_candidate: "Jev 弱相关候选",
  session_start_candidate: "会话开场候选"
};

export function reasonLabel(reason) {
  const score = /^jev_score:(.+)$/.exec(reason);
  if (score) return `Jev 评分 ${score[1]}`;
  return SIGNAL_LABELS[reason] ?? reason;
}

export function jevLabel(state, reason) {
  if (!state) return JEV_STATE_LABELS.none;
  const base = JEV_STATE_LABELS[state] ?? state;
  return reason ? `${base}（${JEV_REASON_LABELS[reason] ?? reason}）` : base;
}

/** Ordinal colors for relevance bands; startup is a different kind of selection. */
export const BAND_COLORS = {
  high: "var(--azurite)",
  probable: "color-mix(in srgb, var(--azurite) 58%, var(--surface))",
  weak: "color-mix(in srgb, var(--azurite) 30%, var(--surface))",
  startup: "var(--ochre)"
};

const INJECTED_COLOR = "var(--azurite)";
const NOT_INJECTED_COLOR = "var(--act-none)";
const WINDOWS = [7, 30, 90];
const PAGE_SIZE = 30;
/** Counts are whole prompts: label only the integer grid lines. */
const integerTicks = (value) => (Number.isInteger(value) ? num(value) : "");

// ---------- Page ----------

export default async function render({ root, query, app }) {
  const requested = Number(query.get("days"));
  const days = WINDOWS.includes(requested) ? requested : 30;
  const filters = {
    kind: ["user_prompt", "session_start", "explicit", "read"].includes(query.get("kind")) ? query.get("kind") : "all",
    injected: ["yes", "no"].includes(query.get("injected")) ? query.get("injected") : "all",
    project: query.get("project") ?? "",
    q: query.get("q") ?? "",
    day: /^\d{4}-\d{2}-\d{2}$/.test(query.get("day") ?? "") ? query.get("day") : "",
    page: Math.max(1, Number.parseInt(query.get("page") ?? "1", 10) || 1)
  };

  app.setTitle("注入记录", `最近 ${days} 天`);
  app.setTools(segmented(
    WINDOWS.map((value) => ({ value, label: `${value} 天` })),
    days,
    (value) => app.navigate(app.href("/injections", { ...urlFilters(), days: value === 30 ? undefined : value, page: undefined, day: undefined }), { replace: true }),
    "统计范围"
  ));

  function urlFilters() {
    return {
      days: days === 30 ? undefined : days,
      kind: filters.kind === "all" ? undefined : filters.kind,
      injected: filters.injected === "all" ? undefined : filters.injected,
      project: filters.project || undefined,
      q: filters.q || undefined,
      day: filters.day || undefined,
      page: filters.page > 1 ? filters.page : undefined
    };
  }

  // Table filters update the URL without a hashchange so the charts and the search box stay put.
  function syncUrl() {
    history.replaceState(null, "", app.href("/injections", urlFilters()));
  }

  const statsHost = h("div", { class: "stack act-stack" });
  const tableHost = h("div");
  const filterRow = h("div", { class: "filters" });
  const projectHost = h("span", { class: "act-filter-slot" });
  const receiptsPanel = panel({
    title: "注入记录",
    hint: "每次提问、会话开场、显式检索和按编号读取记忆各一条，点开看选中和落选的记忆",
    body: h("div", { class: "stack" }, filterRow, tableHost),
    className: "act-receipts"
  });
  root.append(statsHost, receiptsPanel);

  let stats;
  const projectOptions = () => {
    const seen = new Map();
    for (const project of stats?.projects ?? []) {
      if (project.projectId) seen.set(project.projectId, project.projectName);
    }
    for (const project of app.meta.projects ?? []) {
      if (!seen.has(project.id)) seen.set(project.id, project.name);
    }
    if (filters.project && !seen.has(filters.project)) seen.set(filters.project, filters.project);
    return [{ value: "", label: "全部项目" }, ...[...seen].map(([value, name]) => ({ value, label: name }))];
  };

  const searchInput = h("input", {
    class: "input act-search", type: "search", placeholder: "搜索提问内容或回执 ID", value: filters.q,
    "aria-label": "搜索提问内容",
    onInput: debounce(() => {
      filters.q = searchInput.value.trim();
      filters.page = 1;
      syncUrl();
      void loadReceipts();
    }, 300)
  });

  function renderFilters() {
    mount(filterRow,
      segmented([
        { value: "all", label: "全部" },
        { value: "user_prompt", label: "提问" },
        { value: "session_start", label: "会话开场" },
        { value: "explicit", label: "显式检索" },
        { value: "read", label: "读取记忆" }
      ], filters.kind, (value) => setFilter({ kind: value }), "检索类型"),
      segmented([
        { value: "all", label: "全部" },
        { value: "yes", label: "有注入" },
        { value: "no", label: "无注入" }
      ], filters.injected, (value) => setFilter({ injected: value }), "是否注入"),
      projectHost,
      searchInput,
      filters.day ? h("button", {
        type: "button", class: "chip chip--info act-daychip", title: "清除日期筛选",
        onClick: () => setFilter({ day: "" })
      }, `只看 ${shortDate(filters.day)}`, h("span", { "aria-hidden": "true" }, "×")) : null);
  }

  function renderProjects() {
    mount(projectHost, select(projectOptions(), filters.project, (value) => setFilter({ project: value }), { "aria-label": "项目" }));
  }

  function setFilter(change) {
    Object.assign(filters, change, { page: change.page ?? 1 });
    syncUrl();
    renderFilters();
    renderProjects();
    void loadReceipts();
  }

  function loadReceipts() {
    return load(tableHost, () => app.api.get("/api/injections", {
      kind: filters.kind, injected: filters.injected, project: filters.project, q: filters.q,
      day: filters.day, days: filters.day ? undefined : days, page: filters.page, pageSize: PAGE_SIZE
    }), (result) => receiptsTable(result, app, (page) => {
      setFilter({ page });
      receiptsPanel.scrollIntoView({ block: "start", behavior: "smooth" });
    }, filters));
  }

  renderFilters();
  renderProjects();
  void loadReceipts();
  stats = await load(statsHost, () => app.api.get("/api/injections/stats", { days }), (result) => statsView(result, app, (day) => {
    setFilter({ day });
    receiptsPanel.scrollIntoView({ block: "start", behavior: "smooth" });
  }));
  if (stats) renderProjects();
}

// ---------- Statistics ----------

function statsView(stats, app, onDay) {
  const { totals, latency } = stats;
  const head = panel({
    body: h("div", { class: "stack" },
      figures([
        { value: num(totals.prompts), label: "次提问" },
        { value: pct(totals.withInjection, totals.prompts), label: `注入了记忆（${num(totals.withInjection)} 次）` },
        { value: ms(latency.p50), label: "耗时中位数" },
        { value: ms(latency.p90), label: "P90 耗时" },
        { value: num(totals.selectedItems), label: "条次记忆被自动注入" },
        {
          value: num(stats.neverInjected),
          label: `条在用记忆这段时间从没注入（共 ${num(stats.activeMemories)} 条）`,
          href: app.href("/memories", { sort: "injections", order: "asc" })
        }
      ]),
      h("p", { class: "muted small" },
        `统计范围 ${shortDate(stats.days[0]?.day)} – ${shortDate(stats.days.at(-1)?.day)}。`,
        "“注入”指提问时或会话开场时自动放进 Agent 上下文的记忆；显式检索是 Agent 主动搜的，不算注入。"))
  });

  const daily = panel({
    title: "每天的提问",
    hint: "点柱子只看那天的记录",
    body: h("div", { class: "stack" },
      legend([
        { label: "有注入", color: INJECTED_COLOR, value: totals.withInjection },
        { label: "无注入", color: NOT_INJECTED_COLOR, value: totals.prompts - totals.withInjection }
      ]),
      totals.prompts === 0 && totals.sessionStarts === 0
        ? empty("这段时间没有提问", "Agent 每收到一次提问都会在这里留一条记录。换个更长的时间范围看看。")
        : bars({
          labels: stats.days.map((day) => day.day),
          height: 210,
          formatY: integerTicks,
          series: [
            { label: "有注入", color: INJECTED_COLOR, values: stats.days.map((day) => day.withInjection) },
            { label: "无注入", color: NOT_INJECTED_COLOR, values: stats.days.map((day) => day.prompts - day.withInjection) }
          ],
          tooltip: (index) => dayTooltip(stats.days[index]),
          onClick: (index) => onDay(stats.days[index].day)
        }),
      h("p", { class: "muted small" }, sessionNote(totals)))
  });

  const why = panel({
    title: "提问没注入的原因",
    hint: `${num(totals.prompts - totals.withInjection)} 次`,
    body: stats.emptyReasons.length
      ? reasonList(stats.emptyReasons.slice(0, 7).map((entry) => ({
        label: EMPTY_REASON_LABELS[entry.reason] ?? entry.reason,
        title: entry.reason,
        value: entry.count
      })), "color-mix(in srgb, var(--ink-3) 70%, var(--surface))")
      : empty("每次提问都注入了记忆", null)
  });

  const latencyPanel = panel({
    title: "提问时的检索耗时",
    hint: latency.count ? `${num(latency.count)} 次，最慢 ${ms(latency.max)}` : null,
    body: latency.count === 0
      ? empty("还没有提问记录", null)
      : h("div", { class: "stack" },
        h("div", { class: "act-inline-figures" },
          inlineFigure("中位数", ms(latency.p50)),
          inlineFigure("P90", ms(latency.p90)),
          inlineFigure("P99", ms(latency.p99))),
        latencyChart(latency))
  });

  const jevPanel = panel({
    title: "Jev 相关性判断",
    hint: "提问时由 Jev 模型复核候选",
    body: stats.jevStates.length
      ? reasonList(stats.jevStates.map((entry) => ({
        label: JEV_STATE_LABELS[entry.state] ?? entry.state,
        title: entry.state,
        value: entry.count,
        note: entry.reasons.length
          ? `原因：${entry.reasons.map((reason) => `${JEV_REASON_LABELS[reason.reason] ?? reason.reason} ${num(reason.count)}`).join("，")}`
          : null
      })), "var(--azurite)")
      : empty("这段时间没有提问", null)
  });

  const bandTotal = stats.bands.reduce((sum, entry) => sum + entry.count, 0);
  const bandPanel = panel({
    title: "注入记忆的相关性档位",
    hint: `${num(bandTotal)} 条次`,
    body: bandTotal === 0
      ? empty("这段时间没有自动注入", null)
      : h("div", { class: "stack" },
        proportion(stats.bands.map((entry) => ({ label: label(BAND_LABELS, entry.band), value: entry.count, color: BAND_COLORS[entry.band] ?? "var(--ink-3)" }))),
        h("div", { class: "act-bandlist" }, stats.bands.map((entry) => h("div", { class: "act-bandlist__row" },
          h("span", { class: "legend__swatch", style: { background: BAND_COLORS[entry.band] ?? "var(--ink-3)" } }),
          h("span", null, label(BAND_LABELS, entry.band)),
          h("span", { class: "act-bandlist__value" }, `${num(entry.count)}（${pct(entry.count, bandTotal)}）`)))),
        h("p", { class: "muted small" }, "高相关正常竞争；较相关以更短的形式参加；弱相关只有 Jev 给出高分时才会注入。"))
  });

  const top = panel({
    title: "注入最多的记忆",
    hint: "提问和会话开场合计",
    body: stats.topMemories.length ? topMemoryList(stats.topMemories, app) : empty("这段时间没有自动注入", null),
    flush: stats.topMemories.length > 0
  });

  const projects = panel({
    title: "各项目的注入率",
    hint: "只算提问",
    flush: stats.projects.length > 0,
    body: stats.projects.length ? projectTable(stats.projects, app) : empty("这段时间没有提问", null)
  });

  return [
    head,
    h("div", { class: "grid grid--side act-grid" }, daily, why),
    h("div", { class: "grid grid--3 act-grid" }, latencyPanel, jevPanel, bandPanel),
    h("div", { class: "grid grid--2 act-grid" }, top, projects)
  ];
}

/** Labelled bars for long Chinese labels: label and count on one line, the bar beneath. */
function reasonList(items, color) {
  const max = Math.max(1, ...items.map((item) => item.value));
  return h("div", { class: "act-reasonlist" }, items.map((item) => h("div", { class: "act-reasonlist__row", title: item.title },
    h("div", { class: "act-reasonlist__head" },
      h("span", { class: "act-reasonlist__label" }, item.label),
      h("span", { class: "act-reasonlist__value" }, num(item.value))),
    h("span", { class: "hbar__track act-reasonlist__track" }, h("span", {
      class: "hbar__fill", style: { width: `${Math.max(item.value > 0 ? 1.5 : 0, (item.value / max) * 100)}%`, background: color }
    })),
    item.note ? h("span", { class: "muted small" }, item.note) : null)));
}

/** A read's list row: the Memory's reference and its body; a read of its provenance or relations says so. */
function readLine(item) {
  const memory = item.readMemory;
  const part = item.query === "show" ? null : READ_OPERATION_LABELS[item.query];
  return [
    h("span", { class: "ref" }, memory?.label ?? "M:?"),
    " ",
    memory?.text ?? h("span", { class: "muted" }, memory?.private ? "私密记忆" : "这条记忆已不在记忆目录里"),
    part ? h("span", { class: "muted small" }, ` · 读取${part}`) : null
  ];
}

/** How a read receipt is summarised on its own page: which Memory, and what was read. Its query holds the operation. */
export function readSummary(operation, memoryLabel) {
  const part = READ_OPERATION_LABELS[operation];
  const target = memoryLabel ?? "一条记忆";
  return part ? `按编号读取 ${target} 的${part}` : `按编号读取 ${target}`;
}

function sessionNote(totals) {
  const parts = [];
  if (totals.sessionStarts) {
    parts.push(`会话开场 ${num(totals.sessionStarts)} 次，其中 ${num(totals.sessionStartsWithInjection)} 次注入了记忆`);
  }
  if (totals.explicit) parts.push(`显式检索 ${num(totals.explicit)} 次`);
  if (totals.reads) parts.push(`按编号读取记忆 ${num(totals.reads)} 次`);
  return parts.length ? `另有${parts.join("，")}，不计入柱子。` : "柱子只算提问。";
}

function dayTooltip(day) {
  return [
    h("div", { class: "tooltip__title" }, shortDate(day.day)),
    h("div", null, `提问 ${num(day.prompts)} 次，有注入 ${num(day.withInjection)}（${pct(day.withInjection, day.prompts)}）`),
    day.sessionStarts ? h("div", null, `会话开场 ${num(day.sessionStarts)} 次`) : null,
    day.explicit ? h("div", null, `显式检索 ${num(day.explicit)} 次`) : null,
    day.reads ? h("div", null, `读取记忆 ${num(day.reads)} 次`) : null
  ];
}

function inlineFigure(text, value) {
  return h("span", { class: "act-inline-figure" }, h("span", { class: "act-inline-figure__value" }, value), h("span", { class: "muted small" }, text));
}

function latencyChart(latency) {
  const buckets = latency.buckets;
  const format = (value) => (value >= 1000 ? `${Number((value / 1000).toFixed(2))}s` : `${value}ms`);
  const labels = buckets.map((bucket) => (bucket.to === null ? `≥${format(bucket.from)}` : format(bucket.from)));
  return bars({
    labels,
    height: 170,
    formatX: (value) => value,
    formatY: integerTicks,
    series: [{ label: "提问", color: "var(--azurite)", values: buckets.map((bucket) => bucket.count) }],
    tooltip: (index) => {
      const bucket = buckets[index];
      const range = bucket.to === null ? `${ms(bucket.from)} 以上` : `${ms(bucket.from)} – ${ms(bucket.to)}`;
      return [h("div", { class: "tooltip__title" }, range), h("div", null, `${num(bucket.count)} 次（${pct(bucket.count, latency.count, 1)}）`)];
    }
  });
}

function topMemoryList(entries, app) {
  const max = Math.max(1, ...entries.map((entry) => entry.count));
  return h("ol", { class: "act-toplist" }, entries.map((entry, index) => {
    const memory = entry.memory;
    const bar = h("span", { class: "act-toplist__bar" }, h("span", {
      class: "act-toplist__fill",
      style: { width: `${(entry.count / max) * 100}%`, background: memory ? categoryColor(memory.category) : "var(--ink-3)" }
    }));
    const count = h("span", { class: "act-toplist__count" }, `${num(entry.count)} 次`);
    if (!memory) {
      return h("li", { class: "act-toplist__row" },
        h("span", { class: "act-toplist__rank" }, String(index + 1)),
        h("span", { class: "act-toplist__title muted", title: entry.memoryId }, `已不在记忆目录：${clip(entry.memoryId, 28)}`),
        bar, count);
    }
    return h("li", null, h("a", { class: "act-toplist__row", href: app.href(`/memory/${encodeURIComponent(memory.label)}`) },
      h("span", { class: "act-toplist__rank" }, String(index + 1)),
      h("span", { class: "act-toplist__title" },
        authorityMark(memory.authority),
        h("span", { class: "ref" }, memory.label),
        h("span", { class: "act-toplist__text", title: memory.text }, memory.title || clip(memory.text, 60) || "（无摘要）")),
      bar, count));
  }));
}

function projectTable(projects, app) {
  return h("div", { class: "table-wrap" }, h("table", { class: "table" },
    h("thead", null, h("tr", null,
      h("th", null, "项目"), h("th", { class: "num" }, "提问"), h("th", { class: "num" }, "有注入"), h("th", null, "注入率"))),
    h("tbody", null, projects.slice(0, 12).map((project) => h("tr", null,
      h("td", null, project.projectId
        ? h("a", { href: app.href(`/project/${encodeURIComponent(project.projectId)}`) }, project.projectName)
        : h("span", { class: "muted" }, project.projectName)),
      h("td", { class: "num" }, num(project.prompts)),
      h("td", { class: "num" }, num(project.withInjection)),
      h("td", { class: "act-rate" },
        h("span", { class: "act-rate__track" }, h("span", { class: "act-rate__fill", style: { width: pct(project.withInjection, project.prompts, 1) } })),
        h("span", { class: "act-rate__value" }, pct(project.withInjection, project.prompts))))))),
  projects.length > 12 ? h("p", { class: "muted small act-note" }, `另有 ${projects.length - 12} 个项目的提问较少，未列出。`) : null);
}

// ---------- Receipts ----------

function receiptsTable(result, app, onPage, filters) {
  if (!result.items.length) {
    const filtered = filters.kind !== "all" || filters.injected !== "all" || filters.project || filters.q || filters.day;
    return empty(
      filtered ? "没有符合条件的记录" : "这段时间没有注入记录",
      filtered ? "放宽筛选条件，或者换个更长的时间范围。" : "MemStore 的提问钩子运行后，每次提问都会在这里留下一条记录。");
  }
  const rows = result.items.map((item) => {
    const target = app.href(`/injection/${encodeURIComponent(item.receiptId)}`);
    return h("tr", { "data-href": target, onClick: (event) => {
      if (event.target.closest("a")) return;
      app.navigate(target);
    } },
    h("td", { class: "nowrap", title: ago(item.createdAt) }, dateTime(item.createdAt)),
    h("td", { class: "nowrap" }, chip(label(CALLER_LABELS, item.callerKind), item.callerKind === "user_prompt" ? undefined : "info")),
    h("td", { class: "act-query" },
      item.callerKind === "session_start"
        ? h("a", { class: "act-query__text muted", href: target }, "会话开场，按项目注入")
        : item.callerKind === "read"
          ? h("a", { class: "act-query__text", href: target }, readLine(item))
          : h("a", { class: "act-query__text", href: target }, item.query || "（空）"),
      item.selected === 0 && item.emptyReason
        ? h("span", { class: "act-query__why" }, `没注入：${EMPTY_REASON_LABELS[item.emptyReason] ?? item.emptyReason}`)
        : null),
    h("td", { class: "nowrap muted" }, item.projectName ?? "—"),
    h("td", { class: "nowrap" }, item.selected
      ? h("span", { class: "act-count act-count--yes" }, `${num(item.selected)} 条`)
      : h("span", { class: "act-count" }, "无"),
    item.omitted ? h("span", { class: "muted small" }, ` / 候选 ${num(item.omitted)}`) : null),
    h("td", { class: "nowrap muted small" }, item.callerKind === "user_prompt" ? (JEV_STATE_LABELS[item.jevState ?? "none"] ?? item.jevState) : "—"),
    h("td", { class: "num" }, ms(item.latencyMs)));
  });
  return h("div", { class: "stack" },
    h("div", { class: "table-wrap" }, h("table", { class: "table act-table" },
      h("thead", null, h("tr", null,
        h("th", null, "时间"), h("th", null, "类型"), h("th", null, "提问"), h("th", null, "项目"),
        h("th", null, "注入"), h("th", null, "Jev"), h("th", { class: "num" }, "耗时"))),
      h("tbody", null, rows))),
    pager({ page: result.page, pageCount: result.pageCount, total: result.total, onPage }));
}
