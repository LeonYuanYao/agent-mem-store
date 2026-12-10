// #/dream/:id — one dreaming run: what it read, how its knowledge was tiered, the memories it
// wrote, its Markdown report, and the rollback command (shown, never executed here).

import { h } from "../lib/dom.js";
import { legend, proportion } from "../lib/charts.js";
import { ago, dateTime, num } from "../lib/format.js";
import { markdown } from "../lib/markdown.js";
import { button, chip, copyText, figures, icon, keyValues, load, memoryList, panel } from "../lib/ui.js";
import { dreamErrorLabel, duration, nightLabel, stageChip } from "./dreams.js";

const TIERS = {
  inject: { label: "注入层（会自动注入）", color: "var(--azurite)" },
  branch: { label: "分支层（只在对应分支注入）", color: "color-mix(in srgb, var(--azurite) 50%, var(--surface))" },
  suggest: { label: "待用户决定的规则", color: "var(--ochre)" },
  review: { label: "需要复核", color: "var(--gamboge)" },
  pool: { label: "可搜索池（不自动注入）", color: "var(--malachite)" },
  drop: { label: "丢弃", color: "var(--act-none)" },
  untiered: { label: "还没分层", color: "var(--line-strong)" }
};

const APPLY_STATES = {
  written: "新写入",
  revised: "修订了已有记忆",
  observed: "再次观察到",
  duplicate_human: "和用户手写的记忆重复",
  conflict_human: "和用户手写的记忆冲突",
  review_due: "标记为待复核",
  skipped: "跳过",
  failed: "写入失败",
  pending: "等待写入",
  accepted: "用户已接受",
  dismissed: "用户已忽略",
  suggested: "作为建议给用户"
};

const STAT_LABELS = {
  sessions: "会话", chunks: "分块", repositories: "仓库", candidates: "候选", items: "条目",
  extract_calls: "提炼调用", extract_tokens: "提炼 tokens", merge_calls: "合并调用", merge_tokens: "合并 tokens",
  appraise_calls: "价值评估调用", appraise_tokens: "价值评估 tokens", appraised: "评估的条目", appraised_low_value: "评估为价值低",
  verify_calls: "校验调用", verify_tokens: "校验 tokens", defense_calls: "复核调用", defense_tokens: "复核 tokens",
  refinement_check_calls: "改写检查调用", refinement_check_tokens: "改写检查 tokens", refinements_checked: "检查的改写", refinements_withdrawn: "撤回的改写",
  tier_inject: "注入层", tier_branch: "分支层", tier_pool: "可搜索池", tier_review: "需要复核", tier_drop: "丢弃", tier_suggest: "待用户决定",
  apply_calls: "写入调用", apply_tokens: "写入 tokens", apply_written: "新写入", apply_revised: "修订", apply_observed: "再次观察到",
  apply_duplicate_human: "与用户手写重复", apply_failed: "写入失败", apply_suggested: "作为建议",
  documented_for_some_agents: "只对部分 Agent 有文档", instruction_calls: "指令建议调用", instruction_tokens: "指令建议 tokens",
  instruction_suggestions: "指令建议", merge_suggestion_calls: "合并建议调用", merge_suggestion_tokens: "合并建议 tokens",
  merge_check_calls: "合并核对调用", merge_check_tokens: "合并核对 tokens", merge_auto_merged: "自动合并",
  errors: "失败次数", created: "新写入", updated: "修订"
};

const LONG_REPORT = 2_400;

export default async function render({ root, params, app }) {
  app.setTitle("Dreaming 运行", "");
  app.setTools(h("a", { class: "btn btn--ghost", href: app.href("/dreams") }, "返回 Dreaming"));
  await load(root, () => app.api.get(`/api/dreams/${encodeURIComponent(params.id)}`), (run) => {
    app.setTitle("Dreaming 运行", `${run.projectName} · ${nightLabel(run.night)}`);
    return view(run, app);
  });
}

function view(run, app) {
  return [
    headPanel(run, app),
    run.items.total ? itemsPanel(run) : null,
    h("div", { class: "grid grid--2 act-grid" },
      memoriesPanel("新写入的记忆", run.memories.created, run.mode === "shadow"
        ? "影子模式只写报告，不写记忆。"
        : "这次运行没有新写入记忆。"),
      memoriesPanel("修订或再次确认的记忆", run.memories.updated, "这次运行没有改动已有记忆。")),
    run.memories.missing.length
      ? h("p", { class: "muted small" }, `另有 ${num(run.memories.missing.length)} 条它写过的记忆已不在记忆目录里（已被清除）。`)
      : null,
    reportPanel(run),
    run.sessions.total ? sessionsPanel(run) : null,
    run.request ? requestPanel(run.request) : null,
    rollbackPanel(run)
  ];
}

function errorText(run) {
  if (!run.error) return null;
  const words = dreamErrorLabel(run.error);
  if (run.stage === "failed") return `${words}，运行已停止。`;
  if (run.stage === "completed") return `${words}（之后已恢复完成）。`;
  return `${words}。已失败 ${num(run.attempts)} 次，Worker 会在 5、10、20、40 分钟后、之后每小时重试，不会放弃。`;
}

function headPanel(run, app) {
  const stats = run.stats ?? {};
  const tokens = run.tokens;
  const keyFigures = [
    { value: num(stats.sessions ?? run.sessions.total), label: "个会话" },
    stats.chunks !== undefined ? { value: num(stats.chunks), label: "个分块" } : null,
    { value: num(run.candidates || stats.candidates || 0), label: "条候选" },
    { value: num(run.items.total || stats.items || 0), label: "条提炼结果" },
    stats.tier_inject !== undefined ? { value: num(stats.tier_inject), label: "条进入注入层" } : null,
    { value: num(run.created), label: "条新写入" },
    { value: num(run.updated), label: "条修订" },
    tokens ? { value: num(tokens), label: "模型 tokens" } : null
  ].filter(Boolean);
  const otherStats = Object.entries(stats).sort(([left], [right]) => left.localeCompare(right));
  const problem = errorText(run);
  return panel({
    body: h("div", { class: "stack act-dream-head" },
      h("div", { class: "row" },
        stageChip(run.stage),
        run.mode === "shadow" ? chip("影子模式：只写报告", "archived") : chip("写入模式", "info"),
        run.requested ? chip("手动请求", "info") : null),
      problem ? h("div", { class: ["act-problem-box", run.stage === "failed" && "act-problem-box--bad"] }, problem,
        h("span", { class: "mono small muted" }, ` ${run.error}`)) : null,
      keyValues([
        ["项目", h("a", { href: app.href(`/project/${encodeURIComponent(run.projectId)}`) }, run.projectName)],
        ["夜晚", run.requested ? `${nightLabel(run.night)}（手动请求，不占夜间名额）` : nightLabel(run.night)],
        ["开始", h("span", { title: run.createdAt }, withAgo(run.createdAt))],
        ["完成", run.completedAt ? dateTime(run.completedAt) : run.stage === "failed" ? "没有完成" : "还在进行"],
        ["耗时", duration(run.durationMs)],
        run.attempts ? ["失败次数", `${num(run.attempts)}（自上次推进以来）`] : null,
        ["运行 ID", h("span", { class: "mono small" }, run.runId)]
      ]),
      figures(keyFigures),
      otherStats.length ? h("details", { class: "act-details act-details--inline" },
        h("summary", { class: "act-details__summary small" }, "全部计数"),
        h("dl", { class: "kv act-stats" }, otherStats.flatMap(([key, value]) => [
          h("dt", { title: key }, STAT_LABELS[key] ?? key),
          h("dd", null, num(value))
        ]))) : null)
  });
}

function itemsPanel(run) {
  const tiers = run.items.byTier.map((entry) => ({ ...entry, ...(TIERS[entry.tier] ?? { label: entry.tier, color: "var(--ink-3)" }) }));
  return panel({
    title: "提炼结果怎么分层",
    hint: `${num(run.items.total)} 条`,
    body: h("div", { class: "stack" },
      proportion(tiers.map((tier) => ({ label: tier.label, value: tier.count, color: tier.color }))),
      legend(tiers.map((tier) => ({ label: tier.label, value: tier.count, color: tier.color }))),
      run.items.byApplyState.length
        ? h("p", { class: "small" }, h("span", { class: "muted" }, "写入结果："),
          run.items.byApplyState.map((entry) => `${APPLY_STATES[entry.state] ?? entry.state} ${num(entry.count)}`).join("，"))
        : null)
  });
}

function memoriesPanel(title, memories, emptyText) {
  return panel({
    title,
    hint: memories.length ? `${num(memories.length)} 条` : null,
    flush: memories.length > 0,
    body: memories.length ? memoryList(memories) : h("p", { class: "muted" }, emptyText)
  });
}

const REPORT_REASONS = {
  no_report: (run) => (run.stage === "completed" || run.stage === "failed"
    ? "这次运行没有生成报告。"
    : "运行到“写报告”阶段才会生成报告。"),
  outside_vault: () => "报告路径不在当前 Vault 里，出于安全考虑不读取。",
  missing: (run) => `报告文件已不在原处，可能被移动或删除。可以在终端运行 memstore dream report ${run.runId} 重新生成。`,
  not_markdown: () => "报告路径不是 Markdown 文件，不读取。",
  unreadable: () => "报告文件读不出来，检查文件权限。"
};

function reportPanel(run) {
  const pathLine = run.reportPath ? h("p", { class: "mono small muted act-path" }, run.reportPath) : null;
  if (run.report === null) {
    const reason = REPORT_REASONS[run.reportReason]?.(run) ?? "读不到报告。";
    return panel({ title: "整理报告", body: h("div", { class: "stack" }, h("p", { class: "muted" }, reason), pathLine) });
  }
  const prose = markdown(run.report, "prose act-report__prose");
  const long = run.report.length > LONG_REPORT;
  const frame = h("div", { class: ["act-report", long && "act-report--collapsed"] }, prose);
  const toggle = long ? button("展开全文", (event) => {
    const collapsed = frame.classList.toggle("act-report--collapsed");
    event.currentTarget.lastChild.textContent = collapsed ? "展开全文" : "收起";
  }, { small: true }) : null;
  return panel({
    title: "整理报告",
    hint: run.reportTruncated ? "报告太长，只显示前 1 MB" : null,
    tools: run.reportPath ? h("a", { class: "btn btn--ghost btn--small", href: `obsidian://open?path=${encodeURIComponent(run.reportPath)}` },
      icon("external", "btn__icon"), "在 Obsidian 中打开") : null,
    body: h("div", { class: "stack" }, frame, toggle ? h("div", { class: "act-report__toggle" }, toggle) : null, pathLine)
  });
}

function sessionsPanel(run) {
  const { list, total } = run.sessions;
  const rows = list.map((session) => h("tr", null,
    h("td", { class: "mono small", title: session.sessionId }, shortId(session.sessionId)),
    h("td", { class: "nowrap" }, `${dateTime(session.firstEventAt)} – ${sameDay(session.firstEventAt, session.lastEventAt) ? dateTime(session.lastEventAt).slice(-5) : dateTime(session.lastEventAt)}`),
    h("td", { class: "num" }, num(session.chunks)),
    h("td", null, session.branches.length
      ? h("span", { class: "act-branches" }, session.branches.map((branch) => h("span", {
        class: ["act-branch", !branch.merged && "act-branch--open"],
        title: branch.merged ? "已合入基线" : "未合入基线：这里的知识只在该分支有效，除非基线也证实"
      }, `${branch.repo === "." ? "" : `${branch.repo}:`}${branch.branch}`)))
      : h("span", { class: "muted" }, "—"))));
  const table = h("div", { class: "table-wrap" }, h("table", { class: "table" },
    h("thead", null, h("tr", null, h("th", null, "会话"), h("th", null, "时间"), h("th", { class: "num" }, "分块"), h("th", null, "检出的分支"))),
    h("tbody", null, rows)));
  const note = total > list.length ? h("p", { class: "muted small act-note" }, `只列出前 ${num(list.length)} 个。`) : null;
  if (total <= 6) return panel({ title: "读取的会话", hint: `${num(total)} 个`, flush: true, body: [table, note] });
  return h("section", { class: "panel act-details-panel" }, h("details", { class: "act-details" },
    h("summary", { class: "act-details__summary" },
      h("span", { class: "panel__title" }, `读取的会话 ${num(total)} 个`),
      h("span", { class: "muted small" }, "点开查看")),
    table, note));
}

function requestPanel(request) {
  const events = Array.isArray(request.eventIds) ? request.eventIds.length : null;
  return panel({
    title: "请求内容",
    hint: "由 memstore remember extract 发起",
    body: keyValues([
      ["选择方式", request.selector ? h("span", { class: "mono small" }, String(request.selector)) : "—"],
      ["范围", request.scope === "global" ? "全局" : request.scope === "project" ? "项目" : String(request.scope ?? "—")],
      ["写入", request.apply === true ? "写入正式记忆" : request.apply === false ? "只预览" : "—"],
      events !== null ? ["事件数", num(events)] : null
    ])
  });
}

function rollbackPanel(run) {
  const command = run.rollbackCommand;
  const explanation = run.rollbackTargets
    ? `回滚会把这次运行新写入、现在仍在用的 ${num(run.rollbackTargets)} 条记忆归档（归档可以恢复），不改动它修订过的记忆。`
    : "这次运行没有新写入、仍在用的记忆，回滚不会改变任何东西。";
  return panel({
    title: "撤销这次运行",
    body: h("div", { class: "stack" },
      h("p", null, explanation, " Dashboard 不会替你执行；要撤销，请在终端里运行下面的命令（去掉 ",
        h("code", { class: "nowrap" }, "--apply"), " 可以先预览）。"),
      h("div", { class: "act-command" },
        h("code", { class: "act-command__text" }, command),
        button("复制", () => void copyText(command), { small: true, iconName: "copy" })))
  });
}

/** "2026/12/05 03:01（3 天前）"; older than a month, the date alone. */
function withAgo(iso) {
  const relative = ago(iso);
  return relative.includes("/") ? dateTime(iso) : `${dateTime(iso)}（${relative}）`;
}

function shortId(id) {
  return id.length > 22 ? `${id.slice(0, 12)}…${id.slice(-6)}` : id;
}

function sameDay(left, right) {
  return dateTime(left).slice(0, 10) === dateTime(right).slice(0, 10);
}
