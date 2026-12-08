// 记忆库: every catalogued memory with filters, a category breakdown and paging.
// Filter state lives in the URL query; the page updates in place so typing keeps focus.

import { debounce, h, mount } from "../lib/dom.js";
import {
  button, empty, errorBox, hideTooltip, loading, memoryList, panel, pager, segmented, select, showTooltip
} from "../lib/ui.js";
import {
  AUTHORITY_LABELS, CATEGORY_LABELS, KNOWLEDGE_CATEGORIES, SENSITIVITY_LABELS, STARTUP_LABELS, VALIDITY_LABELS, categoryColor, categoryRank,
  label, num
} from "../lib/format.js";

const KEYS = ["q", "scope", "project", "authority", "lifecycle", "category", "startup", "validity", "sensitivity", "sort", "order", "page"];
const DEFAULTS = { scope: "all", lifecycle: "active", sort: "revised", order: "desc", page: "1" };
const SORTS = [
  { value: "revised", label: "最近修订" },
  { value: "created", label: "最近创建" },
  { value: "injections", label: "注入次数" },
  { value: "ref", label: "编号" }
];

function readState(query) {
  const state = {};
  for (const key of KEYS) state[key] = query.get(key) ?? DEFAULTS[key] ?? "";
  if (state.project && state.scope === "all") state.scope = "project";
  return state;
}

/** Query object for the URL and the API: defaults and empty values are dropped. */
function toQuery(state) {
  const query = {};
  for (const key of KEYS) {
    const value = state[key];
    if (value && value !== DEFAULTS[key]) query[key] = value;
  }
  return query;
}

function hasFilters(state) {
  return ["q", "project", "authority", "category", "startup", "validity", "sensitivity"].some((key) => state[key])
    || state.scope !== "all" || state.lifecycle !== "active";
}

export default async function render({ root, query, app }) {
  app.setTitle("记忆库", "");
  app.setTools(button("新建记忆", () => app.navigate(app.href("/remember")), { variant: "primary", iconName: "plus", small: true }));

  const state = readState(query);
  let token = 0;
  let disposed = false;
  /** Facet counts of the last result; each ignores its own filter, so they label the choices. */
  let facets;

  const searchBox = h("input", {
    class: "input input--search mlib-search", type: "search", value: state.q,
    placeholder: "在编号、摘要和正文里查找", "aria-label": "按文字筛选记忆",
    onInput: debounce(() => update({ q: searchBox.value.trim(), page: "" }), 280)
  });
  const scopeHost = h("div", { class: "row mlib-scope" });
  const lifecycleHost = h("div", { class: "row" });
  const selectHost = h("div", { class: "filters" });
  const filterHost = h("div", { class: "stack mlib-filters" },
    h("div", { class: "filters" }, searchBox, scopeHost, h("span", { class: "spacer" }), lifecycleHost),
    selectHost);
  const summaryHost = h("div", { class: "mlib-summary" });
  const listHost = h("div", { class: "mlib-list" });
  const pagerHost = h("div", { class: "mlib-pager" });
  const sortHost = h("div", { class: "row" });

  function update(patch) {
    Object.assign(state, patch);
    if (!("page" in patch)) state.page = "";
    history.replaceState(null, "", app.href("/memories", toQuery(state)));
    renderFilters();
    void refresh();
  }

  function clearFilters() {
    searchBox.value = "";
    update({ q: "", scope: "all", project: "", authority: "", lifecycle: "active", category: "", startup: "", validity: "", sensitivity: "" });
  }

  function categoryName(key) {
    return key === "unknown" ? "无法读取" : label(CATEGORY_LABELS, key);
  }

  function projectOptions() {
    const projects = app.meta.projects ?? [];
    const options = [{ value: "", label: "全部项目" }, ...projects.map((project) => ({ value: project.id, label: `${project.name}（${num(project.activeCount)}）` }))];
    if (state.project && !projects.some((project) => project.id === state.project)) {
      options.push({ value: state.project, label: state.project });
    }
    return options;
  }

  function counted(text, count) {
    return count === undefined ? text : [text, h("span", { class: "mlib-count" }, num(count))];
  }

  function sum(record) {
    return record ? Object.values(record).reduce((total, value) => total + value, 0) : undefined;
  }

  function vocabularySelect(map, current, allLabel, key, ariaLabel, counts) {
    const options = [{ value: "", label: allLabel }, ...Object.entries(map).map(([value, text]) => ({
      value, label: counts ? `${text}（${num(counts[value] ?? 0)}）` : text
    }))];
    return select(options, current, (value) => update({ [key]: value }), { "aria-label": ariaLabel, class: ["select", current && "mlib-select--set"] });
  }

  function renderFilters() {
    // The five knowledge categories, then legacy ones only where such Memory exists (the server's meta decides).
    const listed = app.meta.categories?.length ? [...app.meta.categories] : [...KNOWLEDGE_CATEGORIES];
    if (state.category && !listed.includes(state.category)) listed.push(state.category);
    const categories = Object.fromEntries(listed.map((category) => [category, categoryName(category)]));
    mount(scopeHost,
      segmented([
        { value: "all", label: counted("全部", sum(facets?.scope)) },
        { value: "global", label: counted("全局", facets ? facets.scope?.global ?? 0 : undefined) },
        { value: "project", label: counted("项目", facets ? facets.scope?.project ?? 0 : undefined) }
      ], state.scope, (value) => update({ scope: value, project: value === "project" ? state.project : "" }), "作用域"),
      state.scope === "project" || state.project
        ? select(projectOptions(), state.project, (value) => update({ project: value, scope: value ? "project" : state.scope }), {
          "aria-label": "项目", class: ["select", "mlib-project", state.project && "mlib-select--set"]
        })
        : null);
    mount(lifecycleHost, segmented([
      { value: "active", label: counted("在用", facets ? facets.lifecycle?.active ?? 0 : undefined) },
      { value: "archived", label: counted("已归档", facets ? facets.lifecycle?.archived ?? 0 : undefined) },
      { value: "all", label: counted("全部", sum(facets?.lifecycle)) }
    ], state.lifecycle, (value) => update({ lifecycle: value }), "状态"));
    mount(selectHost,
      vocabularySelect(categories, state.category, "全部类别", "category", "类别"),
      vocabularySelect(AUTHORITY_LABELS, state.authority, "全部来源", "authority", "来源", facets?.authority),
      vocabularySelect(STARTUP_LABELS, state.startup, "全部注入方式", "startup", "注入方式"),
      vocabularySelect(VALIDITY_LABELS, state.validity, "全部有效性", "validity", "有效性"),
      vocabularySelect(SENSITIVITY_LABELS, state.sensitivity, "全部敏感度", "sensitivity", "敏感度"),
      hasFilters(state) ? button("清除筛选", clearFilters, { variant: "ghost", small: true, iconName: "x" }) : null);
    mount(sortHost,
      h("label", { class: "small muted", for: "mlib-sort" }, "排序"),
      select(SORTS, state.sort, (value) => update({ sort: value }), { id: "mlib-sort", class: "select mlib-sort" }),
      button(state.order === "asc" ? "升序" : "降序", () => update({ order: state.order === "asc" ? "desc" : "asc" }), {
        small: true, variant: "ghost", title: "切换排序方向"
      }));
  }

  function categoryBar(facet) {
    const parts = Object.entries(facet)
      .filter(([, value]) => value > 0)
      .sort(([left], [right]) => categoryRank(left) - categoryRank(right));
    const total = parts.reduce((sum, [, value]) => sum + value, 0);
    if (!total) return null;
    const pick = (category) => update({ category: state.category === category ? "" : category });
    const bar = h("div", { class: "proportion mlib-bar", role: "img", "aria-label": parts.map(([key, value]) => `${categoryName(key)} ${value}`).join("，") },
      parts.map(([key, value]) => {
        const part = h("span", {
          class: ["proportion__part", "mlib-bar__part", state.category && state.category !== key && "mlib-bar__part--dim"],
          style: { width: `${(value / total) * 100}%`, background: categoryColor(key) },
          onClick: () => pick(key)
        });
        part.addEventListener("mousemove", (event) => showTooltip(event, `${categoryName(key)}：${num(value)} 条（${((value / total) * 100).toFixed(1)}%），点击筛选`));
        part.addEventListener("mouseleave", hideTooltip);
        return part;
      }));
    const keys = h("div", { class: "mlib-legend", role: "group", "aria-label": "按类别筛选" }, parts.map(([key, value]) => h("button", {
      type: "button", class: "mlib-legend__item", "aria-pressed": String(state.category === key),
      title: state.category === key ? "取消这个类别筛选" : "只看这个类别",
      onClick: () => pick(key)
    }, h("span", { class: "legend__swatch", style: { background: categoryColor(key) } }),
    categoryName(key),
    h("span", { class: "mlib-legend__count" }, num(value)))));
    return [bar, keys];
  }

  function summaryLine(result) {
    const authority = result.facets.authority ?? {};
    const noun = state.lifecycle === "archived" ? "已归档记忆" : state.lifecycle === "all" ? "记忆（含已归档）" : "在用记忆";
    return h("p", { class: "mlib-counts" },
      h("strong", null, `${num(result.total)} 条`), noun,
      state.authority ? null : [
        h("span", { class: "mlib-dot" }, "·"), `用户手写 ${num(authority.human_authored ?? 0)}`,
        h("span", { class: "mlib-dot" }, "·"), `Agent 提炼 ${num(authority.agent_derived ?? 0)}`
      ]);
  }

  async function refresh() {
    const current = ++token;
    mount(listHost, loading());
    try {
      const result = await app.api.get("/api/memories", { ...toQuery(state), pageSize: 30 });
      if (disposed || current !== token) return;
      facets = result.facets;
      renderFilters();
      mount(summaryHost, summaryLine(result), categoryBar(result.facets.category ?? {}));
      if (!result.items.length) {
        mount(listHost, emptyState());
        mount(pagerHost);
        return;
      }
      mount(listHost, memoryList(result.items));
      mount(pagerHost, pager({
        page: result.page,
        pageCount: result.pageCount,
        total: result.total,
        onPage: (page) => {
          update({ page: page > 1 ? String(page) : "" });
          root.scrollIntoView({ block: "start" });
        }
      }));
    } catch (error) {
      if (disposed || current !== token) return;
      mount(summaryHost);
      mount(pagerHost);
      mount(listHost, errorBox(error, () => void refresh()));
    }
  }

  function emptyState() {
    if (state.q && state.lifecycle !== "all") {
      return empty("没有符合条件的记忆", "这里只按文字匹配。可以把范围放宽到全部（含已归档），或者用语义搜索找意思相近的记忆。",
        h("div", { class: "row" },
          button("在全部记忆中查找", () => update({ lifecycle: "all" }), { small: true }),
          h("a", { class: "btn btn--small", href: app.href("/search", { q: state.q }) }, "语义搜索")));
    }
    if (hasFilters(state)) {
      return empty("没有符合条件的记忆", "放宽或清除几个筛选条件再看看。", button("清除筛选", clearFilters, { small: true }));
    }
    return empty("还没有记忆", "在「新建记忆」里写下第一条，或者等 Agent 从会话里提炼。",
      h("a", { class: "btn btn--primary btn--small", href: app.href("/remember") }, "新建记忆"));
  }

  renderFilters();
  root.append(
    panel({ body: filterHost, className: "mlib-filter-panel" }),
    panel({
      body: h("div", { class: "stack" }, summaryHost),
      tools: sortHost,
      title: "记忆",
      className: "mlib-results"
    }));
  const results = root.lastChild;
  results.append(h("div", { class: "mlib-list-wrap" }, listHost), h("div", { class: "mlib-pager-wrap" }, pagerHost));
  await refresh();
  if (state.q) {
    searchBox.focus();
    searchBox.setSelectionRange(searchBox.value.length, searchBox.value.length);
  }
  return () => {
    disposed = true;
  };
}
