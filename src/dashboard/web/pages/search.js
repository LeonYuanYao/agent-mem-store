// 搜索: the same hybrid recall search agents use (`memstore recall search`), over active memories.

import { h, mount } from "../lib/dom.js";
import { button, chip, empty, errorBox, loading, memoryRow, panel, segmented, select } from "../lib/ui.js";
import { ms, num } from "../lib/format.js";

const REASON_LABELS = {
  lexical_match: "关键词",
  semantic_match: "语义",
  memory_identity: "编号直达",
  current_project: "当前项目"
};

export default async function render({ root, query, app }) {
  app.setTitle("搜索", "");
  const projects = app.meta.projects ?? [];
  const state = {
    q: query.get("q") ?? "",
    scope: ["all_projects", "global", "project"].includes(query.get("scope")) ? query.get("scope") : "all_projects",
    project: query.get("project") ?? ""
  };
  if (state.scope === "project" && !state.project) state.project = projects[0]?.id ?? "";
  let token = 0;
  let disposed = false;

  const input = h("input", {
    class: "input msrch-input", type: "search", value: state.q, placeholder: "描述你想找的内容，比如「提交前要跑什么检查」",
    "aria-label": "搜索内容", autocomplete: "off",
    onKeydown: (event) => { if (event.key === "Enter") submit(); }
  });
  const scopeHost = h("div", { class: "row" });
  const resultHost = h("div", { class: "stack" });

  function urlQuery() {
    return {
      q: state.q,
      scope: state.scope === "all_projects" ? "" : state.scope,
      project: state.scope === "project" ? state.project : ""
    };
  }

  function drawScope() {
    const options = projects.map((project) => ({ value: project.id, label: project.name }));
    if (state.project && !projects.some((project) => project.id === state.project)) options.unshift({ value: state.project, label: state.project });
    mount(scopeHost,
      segmented([
        { value: "all_projects", label: "所有项目" },
        { value: "global", label: "仅全局" },
        { value: "project", label: "指定项目" }
      ], state.scope, (value) => {
        state.scope = value;
        if (value === "project" && !state.project) state.project = projects[0]?.id ?? "";
        drawScope();
        if (state.q) submit();
      }, "搜索范围"),
      state.scope === "project"
        ? select(options, state.project, (value) => { state.project = value; if (state.q) submit(); }, { "aria-label": "项目", class: "select msrch-project" })
        : null);
  }

  function submit() {
    state.q = input.value.trim();
    history.replaceState(null, "", app.href("/search", urlQuery()));
    void run();
  }

  async function run() {
    const current = ++token;
    if (!state.q) {
      mount(resultHost, panel({ body: empty("输入要找的内容", "搜索会同时用关键词和语义检索所有在用的记忆，排序方式和 Agent 用 memstore recall search 时相同。") }));
      return;
    }
    if (state.scope === "project" && !state.project) {
      mount(resultHost, errorBox(new Error("先选择要搜索的项目。")));
      return;
    }
    mount(resultHost, panel({ body: loading("正在搜索…第一次语义搜索要先加载向量模型，可能需要几秒。") }));
    try {
      const result = await app.api.get("/api/search", { q: state.q, scope: state.scope, project: state.scope === "project" ? state.project : "" });
      if (disposed || current !== token) return;
      mount(resultHost, results(result));
    } catch (error) {
      if (disposed || current !== token) return;
      if (error.code === "no_retrieval_index") {
        mount(resultHost, panel({ body: empty("检索索引还没有建好", error.message,
          h("a", { class: "btn btn--small", href: app.href("/memories", { q: state.q, lifecycle: "all" }) }, "在记忆库里按文字查找")) }));
        return;
      }
      mount(resultHost, errorBox(error, () => void run()));
    }
  }

  function stageNote(result) {
    if (result.semanticStage === "complete") return h("span", null, "语义检索和关键词匹配共同排序。");
    return h("span", { class: "msrch-warn" }, result.embeddingAvailable
      ? "这次只用了关键词匹配：向量模型和检索索引的版本不一致，索引重建后会恢复语义检索。"
      : "这次只用了关键词匹配：没有可用的向量模型，意思相近但用词不同的记忆可能找不到。");
  }

  function results(result) {
    const notes = [
      stageNote(result),
      result.scope === "all_projects" ? h("span", null, "跨项目搜索不含私密记忆。") : null,
      result.hasMore ? h("span", null, `只显示前 ${num(result.items.length)} 条，写得更具体可以缩小范围。`) : null
    ].filter(Boolean);
    const head = h("div", { class: "msrch-head" },
      h("p", { class: "msrch-count" }, h("strong", null, `找到 ${num(result.total)} 条`), h("span", { class: "muted small" }, ` · 用时 ${ms(result.elapsedMs)}`)),
      h("p", { class: "small muted msrch-notes" }, notes));
    if (!result.items.length) {
      return panel({ body: h("div", { class: "stack" }, head,
        empty("没有找到相关记忆", "换个说法再试，或者到记忆库里按文字筛选（那里也包括已归档的记忆）。",
          h("a", { class: "btn btn--small", href: app.href("/memories", { q: state.q, lifecycle: "all" }) }, "在记忆库里按文字查找"))) });
    }
    const rows = result.items.map((item) => memoryRow(item, {
      side: [
        h("span", { class: "msrch-rank", title: "检索排名" }, `#${item.recall.rank}`),
        h("span", { class: "msrch-reasons" }, item.recall.relevanceReasons.map((reason) => chip(REASON_LABELS[reason] ?? reason, reason === "semantic_match" ? "info" : undefined))),
        item.recall.warnings.includes("agent_derived_review_due") ? chip("待复核", "warn") : null
      ]
    }));
    return h("section", { class: "panel" },
      h("div", { class: "panel__body msrch-summary" }, head),
      h("div", { class: "memlist msrch-list" }, rows));
  }

  drawScope();
  root.append(
    panel({
      body: h("div", { class: "stack" },
        h("div", { class: "row msrch-bar" }, input, button("搜索", submit, { variant: "primary", iconName: "search" })),
        scopeHost)
    }),
    resultHost);
  await run();
  if (!state.q) input.focus();
  return () => {
    disposed = true;
  };
}
