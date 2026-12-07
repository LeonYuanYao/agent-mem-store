// #/dreams — the nightly dreaming pipeline: runs per night, what they read and wrote, and failures.

import { h } from "../lib/dom.js";
import { bars, legend } from "../lib/charts.js";
import { DREAM_STAGE_LABELS, ago, dateTime, label, num, shortDate } from "../lib/format.js";
import { chip, empty, figures, load, pager, panel, segmented, select } from "../lib/ui.js";

// ---------- Labels shared with #/dream/:id ----------

/** `last_error_code` in plain words. */
export const DREAM_ERROR_LABELS = {
  model_timeout: "模型调用超时",
  model_network: "连不上模型服务（网络问题）",
  model_rate_limited: "模型额度用完或调用太频繁",
  model_authentication: "模型账号未登录或登录已过期",
  model_process_failed: "模型进程异常退出",
  model_missing_output: "模型没有返回结果",
  model_schema_invalid: "模型返回的格式不对",
  local_failure: "本地处理出错",
  superseded_by_full_session: "已被对整个会话的整理取代"
};

export function dreamErrorLabel(code) {
  if (!code) return null;
  return DREAM_ERROR_LABELS[code] ?? code;
}

export const STATUS_COLORS = {
  completed: "var(--malachite)",
  failed: "var(--cinnabar)",
  running: "var(--gamboge)"
};

/** Stage chip: done, failed, or which step a running run is in. */
export function stageChip(stage) {
  if (stage === "completed") return chip(DREAM_STAGE_LABELS.completed, "ok");
  if (stage === "failed") return chip(DREAM_STAGE_LABELS.failed, "bad");
  return chip(`进行中：${label(DREAM_STAGE_LABELS, stage)}`, "warn");
}

/** 48 秒, 29 分 31 秒, 2 小时 5 分. */
export function duration(milliseconds) {
  if (milliseconds === null || milliseconds === undefined) return "—";
  const seconds = Math.round(milliseconds / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

/** 12/7 夜, from a YYYY-MM-DD night. */
export function nightLabel(day) {
  return day ? `${shortDate(day)} 夜` : "—";
}

const WINDOWS = [7, 30, 90];
const PAGE_SIZE = 40;
/** Counts are whole runs or memories: label only the integer grid lines. */
const integerTicks = (value) => (Number.isInteger(value) ? num(value) : "");
const WRITTEN_COLOR = "var(--azurite)";
const UPDATED_COLOR = "color-mix(in srgb, var(--azurite) 45%, var(--surface))";

export default async function render({ root, query, app }) {
  const requested = Number(query.get("days"));
  const days = WINDOWS.includes(requested) ? requested : 30;
  const filters = {
    project: query.get("project") ?? "",
    stage: ["completed", "failed", "running"].includes(query.get("stage")) ? query.get("stage") : "all",
    day: /^\d{4}-\d{2}-\d{2}$/.test(query.get("day") ?? "") ? query.get("day") : "",
    page: Math.max(1, Number.parseInt(query.get("page") ?? "1", 10) || 1)
  };
  const urlQuery = (change = {}) => {
    const next = { ...filters, days, page: 1, ...change };
    return {
      days: next.days === 30 ? undefined : next.days,
      project: next.project || undefined,
      stage: next.stage === "all" ? undefined : next.stage,
      day: next.day || undefined,
      page: next.page > 1 ? next.page : undefined
    };
  };
  const go = (change) => app.navigate(app.href("/dreams", urlQuery(change)), { replace: true });

  app.setTitle("Dreaming", `最近 ${days} 夜`);
  app.setTools(segmented(WINDOWS.map((value) => ({ value, label: `${value} 天` })), days, (value) => go({ days: value, day: "" }), "统计范围"));

  await load(root, () => app.api.get("/api/dreams", {
    days, project: filters.project, stage: filters.stage === "all" ? undefined : filters.stage, day: filters.day
  }), (result) => view(result, filters, go, app));
}

function view(result, filters, go, app) {
  const { summary, nights } = result;
  const projectOptions = [{ value: "", label: "全部项目" }, ...result.projects.map((project) => ({ value: project.projectId, label: `${project.projectName}（${num(project.runs)}）` }))];
  if (filters.project && !result.projects.some((project) => project.projectId === filters.project)) {
    projectOptions.push({ value: filters.project, label: filters.project });
  }
  const filterRow = h("div", { class: "filters" },
    select(projectOptions, filters.project, (value) => go({ project: value, day: "" }), { "aria-label": "项目" }),
    h("span", { class: "muted small" }, `${nightLabel(result.window.from)} 到 ${nightLabel(result.window.to)}，每个项目每晚最多一次定时运行；手动请求的运行另算。`));

  const head = panel({
    body: summary.runs === 0
      ? empty("这段时间没有 Dreaming 运行", "Dreaming 在配置的夜间时段由 Worker 自动运行，也可以用 memstore dream run --project-id <ID> 手动跑一次。换个更长的时间范围看看。")
      : figures([
        { value: num(summary.runs), label: `次运行（完成 ${num(summary.completed)}，失败 ${num(summary.failed)}，进行中 ${num(summary.running)}）` },
        { value: num(summary.sessions), label: "个会话被读取" },
        { value: num(summary.items), label: "条知识被提炼" },
        { value: num(summary.created), label: "条记忆新写入" },
        { value: num(summary.updated), label: "条记忆被修订" },
        { value: compactTokens(summary.tokens), label: "模型 tokens" },
        summary.lastCompletedAt ? { value: ago(summary.lastCompletedAt), label: "最近一次完成", title: dateTime(summary.lastCompletedAt) } : null
      ].filter(Boolean))
  });

  const onNight = (index) => {
    const day = nights[index]?.day;
    go({ day: day === filters.day ? "" : day });
  };
  const timeline = panel({
    title: "每晚的运行",
    hint: "点柱子只看那一夜",
    body: h("div", { class: "stack" },
      legend([
        { label: "完成", color: STATUS_COLORS.completed, value: summary.completed },
        { label: "失败", color: STATUS_COLORS.failed, value: summary.failed },
        { label: "进行中", color: STATUS_COLORS.running, value: summary.running }
      ]),
      bars({
        labels: nights.map((night) => night.day),
        height: 190,
        formatY: integerTicks,
        series: [
          { label: "完成", color: STATUS_COLORS.completed, values: nights.map((night) => night.completed) },
          { label: "失败", color: STATUS_COLORS.failed, values: nights.map((night) => night.failed) },
          { label: "进行中", color: STATUS_COLORS.running, values: nights.map((night) => night.running) }
        ],
        tooltip: (index) => nightTooltip(nights[index]),
        onClick: onNight
      }))
  });
  const written = panel({
    title: "每晚写入的记忆",
    hint: "只有写入模式的运行会写记忆",
    body: h("div", { class: "stack" },
      legend([
        { label: "新写入", color: WRITTEN_COLOR, value: summary.created },
        { label: "修订", color: UPDATED_COLOR, value: summary.updated }
      ]),
      bars({
        labels: nights.map((night) => night.day),
        height: 190,
        formatY: integerTicks,
        series: [
          { label: "新写入", color: WRITTEN_COLOR, values: nights.map((night) => night.created) },
          { label: "修订", color: UPDATED_COLOR, values: nights.map((night) => night.updated) }
        ],
        tooltip: (index) => nightTooltip(nights[index]),
        onClick: onNight
      }))
  });

  const runsPanel = panel({
    title: "运行记录",
    hint: filters.day ? null : `${num(result.runs.length)} 次`,
    tools: h("div", { class: "filters" },
      filters.day ? h("button", {
        type: "button", class: "chip chip--info act-daychip", title: "清除日期筛选", onClick: () => go({ day: "" })
      }, `只看 ${nightLabel(filters.day)}`, h("span", { "aria-hidden": "true" }, "×")) : null,
      segmented([
        { value: "all", label: "全部" },
        { value: "completed", label: "完成" },
        { value: "failed", label: "失败" },
        { value: "running", label: "进行中" }
      ], filters.stage, (value) => go({ stage: value }), "阶段")),
    flush: result.runs.length > 0,
    body: result.runs.length ? pagedRuns(result.runs, filters, go, app) : empty(
      "没有符合条件的运行",
      filters.day || filters.stage !== "all" ? "清除日期或阶段筛选看看。" : "换个更长的时间范围看看。")
  });

  return [
    filterRow,
    head,
    summary.runs ? h("div", { class: "grid grid--2 act-grid" }, timeline, written) : null,
    runsPanel
  ];
}

function compactTokens(value) {
  if (!value) return "0";
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`;
  if (value >= 1_000) return `${Number((value / 1_000).toFixed(1))}k`;
  return num(value);
}

function nightTooltip(night) {
  if (!night) return null;
  return [
    h("div", { class: "tooltip__title" }, nightLabel(night.day)),
    h("div", null, night.runs ? `${num(night.runs)} 次运行：完成 ${num(night.completed)}，失败 ${num(night.failed)}，进行中 ${num(night.running)}` : "没有运行"),
    night.runs ? h("div", null, `读取 ${num(night.sessions)} 个会话，提炼 ${num(night.items)} 条`) : null,
    night.created || night.updated ? h("div", null, `新写入 ${num(night.created)} 条，修订 ${num(night.updated)} 条`) : null
  ];
}

function pagedRuns(runs, filters, go, app) {
  const pageCount = Math.max(1, Math.ceil(runs.length / PAGE_SIZE));
  const page = Math.min(filters.page, pageCount);
  return [
    runsTable(runs.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), app),
    h("div", { class: "act-pager" }, pager({ page, pageCount, total: runs.length, onPage: (next) => go({ page: next }) }))
  ];
}

function runsTable(runs, app) {
  return h("div", { class: "table-wrap" }, h("table", { class: "table act-table" },
    h("thead", null, h("tr", null,
      h("th", null, "夜晚"), h("th", null, "项目"), h("th", null, "阶段"), h("th", { class: "num" }, "耗时"),
      h("th", { class: "num" }, "会话"), h("th", { class: "num" }, "提炼"), h("th", { class: "num" }, "新写入 / 修订"), h("th", null, "问题"))),
    h("tbody", null, runs.map((run) => {
      const target = app.href(`/dream/${encodeURIComponent(run.runId)}`);
      return h("tr", { "data-href": target, onClick: (event) => {
        if (event.target.closest("a")) return;
        app.navigate(target);
      } },
      h("td", { class: "nowrap" },
        h("a", { href: target }, nightLabel(run.night)),
        h("span", { class: "muted small act-sub", title: dateTime(run.createdAt) }, `${dateTime(run.createdAt).slice(-5)} 开始`)),
      h("td", null,
        h("span", null, run.projectName),
        run.requested ? h("span", { class: "act-tag", title: "由 memstore remember extract 请求的运行" }, "手动请求") : null,
        run.mode === "shadow" ? h("span", { class: "act-tag", title: "影子模式只写报告，不写记忆" }, "影子") : null),
      h("td", { class: "nowrap" }, stageChip(run.stage)),
      h("td", { class: "num" }, duration(run.durationMs)),
      h("td", { class: "num" }, num(run.sessions)),
      h("td", { class: "num" }, num(run.items)),
      h("td", { class: "num" }, run.created || run.updated
        ? `${num(run.created)} / ${num(run.updated)}`
        : h("span", { class: "muted" }, "—")),
      h("td", { class: "act-problem" }, run.error
        ? h("span", { class: "act-problem__text", title: run.error },
          dreamErrorLabel(run.error), run.attempts ? h("span", { class: "muted small" }, `（失败 ${num(run.attempts)} 次）`) : null)
        : h("span", { class: "muted" }, "—")));
    }))));
}
