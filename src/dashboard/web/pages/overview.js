// 总览: the palace at a glance — the floor plan as the hero, then a few quiet figures and charts.

import { h } from "../lib/dom.js";
import { bars, hbars, legend } from "../lib/charts.js";
import { floorplan, floorplanCategories } from "../lib/floorplan.js";
import { CATEGORY_LABELS, ago, categoryColor, dateTime, label, num, pct, shortDate } from "../lib/format.js";
import { empty, figures, load, memoryList, panel } from "../lib/ui.js";

const HERO_HEIGHT = (width) => Math.round(Math.min(340, Math.max(300, width * 0.27)));

function heroSentence(rooms) {
  const total = rooms.reduce((sum, room) => sum + room.total, 0);
  const human = rooms.reduce((sum, room) => sum + room.human, 0);
  return `宫殿里有 ${num(total)} 条在用的记忆，分布在 ${num(rooms.length)} 个厅里；其中 ${num(human)} 条是你亲手写下的。`;
}

function planKey(rooms) {
  return h("div", { class: "palace-key" },
    legend(floorplanCategories(rooms).map((item) => ({ label: item.label, color: item.color }))),
    h("span", { class: "palace-key__item" }, h("span", { class: "palace-key__seal", "aria-hidden": "true" }), "用户手写"),
    h("span", { class: "palace-key__item" }, h("span", { class: "palace-key__tile", "aria-hidden": "true" }), "一格是一条记忆"));
}

function hero(app, result) {
  const rooms = result.rooms;
  if (!rooms.length) {
    return panel({
      body: empty("宫殿还是空的", "写下第一条记忆，或者等 Dreaming 夜里从你的会话里提炼。",
        h("a", { class: "btn btn--primary", href: app.href("/remember") }, "新建记忆"))
    });
  }
  return h("section", { class: "palace-hero", "aria-label": "宫殿平面图" },
    h("div", { class: "palace-hero__head" },
      h("p", { class: "palace-hero__sentence" }, heroSentence(rooms)),
      h("a", { class: "palace-hero__link", href: app.href("/map") }, "打开宫殿地图")),
    floorplan(rooms, { compact: true, height: HERO_HEIGHT }),
    planKey(rooms));
}

function figureRow(app, overview) {
  const { counts, injections } = overview;
  return h("div", { class: "palace-figures" }, figures([
    { value: num(counts.archived), label: "条已归档", href: app.href("/memories", { lifecycle: "archived" }) },
    { value: num(counts.private), label: "条私密", href: app.href("/memories", { sensitivity: "private" }) },
    { value: num(counts.reviewDue), label: "条待复核", href: app.href("/memories", { validity: "review_due" }) },
    { value: num(counts.projects), label: "个项目有记忆", href: app.href("/projects") },
    { value: injections.totals.rate === null ? "—" : pct(injections.totals.withInjection, injections.totals.prompts), label: "的提问注入了记忆（近 30 天）", href: app.href("/injections") }
  ]));
}

function injectionPanel(app, injections) {
  const days = injections.days;
  const { prompts, withInjection } = injections.totals;
  const series = [
    { label: "有注入", color: "var(--azurite)", values: days.map((day) => day.withInjection) },
    { label: "无注入", color: "var(--line-strong)", values: days.map((day) => day.prompts - day.withInjection) }
  ];
  return panel({
    title: "近 30 天的注入",
    hint: prompts ? `${num(prompts)} 次提问，${pct(withInjection, prompts)} 注入了记忆` : "近 30 天没有提问记录",
    tools: legend(series),
    body: prompts || days.some((day) => day.sessionStarts)
      ? bars({
        labels: days.map((day) => day.day),
        series,
        height: 200,
        onClick: () => app.navigate(app.href("/injections")),
        tooltip: (index) => {
          const day = days[index];
          return [
            h("div", { class: "tooltip__title" }, shortDate(day.day)),
            h("div", null, `提问 ${num(day.prompts)} 次，有注入 ${num(day.withInjection)} 次（${pct(day.withInjection, day.prompts)}）`),
            h("div", null, `会话开场 ${num(day.sessionStarts)} 次，共注入 ${num(day.injectedItems)} 条记忆`),
            h("div", { class: "muted" }, "点击查看注入记录")
          ];
        }
      })
      : empty("近 30 天没有注入记录", "Agent 在提问或开场时自动检索后，这里会按天显示。")
  });
}

function growthPanel(growth) {
  const created = growth.reduce((sum, week) => sum + week.human + week.agent, 0);
  const archived = growth.reduce((sum, week) => sum + week.archived, 0);
  const series = [
    { label: "用户手写", color: "var(--cinnabar)", values: growth.map((week) => week.human) },
    { label: "Agent 提炼", color: "var(--azurite)", values: growth.map((week) => week.agent) }
  ];
  return panel({
    title: "记忆增长",
    hint: `近 26 周新增 ${num(created)} 条，归档 ${num(archived)} 条`,
    tools: legend(series),
    body: bars({
      labels: growth.map((week) => week.week),
      series,
      height: 200,
      tooltip: (index) => {
        const week = growth[index];
        return [
          h("div", { class: "tooltip__title" }, `${shortDate(week.week)} 起的一周`),
          h("div", null, `用户手写 ${num(week.human)} 条，Agent 提炼 ${num(week.agent)} 条`),
          h("div", null, `归档 ${num(week.archived)} 条`)
        ];
      }
    })
  });
}

function categoryPanel(app, categories) {
  const present = categories.filter((item) => item.active > 0);
  const missing = categories.filter((item) => item.active === 0).map((item) => label(CATEGORY_LABELS, item.category));
  return panel({
    title: "类别分布",
    hint: "在用记忆按主类别",
    body: [
      present.length
        ? hbars(present.map((item) => ({
          label: label(CATEGORY_LABELS, item.category),
          value: item.active,
          color: categoryColor(item.category),
          href: app.href("/memories", { category: item.category })
        })))
        : empty("还没有在用的记忆", "写下第一条后，这里按类别统计。"),
      missing.length && present.length ? h("p", { class: "muted small palace-categories__missing" }, `还没有：${missing.join("、")}`) : null
    ]
  });
}

/** Runs that found nothing to write stop before the apply stage and report no counts: that is zero. */
function nightCounts(night) {
  return { created: night.created ?? 0, updated: night.updated ?? 0 };
}

function dreamingSentence(night) {
  const parts = [`${shortDate(night.day)} 凌晨整理了 ${num(night.runs)} 个项目`];
  if (night.failed) parts.push(`其中 ${num(night.failed)} 个失败`);
  else if (night.running) parts.push(`还有 ${num(night.running)} 个在进行`);
  else parts.push("全部完成");
  const { created, updated } = nightCounts(night);
  parts.push(created + updated ? `新写入 ${num(created)} 条记忆，修订 ${num(updated)} 条` : "没有新的或修订的记忆");
  return `${parts.join("，")}。`;
}

function dreamingPanel(app, dreaming) {
  const night = dreaming.lastNight;
  const body = night
    ? h("div", { class: "stack" },
      h("p", { class: "palace-dream__sentence" }, dreamingSentence(night)),
      figures([
        { value: num(night.sessions), label: "个会话被读过" },
        { value: num(nightCounts(night).created), label: "条新写入" },
        { value: num(nightCounts(night).updated), label: "条修订" },
        { value: num(night.failed), label: "个失败" }
      ]),
      h("p", { class: "muted small" },
        dreaming.lastCompletedAt ? `上次完成于 ${ago(dreaming.lastCompletedAt)}（${dateTime(dreaming.lastCompletedAt)}），累计 ${num(dreaming.totalRuns)} 次运行。` : `累计 ${num(dreaming.totalRuns)} 次运行。`))
    : empty("还没有夜间整理", "Dreaming 每晚读当天的会话并提炼记忆。到系统状态页确认它已启用。",
      h("a", { class: "btn btn--small", href: app.href("/system") }, "查看系统状态"));
  return panel({
    title: "昨夜的 Dreaming",
    tools: h("a", { class: "small", href: app.href("/dreams") }, "全部运行"),
    body
  });
}

function listPanel(title, hint, memories, options) {
  return panel({ title, hint, flush: true, body: memoryList(memories, options) });
}

export default async function render({ root, app }) {
  app.setTitle("总览", "");
  const heroHost = h("div");
  const restHost = h("div", { class: "stack palace-overview" });
  root.append(heroHost, restHost);

  const heroLoad = load(heroHost, () => app.api.get("/api/map/floorplan"), (result) => hero(app, result));
  const restLoad = load(restHost, () => app.api.get("/api/overview"), (overview) => [
    figureRow(app, overview),
    h("div", { class: "grid grid--2" }, injectionPanel(app, overview.injections), growthPanel(overview.growth)),
    h("div", { class: "grid grid--2" }, categoryPanel(app, overview.categories), dreamingPanel(app, overview.dreaming)),
    h("div", { class: "grid grid--2" },
      listPanel("最常被注入", "按自动注入次数", overview.topInjected, {
        emptyTitle: "还没有记忆被自动注入",
        emptyText: "Agent 提问或开场时用到的记忆会出现在这里。"
      }),
      listPanel("最近新增", "按创建时间", overview.recent, { emptyTitle: "还没有记忆", emptyText: "到「新建记忆」写下第一条。" }))
  ]);
  await Promise.all([heroLoad, restLoad]);
}
