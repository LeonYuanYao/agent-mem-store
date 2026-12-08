// #/projects — every Project with Memories or recent injections: size, categories, injection rate, dreaming.

import { h } from "../lib/dom.js";
import { proportion } from "../lib/charts.js";
import { CATEGORY_LABELS, DREAM_STAGE_LABELS, categoryColor, categoryRank, date, label, num, pct } from "../lib/format.js";
import { chip, empty, figures, load, panel } from "../lib/ui.js";

/** `/Users/<name>/…` as `~/…`; the dashboard only runs on macOS. */
export function shortPath(path) {
  return String(path ?? "").replace(/^\/Users\/[^/]+(?=\/|$)/, "~");
}

/** A run's scheduled day: stored as `YYYY-MM-DD` (or an ISO instant in older rows). */
export function runDay(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value ?? "") ? value.replaceAll("-", "/") : date(value);
}

/** Chip for a dreaming run stage: completed, failed, or still running. */
export function stageChip(stage) {
  const text = label(DREAM_STAGE_LABELS, stage);
  if (stage === "completed") return chip(text, "ok");
  if (stage === "failed") return chip(text, "bad");
  return chip(`进行中 · ${text}`, "info");
}

/** Category parts in the fixed display order (the five, then legacy, then unreadable) so a category keeps its place and color everywhere. */
export function categoryParts(categories) {
  const present = Object.keys(categories).filter((category) => categories[category]);
  return present.sort((left, right) => categoryRank(left) - categoryRank(right)).map((category) => ({
    label: category === "unknown" ? "无法读取" : label(CATEGORY_LABELS, category),
    value: categories[category],
    color: categoryColor(category)
  }));
}

/** Injection rate as a percentage with a thin meter and the counts behind it. */
export function rateCell({ prompts, withInjection }) {
  if (!prompts) return h("span", { class: "muted" }, "—");
  const share = withInjection / prompts;
  return h("div", { class: "care-rate", title: `${num(prompts)} 次提问中 ${num(withInjection)} 次注入了记忆` },
    h("span", { class: "care-rate__value" }, pct(withInjection, prompts)),
    h("span", { class: "care-meter", "aria-hidden": "true" }, h("span", { class: "care-meter__fill", style: { width: `${Math.max(2, share * 100)}%` } })),
    h("span", { class: "care-rate__count" }, `${num(withInjection)}/${num(prompts)}`));
}

function projectRow(project, app) {
  const target = app.href(`/project/${encodeURIComponent(project.id)}`);
  const root = project.roots[0];
  const dream = project.lastDream;
  return h("tr", { dataset: { href: target }, onClick: (event) => {
    if (event.target.closest?.("a")) return;
    app.navigate(target);
  } },
  h("td", { class: "care-project" },
    h("a", { class: "care-project__name", href: target }, project.name),
    root ? h("span", { class: "care-project__root", title: root.path }, shortPath(root.path),
      project.roots.length > 1 ? h("span", { class: "care-project__more" }, ` 等 ${project.roots.length} 个目录`) : null) : null),
  h("td", { class: "num" }, project.counts.active ? num(project.counts.active) : h("span", { class: "muted" }, "0"),
    project.counts.archived ? h("span", { class: "care-sub" }, `归档 ${num(project.counts.archived)}`) : null),
  h("td", { class: "care-mix" }, project.counts.active
    ? proportion(categoryParts(project.categories))
    : h("span", { class: "muted small" }, "没有在用的记忆")),
  h("td", { class: "num" }, project.counts.human ? num(project.counts.human) : h("span", { class: "muted" }, "0")),
  h("td", null, rateCell(project.injections30d)),
  h("td", null, dream
    ? h("a", { class: "care-dream", href: app.href(`/dream/${encodeURIComponent(dream.runId)}`) }, stageChip(dream.stage), h("span", { class: "muted small" }, runDay(dream.scheduledFor)))
    : h("span", { class: "muted small" }, "还没有运行")),
  h("td", { class: "num" }, project.recentWork ? num(project.recentWork) : h("span", { class: "muted" }, "0")));
}

function table(projects, app) {
  return h("div", { class: "table-wrap" }, h("table", { class: "table care-projects" },
    h("thead", null, h("tr", null,
      h("th", null, "项目"),
      h("th", { class: "num" }, "在用记忆"),
      h("th", null, "类别构成"),
      h("th", { class: "num", title: "在用记忆里用户手写的条数" }, "手写"),
      h("th", { title: "近 30 天用户提问中注入了至少一条记忆的比例" }, "30 天注入率"),
      h("th", null, "最近一次 Dreaming"),
      h("th", { class: "num", title: "近期工作笔记：会话结束后留给下一个会话的进展摘要" }, "近期工作"))),
    h("tbody", null, projects.map((project) => projectRow(project, app)))));
}

export default async function render({ root, query, app }) {
  const all = query.get("all") === "1";
  app.setTitle("项目");
  const toggle = h("label", { class: "care-toggle" },
    h("input", { type: "checkbox", checked: all, onChange: (event) => {
      app.navigate(app.href("/projects", { all: event.target.checked ? "1" : "" }), { replace: true });
    } }),
    "显示全部项目");
  const body = h("div");
  const summary = h("div");
  root.append(summary, panel({ title: all ? "全部登记的项目" : "有记忆或近期有注入的项目", tools: toggle, body, flush: true }));
  await load(body, () => app.api.get("/api/projects", { all: all ? 1 : undefined }), (result) => {
    const { projects, total } = result;
    app.setTitle("项目", all ? `共 ${num(total)} 个登记项目` : `${num(projects.length)} 个，共 ${num(total)} 个登记项目`);
    const totals = projects.reduce((sum, project) => ({
      active: sum.active + project.counts.active,
      human: sum.human + project.counts.human,
      prompts: sum.prompts + project.injections30d.prompts,
      injected: sum.injected + project.injections30d.withInjection
    }), { active: 0, human: 0, prompts: 0, injected: 0 });
    summary.replaceChildren(figures([
      { value: num(projects.filter((project) => project.counts.active > 0).length), label: "个项目有在用记忆" },
      { value: num(totals.active), label: "条在用记忆", href: app.href("/memories", { scope: "project" }) },
      { value: num(totals.human), label: "条手写", href: app.href("/memories", { scope: "project", authority: "human_authored" }) },
      { value: num(totals.prompts), label: "次提问（近 30 天）" },
      { value: pct(totals.injected, totals.prompts), label: "的提问注入了记忆" }
    ]));
    if (!projects.length) {
      return all
        ? empty("还没有登记的项目", "在某个目录里用 Claude Code 或 Codex 开一个会话，MemStore 会把它登记为项目。")
        : empty("还没有项目积累记忆", "项目在会话里积累记忆、或近 30 天有过注入后会出现在这里。勾选“显示全部项目”可查看所有登记的项目。");
    }
    const note = all ? null : h("p", { class: "care-note" },
      `另有 ${num(total - projects.length)} 个登记项目没有记忆、近 30 天也没有注入，多是评测时临时建的工作目录。`);
    return [table(projects, app), note];
  });
}
