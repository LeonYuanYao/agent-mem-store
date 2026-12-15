// Shared UI components. Pages compose these instead of inventing their own variants.

import { h, s, mount } from "./dom.js";
import { href } from "./router.js";
import {
  AUTHORITY_LABELS, CATEGORY_HINTS, CATEGORY_LABELS, KNOWLEDGE_CATEGORIES, LIFECYCLE_LABELS, ago, categoryColor, label, num
} from "./format.js";

// ---------- Icons (24×24 stroke paths) ----------

const ICONS = {
  hall: "M3 21h18M5 21V10M19 21V10M9 21v-6h6v6M2 10l10-6 10 6",
  plan: "M3 3h18v18H3zM3 12h8M11 3v18M15 12h6M15 12v9",
  library: "M4 4h5v16H4zM10 4h4v16h-4zM15.5 4.6l3.9-1 3.6 15.5-3.9.9z",
  search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4",
  plus: "M12 5v14M5 12h14",
  inject: "M4 12h11M11 7l5 5-5 5M20 4v16",
  moon: "M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z",
  folder: "M3 6h6l2 2h10v11H3z",
  inbox: "M3 13l3-8h12l3 8v6H3zM3 13h5l1 3h6l1-3h5",
  pulse: "M3 12h4l3-7 4 14 3-7h4",
  sun: "M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10zM12 1v2M12 21v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M1 12h2M21 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4",
  refresh: "M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7",
  external: "M14 4h6v6M20 4l-9 9M18 14v6H4V6h6",
  copy: "M8 8h12v12H8zM4 16V4h12",
  archive: "M3 4h18v4H3zM5 8v12h14V8M10 12h4",
  restore: "M3 12a9 9 0 1 0 3-6.7M3 4v5h5",
  move: "M5 12h14M15 8l4 4-4 4M9 8l-4 4 4 4",
  tag: "M3 3h8l10 10-8 8L3 11zM7.5 7.5h.01",
  back: "M15 18l-6-6 6-6",
  star: "M12 3l2.6 5.6 6 .7-4.5 4.1 1.3 6L12 16.8 6.6 19.4l1.3-6L3.4 9.3l6-.7z",
  check: "M5 12l5 5 9-10",
  menu: "M4 6h16M4 12h16M4 18h16",
  x: "M6 6l12 12M18 6L6 18"
};

export function icon(name, className = "nav__icon") {
  return s("svg", { class: className, viewBox: "0 0 24 24", "aria-hidden": "true" },
    s("path", { d: ICONS[name] ?? ICONS.hall, "stroke-linecap": "round", "stroke-linejoin": "round" }));
}

// ---------- Chips and marks ----------

export function chip(text, variant) {
  return h("span", { class: ["chip", variant && `chip--${variant}`] }, text);
}

export function categoryChip(category) {
  return h("span", { class: "chip", title: "类别" },
    h("span", { class: "chip__dot", style: { background: categoryColor(category) } }),
    label(CATEGORY_LABELS, category));
}

/** The safety mark (importance tag `safety`): critical priority, never archived automatically. */
export function safetyChip() {
  return h("span", { class: "chip chip--safety", title: "安全相关：注入时优先级最高，不会被自动归档" }, "安全");
}

export function scopeChip(scope) {
  if (scope.kind === "global") return h("span", { class: "chip chip--scope-global", title: "作用域" }, "全局");
  return h("a", {
    class: "chip", title: "作用域：项目", href: href(`/project/${encodeURIComponent(scope.projectId ?? "")}`),
    onClick: (event) => event.stopPropagation()
  }, scope.projectName ?? scope.projectId);
}

/** Cinnabar seal for Human-authored memories; a quiet outline mark for Agent-derived ones. */
export function authorityMark(authority) {
  if (authority === "human_authored") {
    return h("span", { class: "seal", title: AUTHORITY_LABELS.human_authored, "aria-label": AUTHORITY_LABELS.human_authored }, "印");
  }
  return h("span", { class: "seal seal--outline", title: AUTHORITY_LABELS.agent_derived, "aria-label": AUTHORITY_LABELS.agent_derived }, "AI");
}

export function lifecycleChip(lifecycle) {
  if (lifecycle === "active") return null;
  return chip(label(LIFECYCLE_LABELS, lifecycle), "archived");
}

// ---------- Memory row ----------

/**
 * One memory in a list. `memory` is the API MemorySummary shape.
 * Private memories render blurred until clicked once.
 */
export function memoryRow(memory, options = {}) {
  const textClass = ["memrow__text", memory.sensitivity === "private" && "blurred"];
  const text = h("p", {
    class: textClass,
    title: memory.sensitivity === "private" ? "私密记忆，点击显示" : undefined,
    onClick: (event) => {
      if (text.classList.contains("blurred")) {
        event.preventDefault();
        event.stopPropagation();
        text.classList.remove("blurred");
      }
    }
  }, memory.text || memory.parseError || "");
  const side = options.side ?? [
    memory.injections?.count ? h("span", { title: "被自动注入的次数" }, `注入 ${num(memory.injections.count)} 次`) : null,
    h("span", { title: memory.revisedAt }, ago(memory.revisedAt))
  ];
  return h("a", {
    class: ["memrow", memory.lifecycle !== "active" && "memrow--archived"],
    href: href(`/memory/${encodeURIComponent(memory.label)}`)
  },
  h("span", { class: "memrow__bar", style: { background: categoryColor(memory.category) } }),
  h("div", { class: "memrow__main" },
    h("div", { class: "memrow__title" },
      authorityMark(memory.authority),
      h("span", { class: "ref" }, memory.label),
      memory.title
        ? h("span", { class: "memrow__title-text" }, memory.title)
        : h("span", { class: "memrow__title-text memrow__title-text--derived" }, untitled(memory))),
    text,
    h("div", { class: "memrow__meta" },
      scopeChip(memory.scope),
      categoryChip(memory.category),
      lifecycleChip(memory.lifecycle),
      memory.sensitivity === "private" ? chip("私密", "private") : null,
      memory.validity === "review_due" ? chip("待复核", "warn") : null,
      memory.validity === "invalid" ? chip("失效", "bad") : null,
      options.extraMeta ?? null)),
  h("div", { class: "memrow__side" }, side));
}

/** Title for a memory without an applicability summary: its first line, shortened. */
function untitled(memory) {
  if (memory.sensitivity === "private") return "私密记忆";
  const first = (memory.text || "").split("\n").map((line) => line.replace(/^[#>*\-\s]+/, "").trim()).find(Boolean);
  if (!first) return "（无摘要）";
  return first.length > 60 ? `${first.slice(0, 59)}…` : first;
}

export function memoryList(memories, options = {}) {
  if (!memories.length) return empty(options.emptyTitle ?? "没有符合条件的记忆", options.emptyText);
  return h("div", { class: "memlist" }, memories.map((memory) => memoryRow(memory, options)));
}

// ---------- Layout pieces ----------

export function panel({ title, hint, tools, body, flush = false, className }) {
  return h("section", { class: ["panel", className] },
    title || tools ? h("header", { class: "panel__head" },
      title ? h("h2", { class: "panel__title" }, title) : null,
      hint ? h("span", { class: "panel__hint" }, hint) : null,
      tools ? h("div", { class: "panel__tools" }, tools) : null) : null,
    h("div", { class: flush ? "panel__body panel__body--flush" : "panel__body" }, body));
}

/** A row of inline figures: [{ value, label, href? }]. */
export function figures(items) {
  return h("div", { class: "figures" }, items.map((item) => {
    const content = [h("span", { class: "figure__value" }, item.value), h("span", { class: "figure__label" }, item.label)];
    return item.href ? h("a", { class: "figure", href: item.href }, content) : h("span", { class: "figure", title: item.title }, content);
  }));
}

export function keyValues(pairs) {
  return h("dl", { class: "kv" }, pairs.filter(Boolean).flatMap(([key, value]) => [h("dt", null, key), h("dd", null, value ?? "—")]));
}

// ---------- States ----------

export function loading(text = "正在读取…") {
  return h("div", { class: "loading", role: "status" }, h("span", { class: "spinner" }), text);
}

export function empty(title, text, action) {
  return h("div", { class: "empty" }, h("p", { class: "empty__title" }, title), text ? h("p", null, text) : null, action ?? null);
}

export function errorBox(error, retry) {
  return h("div", { class: "error-box", role: "alert" },
    h("span", null, error?.message ?? String(error)),
    retry ? h("button", { class: "btn btn--small", onClick: retry }, "重试") : null);
}

/**
 * Renders `loading()` into `target`, awaits `promise`, then renders `render(result)`;
 * shows an error box with a retry on failure. Returns the result or undefined.
 */
export async function load(target, factory, render) {
  mount(target, loading());
  try {
    const result = await factory();
    mount(target, render(result));
    return result;
  } catch (error) {
    mount(target, errorBox(error, () => load(target, factory, render)));
    return undefined;
  }
}

// ---------- Controls ----------

/** Segmented control: options [{ value, label, disabled?, title? }]; calls onChange(value). */
export function segmented(options, current, onChange, ariaLabel) {
  return h("div", { class: "segmented", role: "group", "aria-label": ariaLabel },
    options.map((option) => h("button", {
      type: "button",
      class: "segmented__item",
      disabled: Boolean(option.disabled),
      title: option.title,
      "aria-pressed": String(option.value === current),
      onClick: () => { if (!option.disabled) onChange(option.value); }
    }, option.label)));
}

let pickerCount = 0;

/** Radio list of the five knowledge categories, each with its color and hint; calls onChange(category). */
export function categoryPicker(current, onChange, ariaLabel = "类别") {
  pickerCount += 1;
  const name = `catpick-${pickerCount}`;
  return h("div", { class: "catpick", role: "radiogroup", "aria-label": ariaLabel },
    KNOWLEDGE_CATEGORIES.map((category) => h("label", { class: "catpick__item" },
      h("input", { type: "radio", name, value: category, checked: category === current, onChange: () => onChange(category) }),
      h("span", { class: "chip__dot catpick__dot", style: { background: categoryColor(category) } }),
      h("span", { class: "catpick__text" },
        h("span", { class: "catpick__name" }, CATEGORY_LABELS[category]),
        h("span", { class: "catpick__hint" }, CATEGORY_HINTS[category])))));
}

/** <select> from [{ value, label }]. */
export function select(options, current, onChange, attributes = {}) {
  return h("select", { class: "select", ...attributes, onChange: (event) => onChange(event.target.value) },
    options.map((option) => h("option", { value: option.value, selected: option.value === current }, option.label)));
}

export function tabs(items, current, onChange) {
  return h("div", { class: "tabs", role: "tablist" }, items.map((item) => h("button", {
    type: "button", role: "tab", class: "tabs__item", "aria-selected": String(item.value === current),
    onClick: () => onChange(item.value)
  }, item.label)));
}

export function button(text, onClick, { variant, small = false, iconName, title, disabled = false, type = "button" } = {}) {
  return h("button", {
    type, title, disabled,
    class: ["btn", variant && `btn--${variant}`, small && "btn--small"],
    onClick
  }, iconName ? icon(iconName, "btn__icon") : null, text);
}

/** Page navigation: « 上一页 3/12 下一页 ». */
export function pager({ page, pageCount, total, onPage }) {
  if (pageCount <= 1) return h("div", { class: "row muted small" }, `共 ${num(total)} 条`);
  return h("div", { class: "row" },
    h("span", { class: "muted small" }, `共 ${num(total)} 条`),
    h("span", { class: "spacer" }),
    button("上一页", () => onPage(page - 1), { small: true, disabled: page <= 1 }),
    h("span", { class: "small muted" }, `${page} / ${pageCount}`),
    button("下一页", () => onPage(page + 1), { small: true, disabled: page >= pageCount }));
}

// ---------- Toasts ----------

let toastHost;
export function toast(message, kind = "info", timeout = 3600) {
  toastHost ??= document.body.appendChild(h("div", { class: "toasts", "aria-live": "polite" }));
  const node = h("div", { class: ["toast", kind !== "info" && `toast--${kind}`] }, message);
  toastHost.appendChild(node);
  setTimeout(() => node.remove(), timeout);
}

// ---------- Modal ----------

/**
 * Opens a modal dialog. `actions` is [{ label, variant, onClick(close) }].
 * Returns { close, body } so callers can update content.
 */
export function modal({ title, body, actions = [], wide = false, onClose }) {
  const previous = document.activeElement;
  const bodyNode = h("div", { class: "modal__body" }, body);
  const close = () => {
    backdrop.remove();
    document.removeEventListener("keydown", onKey);
    onClose?.();
    if (previous instanceof HTMLElement) previous.focus();
  };
  const onKey = (event) => {
    if (event.key === "Escape") close();
  };
  const footer = h("footer", { class: "modal__foot" }, actions.map((action) => h("button", {
    type: "button",
    class: ["btn", action.variant && `btn--${action.variant}`],
    onClick: () => action.onClick ? action.onClick(close) : close()
  }, action.label)));
  const dialog = h("div", { class: ["modal", wide && "modal--wide"], role: "dialog", "aria-modal": "true", "aria-label": title },
    h("header", { class: "modal__head" }, h("h2", { class: "modal__title" }, title)),
    bodyNode,
    actions.length ? footer : null);
  const backdrop = h("div", { class: "modal-backdrop", onClick: (event) => { if (event.target === backdrop) close(); } }, dialog);
  document.body.appendChild(backdrop);
  document.addEventListener("keydown", onKey);
  const focusable = dialog.querySelector("textarea, input, select, .btn--primary, .btn--danger-solid, button");
  focusable?.focus();
  return { close, body: bodyNode, footer };
}

/**
 * Preview-then-apply flow used by every write: calls `preview()` (dry run) and shows
 * `describe(previewResult)`; the confirm button stays disabled until the preview has
 * loaded (and `canApply(previewResult)` allows it), then calls `apply()` and reports the outcome.
 */
export function confirmAction({ title, preview, describe, confirmLabel, danger = false, apply, onDone, canApply }) {
  const state = { busy: false, ready: false };
  const dialog = modal({
    title,
    body: loading("正在预览…"),
    actions: [
      { label: "取消" },
      {
        label: confirmLabel,
        variant: danger ? "danger-solid" : "primary",
        onClick: async (close) => {
          if (state.busy || !state.ready) return;
          state.busy = true;
          confirm.disabled = true;
          try {
            const result = await apply();
            close();
            onDone?.(result);
          } catch (error) {
            state.busy = false;
            confirm.disabled = false;
            mount(dialog.body, errorBox(error));
          }
        }
      }
    ]
  });
  const confirm = dialog.footer.lastElementChild;
  confirm.disabled = true;
  Promise.resolve()
    .then(() => (preview ? preview() : undefined))
    .then((result) => {
      mount(dialog.body, describe(result));
      state.ready = canApply ? canApply(result) !== false : true;
      confirm.disabled = !state.ready;
      if (state.ready && !danger) confirm.focus();
    })
    .catch((error) => mount(dialog.body, errorBox(error)));
  return dialog;
}

// ---------- Tooltip ----------

let tooltipNode;
export function showTooltip(event, content) {
  tooltipNode ??= document.body.appendChild(h("div", { class: "tooltip", role: "tooltip" }));
  mount(tooltipNode, content);
  tooltipNode.hidden = false;
  const pad = 14;
  const { innerWidth, innerHeight } = window;
  const rect = tooltipNode.getBoundingClientRect();
  let x = event.clientX + pad;
  let y = event.clientY + pad;
  if (x + rect.width > innerWidth - 8) x = event.clientX - rect.width - pad;
  if (y + rect.height > innerHeight - 8) y = event.clientY - rect.height - pad;
  tooltipNode.style.left = `${Math.max(8, x)}px`;
  tooltipNode.style.top = `${Math.max(8, y)}px`;
}

export function hideTooltip() {
  if (tooltipNode) tooltipNode.hidden = true;
}

/** Attaches hover tooltip behaviour to an element; `content()` builds the tooltip lazily. */
export function withTooltip(element, content) {
  element.addEventListener("mousemove", (event) => showTooltip(event, content()));
  element.addEventListener("mouseleave", hideTooltip);
  return element;
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`已复制 ${text}`, "ok", 1800);
  } catch {
    toast("复制失败：浏览器未授权剪贴板", "error");
  }
}
