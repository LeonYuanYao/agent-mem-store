// #/project/:id — one Project: its directories, Memories by category, injections, recent work and dreaming runs.

import { h, mount } from "../lib/dom.js";
import { bars, hbars, legend } from "../lib/charts.js";
import { CATEGORY_LABELS, ago, categoryColor, date, dateTime, label, num, pct, shortDate } from "../lib/format.js";
import { markdown } from "../lib/markdown.js";
import { button, chip, empty, errorBox, figures, keyValues, loading, memoryList, panel } from "../lib/ui.js";
import { runDay, shortPath, stageChip } from "./projects.js";

const AGENT_LABELS = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity", agy: "Antigravity" };

function rootsList(roots) {
  if (!roots.length) return h("span", { class: "muted" }, "没有登记目录");
  return h("ul", { class: "care-roots" }, roots.map((root) => h("li", null,
    h("span", { class: "care-path", title: root.path }, shortPath(root.path)),
    // A root's last_used_at only changes when it is registered again, so it is not shown as recent use.
    h("span", { class: "muted small" }, root.kind === "git" ? "Git 仓库" : "普通目录"))));
}

/** "12/7 03:01" — compact time of day for dense rows. */
function shortTime(iso) {
  const value = new Date(iso);
  if (Number.isNaN(value.getTime())) return String(iso ?? "");
  return `${shortDate(iso)} ${String(value.getHours()).padStart(2, "0")}:${String(value.getMinutes()).padStart(2, "0")}`;
}

function categoryPanel(project, app) {
  const memoriesHref = (extra) => app.href("/memories", { project: project.id, ...extra });
  if (!project.topCategories.length) {
    return panel({ title: "按类别", body: empty("还没有在用的记忆", "这个项目的会话经 Dreaming 整理后，记忆会按类别出现在这里。") });
  }
  return panel({
    title: "按类别",
    hint: `${num(project.counts.active)} 条在用`,
    className: "care-cats",
    body: hbars(project.topCategories.map((entry) => ({
      label: entry.category === "unknown" ? "无法读取" : label(CATEGORY_LABELS, entry.category),
      value: entry.count,
      color: categoryColor(entry.category),
      href: entry.category === "unknown" ? undefined : memoriesHref({ category: entry.category })
    })))
  });
}

function injectionPanel(project) {
  const { prompts, withInjection } = project.injections30d;
  if (!prompts) {
    return panel({ title: "近 30 天的提问与注入", body: empty("近 30 天没有提问记录", "在这个项目里提问时，MemStore 会挑选相关记忆注入；每次的结果记在注入记录里。") });
  }
  const injected = project.injections.map((day) => day.withInjection);
  const without = project.injections.map((day) => day.prompts - day.withInjection);
  const series = [
    { label: "注入了记忆", color: "var(--azurite)", values: injected },
    { label: "没有注入", color: "var(--line-strong)", values: without }
  ];
  return panel({
    title: "近 30 天的提问与注入",
    hint: `${num(prompts)} 次提问，${pct(withInjection, prompts)} 注入了记忆`,
    body: h("div", { class: "stack" },
      legend(series.map((item) => ({ label: item.label, color: item.color }))),
      bars({
        labels: project.injections.map((day) => day.day),
        series,
        height: 180,
        tooltip: (index) => {
          const day = project.injections[index];
          return [
            h("div", { class: "tooltip__title" }, date(`${day.day}T00:00:00`)),
            h("div", null, `提问 ${num(day.prompts)} 次`),
            h("div", null, `注入了记忆 ${num(day.withInjection)} 次${day.prompts ? `（${pct(day.withInjection, day.prompts)}）` : ""}`)
          ];
        }
      }))
  });
}

function recentWorkPanel(project) {
  if (!project.recentWork.length) {
    return panel({ title: "近期工作", body: empty("没有近期工作笔记", "会话停下一段时间后，MemStore 会写一段进展摘要，留给下一个会话开场时参考；笔记保留 7 天。") });
  }
  return panel({
    title: "近期工作",
    hint: "会话结束后留给下一个会话的进展摘要，保留 7 天",
    body: timeline(project.recentWork),
    className: "care-timeline-panel"
  });
}

const timelineInitial = 6;

/** The newest notes first; older ones behind a button so the page stays scannable. */
function timeline(notes) {
  const list = h("ol", { class: "care-timeline" }, notes.map((note, index) => h("li", { class: "care-timeline__item", hidden: index >= timelineInitial },
      h("div", { class: "care-timeline__meta" },
        chip(AGENT_LABELS[note.agent] ?? note.agent),
        h("time", { datetime: note.throughEventAt, title: dateTime(note.throughEventAt) }, dateTime(note.throughEventAt)),
        h("span", { class: "muted" }, ago(note.throughEventAt))),
      markdown(note.summary, "prose care-timeline__text"))));
  if (notes.length <= timelineInitial) return list;
  const more = button(`显示更早的 ${notes.length - timelineInitial} 条`, () => {
    for (const item of list.children) item.hidden = false;
    more.remove();
  }, { small: true, variant: "ghost" });
  return h("div", { class: "stack" }, list, more);
}

function dreamsPanel(project, app) {
  if (!project.dreams.length) {
    return panel({ title: "Dreaming 运行", body: empty("还没有 Dreaming 运行", "夜间 Dreaming 开启后，每晚会整理这个项目当天的会话。") });
  }
  return panel({
    title: "Dreaming 运行",
    hint: `最近 ${project.dreams.length} 次`,
    tools: h("a", { class: "small", href: app.href("/dreams") }, "全部运行"),
    flush: true,
    body: h("div", { class: "care-runs" }, project.dreams.map((run) => h("a", { class: "care-run", href: app.href(`/dream/${encodeURIComponent(run.runId)}`) },
      h("span", { class: "care-run__date" }, runDay(run.scheduledFor)),
      stageChip(run.stage),
      h("span", { class: "care-run__note" }, run.error
        ? h("span", { class: "care-run__error" }, run.error)
        : run.completedAt ? h("span", { class: "muted", title: dateTime(run.completedAt) }, `${shortTime(run.completedAt)} 完成`) : h("span", { class: "muted" }, "尚未完成")))))
  });
}

function view(project, app) {
  const allHref = app.href("/memories", { project: project.id });
  app.setTitle(project.name, project.roots[0] ? shortPath(project.roots[0].path) : "");
  const header = panel({
    body: h("div", { class: "care-header" },
      figures([
        { value: num(project.counts.active), label: "条在用记忆", href: allHref },
        { value: num(project.counts.human), label: "条手写", href: app.href("/memories", { project: project.id, authority: "human_authored" }) },
        { value: num(project.counts.agent), label: "条 Agent 提炼", href: app.href("/memories", { project: project.id, authority: "agent_derived" }) },
        { value: num(project.counts.archived), label: "条已归档", href: app.href("/memories", { project: project.id, lifecycle: "archived" }) },
        { value: project.injections30d.prompts ? pct(project.injections30d.withInjection, project.injections30d.prompts) : "—", label: "近 30 天提问注入率" }
      ]),
      keyValues([
        ["目录", rootsList(project.roots)],
        ["登记于", dateTime(project.createdAt)],
        ["最近使用", ago(project.lastUsedAt) === date(project.lastUsedAt) ? dateTime(project.lastUsedAt) : `${dateTime(project.lastUsedAt)}（${ago(project.lastUsedAt)}）`],
        ["项目 ID", h("span", { class: "care-path" }, project.id)]
      ]))
  });
  const memoryTools = h("a", { class: "small", href: allHref }, `查看全部 ${num(project.counts.active)} 条`);
  return [
    header,
    h("div", { class: "grid grid--2" }, categoryPanel(project, app), injectionPanel(project)),
    h("div", { class: "grid grid--2" },
      panel({ title: "最常注入的记忆", hint: "自动注入次数，按保留的注入记录统计", tools: memoryTools, flush: true,
        body: memoryList(project.topMemories, { emptyTitle: "还没有被注入过的记忆", emptyText: "提问时被选中注入的记忆会出现在这里。" }) }),
      panel({ title: "最新的记忆", tools: memoryTools.cloneNode(true), flush: true,
        body: memoryList(project.newestMemories, { emptyTitle: "还没有在用的记忆", emptyText: "在会话里说“记住……”，或等夜间 Dreaming 整理会话。" }) })),
    h("div", { class: "grid grid--side" }, recentWorkPanel(project), dreamsPanel(project, app))
  ];
}

export default async function render({ root, params, app }) {
  app.setTitle("项目");
  mount(root, loading());
  let project;
  try {
    project = await app.api.get(`/api/projects/${encodeURIComponent(params.id)}`);
  } catch (error) {
    // An unregistered Project gets a way back instead of a retry button.
    mount(root, error.status === 404
      ? panel({ body: empty("找不到这个项目", "它可能已被合并或移除。回到项目列表重新选择。",
        h("a", { class: "btn", href: app.href("/projects") }, "回到项目列表")) })
      : errorBox(error, () => app.rerender()));
    return;
  }
  mount(root, view(project, app));
}
