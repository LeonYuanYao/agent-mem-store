// #/system — is MemStore healthy: this dashboard service, the Worker, doctor checks, key status facts,
// the allowlisted configuration and storage sizes.

import { h, mount } from "../lib/dom.js";
import { ago, dateTime, num } from "../lib/format.js";
import { button, chip, copyText, errorBox, keyValues, load, loading, panel } from "../lib/ui.js";
import { shortPath } from "./projects.js";

const CHECK_LABELS = {
  configuration: "配置",
  runtime_config: "Dreaming / Jev / adapters 设置",
  managed_worker: "托管 Worker",
  codex_hooks: "Codex Hook",
  foreground_retrieval: "前台检索",
  retrieval_catalog_generation: "检索目录同步",
  capture_inbox: "采集收件箱",
  sqlite_integrity: "数据库完整性",
  candidate_pipeline: "候选记忆流水线",
  luna_operations: "Luna 任务",
  governance: "记忆治理",
  memory_quality: "记忆质量检查",
  memory_duplicates: "重复记忆检查",
  project_roots: "项目目录类型",
  vault_catalog: "Vault 文件校验"
};

const CHECK_STATES = {
  ok: ["正常", "ok"], info: ["观察中", "info"], warning: ["需留意", "warn"], error: ["出错", "bad"]
};
const OVERALL_STATES = {
  healthy: ["健康", "ok"], observing: ["观察中", "info"], degraded: ["需留意", "warn"], error: ["出错", "bad"]
};
const HEALTH_LABELS = {
  healthy: "健康", recovered: "已恢复", current: "最新", syncing: "同步中", stale: "落后", degraded: "降级",
  failing: "故障", unavailable: "不可用", recovering: "恢复中", ready: "就绪"
};
const SEVERITY_VARIANTS = { ok: "ok", info: "info", warning: "warn", error: "bad" };

const CONFIG_LABELS = {
  "dreaming.enabled": "夜间 Dreaming",
  "dreaming.mode": "Dreaming 模式（shadow 只写报告，apply 写入记忆）",
  "dreaming.hour": "每天运行的钟点",
  "dreaming.timezone": "时区",
  "dreaming.model": "提炼与验证用的模型",
  "dreaming.judge_model": "合并与复核用的模型",
  "dreaming.appraise": "验证前先筛长期价值",
  "dreaming.recent_work": "写近期工作笔记",
  "dreaming.instruction_suggestions": "建议写进全局指令文件的规则",
  "dreaming.merge_suggestions": "每周起草合并建议",
  "dreaming.merge_auto": "核对通过的合并建议自动合并",
  "dreaming.merge_check_model": "核对合并稿用的模型",
  "dreaming.catch_all_projects": "整理未登记目录里的会话",
  "jev.enabled": "Jev 相关性过滤",
  "jev.threshold": "Jev 阈值",
  "jev.timeout_ms": "Jev 超时（毫秒）",
  "adapters.session_start_injection": "会话开场时注入",
  "adapters.session_start_item_limit": "会话开场最多注入几条",
  "adapters.human_authored_only_injection": "只注入手写记忆",
  "adapters.dreaming_injection": "也注入 Dreaming 核实过的记忆",
  "adapters.subagents_enabled": "采集子 agent 会话",
  "adapters.exec_sessions_enabled": "采集 codex exec 会话",
  "adapters.excluded_roots": "不采集的目录",
  "adapters.hook_display": "Codex 里注入的显示方式",
  "adapters.claude_hook_display": "Claude Code 里注入的显示方式",
  "adapters.antigravity_hook_display": "Antigravity 里注入的显示方式",
  "projects.container_roots": "自动识别普通项目的父目录"
};

const TABLE_LABELS = {
  memory_catalog: "记忆目录", memory_revisions: "记忆修订", projects: "项目", project_roots: "项目目录",
  retrieval_receipts: "检索记录", retrieval_receipt_items: "检索记录里的条目", retrieval_documents: "检索索引文档",
  capture_events: "采集事件", memory_candidates: "候选记忆", luna_operations: "Luna 任务", dream_runs: "Dreaming 运行",
  dream_items: "Dreaming 条目", dream_sessions: "Dreaming 读过的会话", recent_work_notes: "近期工作笔记"
};

function stateChip(map, state) {
  const [text, variant] = map[state] ?? [state ?? "未知", undefined];
  return chip(text, variant);
}

function flagChip(on, yes, no, badWhenOff = true) {
  return chip(on ? yes : no, on ? "ok" : badWhenOff ? "bad" : undefined);
}

function healthChip(health) {
  if (!health) return h("span", { class: "muted" }, "—");
  return chip(HEALTH_LABELS[health.state] ?? health.state ?? "未知", SEVERITY_VARIANTS[health.severity]);
}

function duration(seconds) {
  if (seconds === null || seconds === undefined) return "—";
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} 小时 ${minutes % 60} 分`;
  return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
}

function bytes(value) {
  if (value === null || value === undefined) return "—";
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(0)} KB`;
  return `${value} B`;
}

function when(iso) {
  return iso ? h("span", { title: dateTime(iso) }, ago(iso)) : h("span", { class: "muted" }, "—");
}

function command(text) {
  return h("div", { class: "care-command" }, h("code", null, text),
    button("", () => copyText(text), { small: true, variant: "ghost", iconName: "copy", title: "复制命令" }));
}

function path(value) {
  return h("span", { class: "care-path", title: value }, shortPath(value));
}

// ---------- Cards ----------

function serviceCard(system) {
  const { dashboard, launchAgent } = system;
  const here = `${location.origin}/`;
  const installed = launchAgent.installed;
  return panel({
    title: "Dashboard 服务",
    hint: installed ? "由 LaunchAgent 在登录时启动" : "没有安装 LaunchAgent",
    body: h("div", { class: "stack" },
      keyValues([
        ["地址", h("a", { href: here }, here)],
        installed && launchAgent.url && launchAgent.url !== here ? ["LaunchAgent 地址", h("a", { href: launchAgent.url }, launchAgent.url)] : null,
        ["LaunchAgent", h("span", { class: "row" },
          flagChip(installed, "已安装", "未安装", false),
          installed ? flagChip(launchAgent.loaded, "已加载", "未加载") : null,
          installed ? flagChip(launchAgent.running, "在响应", "无响应") : null)],
        ["进程", `PID ${dashboard.pid} · 已运行 ${duration(dashboard.uptimeSeconds)} · 内存 ${num(dashboard.rssMB)} MB · Node ${dashboard.nodeVersion}`],
        ["日志", path(dashboard.logPath)],
        ["Vault", path(dashboard.vaultRoot)],
        ["Runtime", path(dashboard.runtimeRoot)]
      ]),
      installed
        ? h("div", { class: "care-commands" },
          h("p", { class: "muted small" }, "重启（例如 pnpm build 之后让服务加载新代码）："), command("memstore dashboard restart"),
          h("p", { class: "muted small" }, "停止并卸载 LaunchAgent："), command("memstore dashboard uninstall --apply"))
        : h("div", { class: "care-commands" },
          h("p", { class: "muted small" }, "这个页面来自手动启动的服务。要在登录时自动启动："), command("memstore dashboard install --apply")))
  });
}

function workerCard(system) {
  const { worker, status } = system;
  const workerState = status?.worker;
  return panel({
    title: "Worker",
    hint: "后台处理采集、检索索引和前台注入",
    body: keyValues([
      ["LaunchAgent", h("span", { class: "row" },
        flagChip(worker.installed, "已安装", "未安装"),
        flagChip(worker.launchAgentLoaded, "已加载", "未加载"))],
      ["前台检索通道", h("span", { class: "row" }, flagChip(worker.foregroundSocket, "可连接", "连不上"),
        worker.foregroundSocket ? null : h("span", { class: "muted small" }, "提问时不会注入记忆，直到 Worker 恢复"))],
      workerState ? ["暂停", workerState.worker_paused || workerState.capture_paused
        ? h("span", { class: "row" }, chip(workerState.worker_paused ? "Worker 已暂停" : "采集已暂停", "warn"), workerState.reason ? h("span", { class: "muted small" }, workerState.reason) : null)
        : h("span", { class: "muted" }, "没有暂停")] : null,
      workerState?.health_incident ? ["故障", h("span", { class: "care-item__warn" },
        `${workerState.health_incident.last_error_code ?? "未知错误"} · ${num(workerState.health_incident.occurrence_count)} 次，自 ${dateTime(workerState.health_incident.started_at)}`)] : null,
      status?.luna ? ["Luna", h("span", { class: "row" }, healthChip({ state: status.luna.state, severity: status.luna.state === "healthy" ? "ok" : "warning" }),
        h("span", { class: "muted small" }, `${num(status.luna.pending_operation_count)} 个任务排队，${num(status.luna.blocked_operation_count)} 个受阻`))] : null,
      ["LaunchAgent 文件", path(worker.launchAgentPath)]
    ])
  });
}

// ---------- Doctor ----------

function doctorList(result) {
  return h("div", { class: "care-checks" }, result.checks.map((check) => h("div", { class: "care-check" },
    stateChip(CHECK_STATES, check.state),
    h("div", { class: "care-check__main" },
      h("span", { class: "care-check__name" }, CHECK_LABELS[check.name] ?? check.name, h("code", { class: "care-check__code" }, check.name)),
      // Passing checks keep their detail to one line; the full text is in the tooltip.
      h("p", { class: ["care-check__detail", check.state === "ok" && "care-check__detail--quiet"], title: check.state === "ok" ? check.detail : undefined }, check.detail),
      check.state !== "ok" && check.recoveryCondition ? h("p", { class: "care-check__recovery" }, `恢复条件：${check.recoveryCondition}`) : null,
      check.nextEvaluationAt ? h("p", { class: "care-check__recovery" }, `下次判断：${dateTime(check.nextEvaluationAt)}`) : null))));
}

function doctorPanel(app) {
  const body = h("div");
  const hint = h("span", { class: "row" });
  const state = { deep: false };
  const deepButton = button("运行深度检查", () => run(true), { small: true, title: "另外校验每个记忆文件、托管 Worker 和 Codex Hook" });
  async function run(deep) {
    state.deep = deep;
    deepButton.disabled = true;
    mount(body, loading(deep ? "正在深度检查：逐个读取记忆文件并校验数据库，可能要十几秒…" : "正在检查（含数据库完整性校验，需要几秒）…"));
    try {
      const result = await app.api.get("/api/system/doctor", { deep: deep ? 1 : undefined });
      mount(hint, stateChip(OVERALL_STATES, result.state),
        h("span", { class: "muted small" }, `${result.deep ? "深度检查" : "快速检查"} · ${result.checks.length} 项 · ${dateTime(result.checkedAt)}`));
      mount(body, doctorList(result));
    } catch (error) {
      mount(body, errorBox(error, () => run(deep)));
    } finally {
      deepButton.disabled = false;
      deepButton.lastChild.textContent = state.deep ? "重新深度检查" : "运行深度检查";
    }
  }
  void run(false);
  return panel({ title: "体检（memstore doctor）", tools: [hint, deepButton], body });
}

// ---------- Status facts ----------

function factGroup(title, pairs) {
  return h("section", { class: "care-facts__group" }, h("h3", { class: "care-facts__title" }, title), keyValues(pairs));
}

function statusPanel(system) {
  const status = system.status;
  if (!status) {
    return panel({ title: "运行状况", body: errorBox(new Error(`读取状态失败：${system.statusError ?? "未知原因"}。在终端运行 memstore status 查看详情。`)) });
  }
  const { foreground, index, capture, corpusRetention: corpus, archiveRetention: archive, receiptRetention: receipts,
    capturePayloadRetention: payload, backgroundRecovery: recovery, candidates, governance, activeIndex } = status;
  return panel({
    title: "运行状况",
    hint: "memstore status 里最常看的部分",
    body: h("div", { class: "care-facts" },
      factGroup("检索", [
        ["索引", activeIndex ? `${num(activeIndex.document_count)} 条记忆 · ${String(activeIndex.model_identity ?? "").split("/").at(-1)}` : "没有可用索引"],
        ["索引同步", h("span", { class: "row" }, healthChip(index.health),
          h("span", { class: "muted small" }, `第 ${num(index.publishedGeneration)} / ${num(index.dirtyGeneration)} 代`))],
        ["上次更新", when(index.lastCompletedAt)],
        ["前台检索", h("span", { class: "row" }, healthChip(foreground.health),
          h("span", { class: "muted small" }, `${num(foreground.attemptCount)} 次请求，${num(foreground.deadlineCount)} 次超时`))],
        ["上次失败", when(foreground.health?.lastFailureAt)]
      ]),
      factGroup("采集与后台", [
        ["待分批事件", capture.unbatchedEventCount ? `${num(capture.unbatchedEventCount)} 个，最早 ${ago(capture.oldestUnbatchedAt)}` : "没有"],
        ["采集收件箱", capture.inbox ? `${num(capture.inbox.pending_count)} 待处理 · ${num(capture.inbox.quarantine_count)} 隔离` : "—"],
        ["后台恢复", recovery.active ? h("span", { class: "row" }, chip("进行中", "warn"), h("span", { class: "muted small" }, (recovery.reasons ?? []).join("、"))) : "未触发"],
        ["候选记忆", candidates ? `${num(candidates.waiting_count)} 条等待` : "—"],
        ["治理", governance ? `${governance.state} · ${governance.phase}` : "没有进行中的治理"]
      ]),
      factGroup("容量与保留", [
        ["在用记忆", corpus.activeCount !== null && corpus.activeCount !== undefined
          ? `${num(corpus.activeCount)} / 上限 ${num(corpus.activeLimit)}（${corpus.mode ?? "—"}）` : "—"],
        ["已归档", archive ? `${num(archive.archived_count)} 条，保留 ${archive.archive_months} 个月` : "—"],
        ["注入记录", receipts ? `${num(receipts.receipt_count)} 次 · ${num(receipts.item_count)} 项，保留 ${receipts.retention_days} 天` : "—"],
        ["采集原文", payload ? `${num(payload.retained_terminal_event_count)} 个事件 · ${bytes(payload.retained_terminal_bytes)}` : "—"],
        ["上次清理", when(receipts?.last_completed_at ?? archive?.last_completed_at)]
      ]))
  });
}

// ---------- Configuration and storage ----------

function configValue(entry) {
  if (entry.hidden) return h("span", { class: "muted" }, entry.hidden === "sensitive" ? "（看起来像凭据，不显示）" : "（无法显示）");
  const value = entry.value;
  if (typeof value === "boolean") return chip(value ? "开" : "关", value ? "ok" : undefined);
  if (Array.isArray(value)) {
    return value.length ? h("span", { class: "care-values" }, value.map((item) => h("code", { class: "care-path" }, shortPath(item)))) : h("span", { class: "muted" }, "（无）");
  }
  return h("code", null, String(value));
}

function configPanel(config) {
  return panel({
    title: "配置",
    hint: config.present ? "config.toml 里允许显示的项；凭据、代理和其他项不会离开本机服务" : "没有 config.toml，以下是默认值",
    flush: true,
    body: [
      config.error ? h("div", { class: "care-note" }, "config.toml 无法解析，下面显示的是默认值。在终端运行 memstore doctor 查看原因。") : null,
      h("div", { class: "table-wrap" }, h("table", { class: "table care-config" },
        h("thead", null, h("tr", null, h("th", null, "设置"), h("th", null, "值"), h("th", null, "来源"))),
        h("tbody", null, config.entries.map((entry) => h("tr", null,
          h("td", null, h("span", null, CONFIG_LABELS[`${entry.section}.${entry.key}`] ?? entry.key),
            h("code", { class: "care-sub" }, `[${entry.section}] ${entry.key}`)),
          h("td", null, configValue(entry)),
          h("td", { class: "muted small nowrap" }, entry.source === "file" ? "config.toml" : "默认"))))))
    ]
  });
}

function storagePanel(system) {
  const { storage } = system;
  return panel({
    title: "存储",
    hint: `数据库结构版本 ${system.schemaVersion ?? "—"}`,
    flush: true,
    body: [
      h("div", { class: "care-storage-head" }, keyValues([
        ["数据库文件", h("span", null, bytes(storage.databaseBytes), storage.walBytes ? h("span", { class: "muted" }, ` + WAL ${bytes(storage.walBytes)}`) : null)],
        ["位置", path(storage.databasePath)]
      ])),
      h("div", { class: "table-wrap" }, h("table", { class: "table" },
        h("thead", null, h("tr", null, h("th", null, "表"), h("th", { class: "num" }, "行数"))),
        h("tbody", null, storage.tables.map((table) => h("tr", null,
          h("td", null, TABLE_LABELS[table.table] ?? table.table, h("code", { class: "care-sub" }, table.table)),
          h("td", { class: "num" }, num(table.rows)))))))
    ]
  });
}

// ---------- Page ----------

export default async function render({ root, app }) {
  app.setTitle("系统状态");
  const top = h("div", { class: "stack page__content" });
  root.append(top);
  await load(top, () => app.api.get("/api/system"), (system) => {
    app.setTitle("系统状态", `MemStore 数据库结构 v${system.schemaVersion ?? "—"}`);
    return [
      h("div", { class: "grid grid--2" }, serviceCard(system), workerCard(system)),
      doctorPanel(app),
      statusPanel(system),
      h("div", { class: "grid grid--side care-config-grid" }, configPanel(system.config), storagePanel(system))
    ];
  });
}
