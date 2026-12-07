// Labels and formatting shared by every page. Keep wording here so pages stay consistent.

export const CATEGORY_LABELS = {
  safety_data_integrity: "安全与数据",
  applicability_limitation: "适用边界",
  preference_constraint: "偏好与约束",
  architecture_contract: "架构约定",
  failure_recovery_hazard: "故障与坑",
  workflow_environment_toolchain: "工作流与工具",
  durable_reference: "参考资料",
  tombstone: "已清除"
};

export const AUTHORITY_LABELS = { human_authored: "用户手写", agent_derived: "Agent 提炼" };
export const ORIGIN_LABELS = { direct_human_assertion: "用户直述", model_extraction: "模型提炼", manual_edit: "手动编辑" };
export const LIFECYCLE_LABELS = { active: "在用", archived: "已归档", tombstone: "已清除" };
export const STARTUP_LABELS = { auto: "按相关性注入", always: "总是注入", never: "不自动注入" };
export const VALIDITY_LABELS = { valid: "有效", review_due: "待复核", invalid: "失效" };
export const SENSITIVITY_LABELS = { normal: "普通", private: "私密" };
export const CALLER_LABELS = { user_prompt: "提问时注入", session_start: "会话开场", explicit: "显式检索", read: "读取记忆" };
/** What a read receipt (kind `read`) did with the one Memory it names; the receipt keeps it as its query. */
export const READ_OPERATION_LABELS = { show: "正文", provenance: "出处", related: "关联记忆" };
/** The CLI command behind each read operation, for the note on the receipt page. */
export const READ_OPERATION_COMMANDS = { show: "memstore recall show", provenance: "memstore recall provenance", related: "memstore recall related" };
export const BAND_LABELS = { high: "高相关", probable: "较相关", weak: "弱相关", startup: "开场" };
export const DREAM_STAGE_LABELS = {
  select: "挑选会话", extract: "提炼", merge: "合并", prepare: "准备", verify: "校验",
  defend: "复核", tier: "分层", report: "写报告", completed: "已完成", failed: "失败"
};

/** CSS color variable for a category (falls back to a neutral). */
export function categoryColor(category) {
  return `var(--cat-${CATEGORY_LABELS[category] && category !== "tombstone" ? category : "unknown"})`;
}

export function label(map, value) {
  if (value === null || value === undefined) return "—";
  return map[value] ?? String(value);
}

const numberFormat = new Intl.NumberFormat("zh-CN");
export function num(value) {
  if (value === null || value === undefined || Number.isNaN(value)) return "—";
  return numberFormat.format(value);
}

export function pct(part, whole, digits = 0) {
  if (!whole) return "—";
  return `${((part / whole) * 100).toFixed(digits)}%`;
}

export function ms(value) {
  if (value === null || value === undefined) return "—";
  if (value >= 1000) return `${(value / 1000).toFixed(1)} s`;
  return `${Math.round(value)} ms`;
}

const dateTimeFormat = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false
});
const dateFormat = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" });
const shortDateFormat = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric" });

/** 2026/12/07 17:44 */
export function dateTime(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? String(iso) : dateTimeFormat.format(date);
}

/** 2026/12/07 */
export function date(iso) {
  if (!iso) return "—";
  const value = new Date(iso);
  return Number.isNaN(value.getTime()) ? String(iso) : dateFormat.format(value);
}

/** 12/7 — for chart axes; accepts "YYYY-MM-DD" day keys or ISO instants. */
export function shortDate(value) {
  if (!value) return "";
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00`) : new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : shortDateFormat.format(parsed);
}

/** "3 分钟前", "昨天", "5 天前", falling back to the date after 30 days. */
export function ago(iso) {
  if (!iso) return "—";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return String(iso);
  const seconds = Math.round((Date.now() - then) / 1000);
  if (seconds < 0) return dateTime(iso);
  if (seconds < 60) return "刚刚";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.round(hours / 24);
  if (days === 1) return "昨天";
  if (days < 30) return `${days} 天前`;
  return date(iso);
}

/** Shortens text to `max` characters with an ellipsis. */
export function clip(text, max) {
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
