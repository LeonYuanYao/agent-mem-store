// 新建记忆: write one Human-authored memory, preview it, then save and open it.

import { h, mount } from "../lib/dom.js";
import { authorityMark, button, categoryPicker, confirmAction, errorBox, loading, panel, segmented, select } from "../lib/ui.js";
import { CATEGORY_LABELS, KNOWLEDGE_CATEGORIES, STARTUP_LABELS, label, num } from "../lib/format.js";

const STARTUP_HINTS = {
  auto: "按相关性注入：只在提问和它相关时注入。大多数记忆选这个。",
  always: "总是注入：每次会话开场都放进上下文，适合必须始终遵守的规则；占用固定预算，少用。",
  never: "不自动注入：只在 Agent 或你显式检索时出现，适合参考资料。"
};

const SECRET_CATEGORIES = {
  authorization_header: "Authorization 请求头",
  private_key: "私钥",
  credential_field: "密码或密钥字段",
  contextual_credential: "疑似令牌"
};

const WARNING_TEXT = {
  secret: (warning) => `内容像是密钥或密码（${label(SECRET_CATEGORIES, warning.category)}），不能保存。删掉敏感部分再试。`,
  uncertain: (warning) => `内容里可能有凭据（${label(SECRET_CATEGORIES, warning.category)}）。保存后会先隔离，等你在「待处理」里确认。`,
  project_unresolved: (warning) => `项目无法解析（${warning.reason ?? "未知原因"}），换一个项目或改成全局。`
};

function scopeName(app, scope, projectId) {
  if (scope === "global") return "全局";
  return [...(app.meta.projects ?? []), ...(app.meta.otherProjects ?? [])].find((project) => project.id === projectId)?.name ?? projectId;
}

/** What the preview says will happen; shared by the inline preview and the confirm dialog. */
function describePreview(preview, request, app) {
  const warnings = preview.warnings ?? [];
  const blocked = preview.would_accept === false;
  const items = [];
  if (preview.existingLabel) {
    items.push(h("p", { class: "mrem-line mrem-line--warn" },
      "已有一条内容、作用域和注入方式都相同的记忆 ",
      h("a", { href: app.href(`/memory/${encodeURIComponent(preview.existingLabel)}`) }, preview.existingLabel),
      "，保存不会重复创建。"));
  } else if (!blocked && (preview.would_create ?? []).includes("canonical_memory")) {
    items.push(h("p", { class: "mrem-line mrem-line--ok" },
      `将新建一条用户手写记忆：作用域「${scopeName(app, request.scope, request.projectId)}」，${label(STARTUP_LABELS, request.startup)}，类别「${label(CATEGORY_LABELS, preview.category ?? request.category)}」。`));
  }
  for (const warning of warnings) {
    const text = WARNING_TEXT[warning.code]?.(warning) ?? `注意：${warning.code}`;
    items.push(h("p", { class: ["mrem-line", warning.code === "uncertain" ? "mrem-line--warn" : "mrem-line--bad"] }, text));
  }
  if (!items.length) items.push(h("p", { class: "mrem-line" }, "预览没有发现问题。"));
  return h("div", { class: "stack mrem-preview" }, items);
}

export default async function render({ root, query, app }) {
  app.setTitle("新建记忆", "写下要 Agent 长期记住的事");
  const projects = app.meta.projects ?? [];
  const requestedProject = query.get("project") ?? "";
  const state = {
    text: query.get("text") ?? "",
    // MemStore files memories under a Project by default; Global needs an explicit choice.
    scope: query.get("scope") === "global" && !requestedProject ? "global" : "project",
    projectId: requestedProject,
    startup: ["auto", "always", "never"].includes(query.get("startup")) ? query.get("startup") : "auto",
    // Most hand-written notes are rules, so 要求与决定 comes preselected.
    category: KNOWLEDGE_CATEGORIES.includes(query.get("category")) ? query.get("category") : "preference_constraint"
  };

  const textarea = h("textarea", {
    class: "textarea mrem-text", rows: "7", maxlength: "20000",
    placeholder: "例如：在 alpha-app 里提交前先运行 pnpm typecheck。",
    "aria-label": "记忆内容",
    onInput: () => {
      state.text = textarea.value;
      counter.textContent = `${num(textarea.value.trim().length)} 字`;
      mount(previewHost);
    }
  });
  textarea.value = state.text;
  const counter = h("span", { class: "field__hint" }, `${num(state.text.trim().length)} 字`);
  const scopeHost = h("div", { class: "row" });
  const startupHint = h("p", { class: "field__hint" }, STARTUP_HINTS[state.startup]);
  const previewHost = h("div");

  function request() {
    return {
      text: textarea.value.trim(),
      scope: state.scope,
      ...(state.scope === "project" ? { projectId: state.projectId } : {}),
      startup: state.startup,
      category: state.category
    };
  }

  function validate() {
    if (!textarea.value.trim()) return "先写下记忆内容。";
    if (state.scope === "project" && !state.projectId) return "项目作用域需要选择一个项目。";
    return undefined;
  }

  function drawScope() {
    const options = [
      { value: "", label: "选择项目…" },
      ...projects.map((project) => ({ value: project.id, label: `${project.name}（${num(project.activeCount)} 条）` })),
      ...(app.meta.otherProjects ?? []).map((project) => ({ value: project.id, label: `${project.name}（还没有记忆）` }))
    ];
    if (state.projectId && !projects.some((project) => project.id === state.projectId)) options.unshift({ value: state.projectId, label: state.projectId });
    mount(scopeHost,
      segmented([{ value: "project", label: "项目" }, { value: "global", label: "全局" }], state.scope, (value) => {
        state.scope = value;
        mount(previewHost);
        drawScope();
      }, "作用域"),
      state.scope === "project"
        ? options.length > 1 || state.projectId
          ? select(options, state.projectId, (value) => { state.projectId = value; mount(previewHost); }, { "aria-label": "项目", class: "select mrem-project" })
          : h("span", { class: "muted small" }, "还没有登记的项目；在项目目录里用过 MemStore 之后才会出现。")
        : h("span", { class: "muted small" }, "所有项目的 Agent 都会读到；只有确实跨项目适用的才写成全局。"));
  }

  async function preview() {
    const problem = validate();
    if (problem) {
      mount(previewHost, errorBox(new Error(problem)));
      return;
    }
    const body = request();
    mount(previewHost, loading("正在预览…"));
    try {
      const result = await app.api.post("/api/memories", { ...body, apply: false });
      mount(previewHost, h("div", { class: "preview-box" }, describePreview(result, body, app)));
    } catch (error) {
      mount(previewHost, errorBox(error));
    }
  }

  function save() {
    const problem = validate();
    if (problem) {
      mount(previewHost, errorBox(new Error(problem)));
      return;
    }
    const body = request();
    confirmAction({
      title: "保存这条记忆",
      preview: () => app.api.post("/api/memories", { ...body, apply: false }),
      describe: (result) => h("div", { class: "stack" },
        h("blockquote", { class: "mrem-quote" }, body.text),
        describePreview(result, body, app)),
      confirmLabel: "保存",
      apply: () => app.api.post("/api/memories", { ...body, apply: true }),
      onDone: (result) => {
        switch (result.state) {
          case "created":
            app.toast(`已保存为 ${result.label}`, "ok");
            app.navigate(app.href(`/memory/${encodeURIComponent(result.label)}`));
            return;
          case "unchanged":
            app.toast(`已有相同的记忆 ${result.label}，没有重复保存`);
            app.navigate(app.href(`/memory/${encodeURIComponent(result.label)}`));
            return;
          case "blocked_secret":
            app.toast("内容像是密钥或密码，没有保存。", "error", 6000);
            return;
          case "quarantined":
            app.toast("内容可能含凭据，已隔离等你确认，见「待处理」。", "info", 6000);
            void app.refreshInbox();
            return;
          case "conflict":
            app.toast("和已有的用户手写记忆冲突，已放进「待处理」。", "info", 6000);
            void app.refreshInbox();
            return;
          default:
            app.toast("已提交。", "ok");
        }
      }
    });
  }

  drawScope();
  root.append(h("div", { class: "grid grid--side" },
    panel({
      title: "写一条记忆",
      body: h("div", { class: "stack mrem-form" },
        h("p", { class: "mrem-intro" }, authorityMark("human_authored"), h("span", null, "在这里写下的记忆属于「用户手写」：Agent 只会读取，不会改写、合并或替换它们。")),
        h("label", { class: "field" },
          h("span", { class: "row" }, h("span", { class: "field__label" }, "内容"), h("span", { class: "spacer" }), counter),
          textarea,
          h("span", { class: "field__hint" }, "一条记忆只写一件事，写成以后也成立的陈述；支持 Markdown。")),
        h("div", { class: "field" }, h("span", { class: "field__label" }, "作用域"), scopeHost),
        h("label", { class: "field" },
          h("span", { class: "field__label" }, "注入方式"),
          select(Object.entries(STARTUP_LABELS).map(([value, text]) => ({ value, label: text })), state.startup, (value) => {
            state.startup = value;
            startupHint.textContent = STARTUP_HINTS[value];
            mount(previewHost);
          }, { class: "select mrem-startup" }),
          startupHint),
        h("div", { class: "field" },
          h("span", { class: "field__label" }, "类别"),
          categoryPicker(state.category, (value) => {
            state.category = value;
            mount(previewHost);
          }),
          h("span", { class: "field__hint" }, "按这条记忆主要告诉 Agent 什么来选。")),
        h("div", { class: "row" },
          button("预览", () => void preview()),
          button("保存", save, { variant: "primary", iconName: "check" })),
        previewHost)
    }),
    panel({
      title: "保存之后",
      body: h("ul", { class: "mdet-list mrem-notes" },
        h("li", null, "记忆写成 Vault 里的一个 Markdown 文件，带朱砂「印」的标记表示用户手写。"),
        h("li", null, "全局记忆对所有项目生效；项目记忆只在那个项目的会话里注入。"),
        h("li", null, "以后想改，在 Obsidian 里直接编辑文件，或在记忆详情页归档后重写；类别可以在详情页用「改类别」调整。"),
        h("li", null, "内容像密钥或密码时不会保存；疑似凭据会先隔离，等你确认。"))
    })));
  if (!state.text) textarea.focus();
  return undefined;
}
