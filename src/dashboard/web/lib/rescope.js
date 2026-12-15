// Shared rescope flow (memory detail page and 3D palace echoes; ADR-0208).
// Uses text nodes only via dom.js and always previews before applying through `/api/memories/:ref/scope`.

import { h, mount } from "./dom.js";
import { num } from "./format.js";
import { confirmAction, errorBox, modal, segmented, select } from "./ui.js";

function memoryScopePath(label) {
  return `/api/memories/${encodeURIComponent(label)}/scope`;
}

function targetProjects(app, excludeProjectId) {
  return [
    ...(app.meta.projects ?? []),
    ...(app.meta.otherProjects ?? []).map((project) => ({ ...project, activeCount: 0 }))
  ].filter((project) => project.id !== excludeProjectId);
}

function projectOptions(projects) {
  return [
    { value: "", label: "请选择目标项目" },
    ...projects.map((project) => ({
      value: project.id,
      label: project.activeCount ? `${project.name}（${num(project.activeCount)} 条）` : `${project.name}（还没有记忆）`
    }))
  ];
}

/**
 * Preview-then-apply rescope confirmation dialog.
 * `options.extraNotice` is appended to the preview body when the scope changes.
 * `options.onDone` overrides post-apply navigation/toast (defaults to memory detail behavior).
 */
export function confirmRescope(memory, app, request, options = {}) {
  const path = memoryScopePath(memory.label);
  confirmAction({
    title: `改作用域：${memory.label}`,
    preview: () => app.api.post(path, { ...request, apply: false }),
    describe: (preview) => {
      if (preview.state === "unchanged") {
        return h("p", null, `${memory.label} 已经在「${preview.toName}」里，不需要移动。`);
      }
      const extra = typeof options.extraNotice === "function" ? options.extraNotice(preview) : options.extraNotice;
      return h("div", { class: "stack" },
        h("p", null, `把 ${memory.label} 从「${preview.fromName}」移到「${preview.toName}」。`),
        h("ul", { class: "mdet-list" },
          h("li", null, `在「${preview.toName}」新建一条记忆，正文、来源、类别和出处都不变，会拿到新的编号。`),
          h("li", null, `${memory.label} 归档并指向新记忆；Dreaming 以后也认新记忆。`)),
        extra ?? null);
    },
    confirmLabel: "移动",
    apply: () => app.api.post(path, { ...request, apply: true }),
    onDone: (result) => {
      if (result.state === "unchanged") {
        app.toast("作用域没有变化");
        return;
      }
      if (options.onDone) {
        options.onDone(result);
        return;
      }
      app.toast(`已移到「${result.toName}」，新编号 ${result.successorLabel}`, "ok");
      void app.refreshMeta?.();
      void app.refreshInbox?.();
      if (result.successorLabel) app.navigate(app.href(`/memory/${encodeURIComponent(result.successorLabel)}`));
      else app.rerender();
    }
  });
}

/** Rescope picker for a single memory (used on the memory detail page). */
export function openRescope(memory, app, options = {}) {
  const isGlobal = memory.scope.kind === "global";
  const projects = targetProjects(app, isGlobal ? null : memory.scope.projectId);
  const choice = { scope: isGlobal ? "project" : "global", projectId: "" };
  const reasonInput = h("input", { class: "input", type: "text", maxlength: "200", placeholder: "例如：其他项目也适用", "aria-label": "原因" });
  const form = h("div", { class: "stack" });
  const errorHost = h("div");
  let nextButton = null;

  const canProceed = () => (choice.scope === "global" ? !isGlobal : Boolean(choice.projectId));
  const syncNext = () => {
    if (nextButton) nextButton.disabled = !canProceed();
  };

  const draw = () => {
    mount(form,
      h("p", null, `${memory.label} 现在属于「${memory.scope.projectName}」。改作用域会新建一条记忆承接正文、来源和类别，原记忆归档并指向它。`),
      h("div", { class: "field" }, h("span", { class: "field__label" }, "移到"),
        segmented([
          { value: "global", label: "全局", disabled: isGlobal, title: isGlobal ? "这条记忆已经在全局里" : undefined },
          { value: "project", label: "项目" }
        ], choice.scope, (value) => {
          choice.scope = value;
          if (value === "project") choice.projectId = "";
          mount(errorHost);
          draw();
        }, "目标作用域")),
      choice.scope === "project"
        ? h("label", { class: "field" }, h("span", { class: "field__label" }, "项目"),
          projects.length
            ? select(projectOptions(projects), choice.projectId, (value) => {
              choice.projectId = value;
              mount(errorHost);
              syncNext();
            })
            : h("span", { class: "muted small" }, "没有其他已登记的项目。"))
        : null,
      h("label", { class: "field" }, h("span", { class: "field__label" }, "原因（可选）"), reasonInput),
      errorHost);
    syncNext();
  };

  const dialog = modal({
    title: `改作用域：${memory.label}`,
    body: form,
    actions: [
      { label: "取消" },
      {
        label: "下一步",
        variant: "primary",
        onClick: (close) => {
          if (!canProceed()) {
            mount(errorHost, errorBox(new Error("先选择目标项目。")));
            return;
          }
          close();
          confirmRescope(memory, app, {
            scope: choice.scope,
            ...(choice.scope === "project" ? { projectId: choice.projectId } : {}),
            ...(reasonInput.value.trim() ? { reason: reasonInput.value.trim() } : {})
          }, options);
        }
      }
    ]
  });
  nextButton = dialog.footer.lastElementChild;
  draw();
}

/**
 * Rescope picker for an echo pair in the 3D palace: choose which side (A / B) to move,
 * then pick Global or a Project (with no preselected project to prevent mis-moves into retired halls).
 * `entries` is `[{ label, title, hallName, isGlobal, projectId }]`.
 */
export function openPairRescope(entries, app, options = {}) {
  const valid = entries.filter(Boolean);
  if (!valid.length) return;
  const choice = { target: valid[0].label, scope: "project", projectId: "" };
  const reasonInput = h("input", { class: "input", type: "text", maxlength: "200", placeholder: "例如：放到更合适的厅", "aria-label": "原因" });
  const form = h("div", { class: "stack" });
  const errorHost = h("div");
  let nextButton = null;

  const selectedEntry = () => valid.find((entry) => entry.label === choice.target) ?? valid[0];
  const canProceed = () => {
    const entry = selectedEntry();
    if (!entry) return false;
    return choice.scope === "global" ? !entry.isGlobal : Boolean(choice.projectId);
  };
  const syncNext = () => {
    if (nextButton) nextButton.disabled = !canProceed();
  };

  const draw = () => {
    const entry = selectedEntry();
    const projects = targetProjects(app, entry.isGlobal ? null : entry.projectId);
    if (entry.isGlobal && choice.scope === "global") choice.scope = "project";
    mount(form,
      h("div", { class: "field" }, h("span", { class: "field__label" }, "移动哪条"),
        segmented(valid.map((item) => ({ value: item.label, label: `${item.label}（${item.hallName}）` })), choice.target, (value) => {
          choice.target = value;
          choice.scope = "project";
          choice.projectId = "";
          mount(errorHost);
          draw();
        }, "选择要移动的记忆")),
      h("div", { class: "preview-box p3d-preview" },
        h("div", { class: "p3d-preview__head" }, h("strong", null, entry.label), h("span", { class: "muted small" }, entry.hallName)),
        h("div", null, entry.title)),
      h("div", { class: "field" }, h("span", { class: "field__label" }, "移到"),
        segmented([
          { value: "global", label: "全局（正殿）", disabled: entry.isGlobal, title: entry.isGlobal ? "这条记忆已经在正殿里" : undefined },
          { value: "project", label: "项目" }
        ], choice.scope, (value) => {
          choice.scope = value;
          if (value === "project") choice.projectId = "";
          mount(errorHost);
          draw();
        }, "目标作用域")),
      choice.scope === "project"
        ? h("label", { class: "field" }, h("span", { class: "field__label" }, "项目"),
          projects.length
            ? select(projectOptions(projects), choice.projectId, (value) => {
              choice.projectId = value;
              mount(errorHost);
              syncNext();
            })
            : h("span", { class: "muted small" }, "没有其他已登记的项目。"))
        : null,
      h("label", { class: "field" }, h("span", { class: "field__label" }, "原因（可选）"), reasonInput),
      errorHost);
    syncNext();
  };

  const dialog = modal({
    title: "移动记忆到其他厅",
    body: form,
    actions: [
      { label: "取消" },
      {
        label: "下一步",
        variant: "primary",
        onClick: (close) => {
          if (!canProceed()) {
            mount(errorHost, errorBox(new Error("先选择目标作用域或项目。")));
            return;
          }
          const entry = selectedEntry();
          close();
          confirmRescope({ label: entry.label }, app, {
            scope: choice.scope,
            ...(choice.scope === "project" ? { projectId: choice.projectId } : {}),
            ...(reasonInput.value.trim() ? { reason: reasonInput.value.trim() } : {})
          }, {
            extraNotice: options.extraNotice ? (preview) => options.extraNotice(entry.label, preview) : undefined,
            onDone: (result) => {
              app.toast(`${entry.label} → ${result.successorLabel ?? "新记忆"}（${result.toName}）`, "ok");
              void app.refreshMeta?.();
              void app.refreshInbox?.();
              options.onDone?.(result, entry.label);
            }
          });
        }
      }
    ]
  });
  nextButton = dialog.footer.lastElementChild;
  draw();
}
