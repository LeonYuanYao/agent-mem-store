// One memory: body, metadata, semantic contract, injection history, revisions,
// provenance and similar memories, with archive / restore, rescope and recategorize actions.

import { h, mount } from "../lib/dom.js";
import { markdown } from "../lib/markdown.js";
import { bars, legend } from "../lib/charts.js";
import {
  authorityMark, button, categoryChip, categoryPicker, chip, confirmAction, copyText, empty, errorBox, icon, keyValues,
  lifecycleChip, loading, memoryRow, modal, panel, safetyChip, scopeChip, segmented, select
} from "../lib/ui.js";
import {
  AUTHORITY_LABELS, BAND_LABELS, CALLER_LABELS, CATEGORY_LABELS, KNOWLEDGE_CATEGORIES, ORIGIN_LABELS, READ_OPERATION_LABELS,
  SAFETY_TAG, SENSITIVITY_LABELS, STARTUP_LABELS, VALIDITY_LABELS, ago, clip, date, dateTime, label, num
} from "../lib/format.js";

const CALLER_COLORS = { user_prompt: "var(--azurite)", session_start: "var(--malachite)", explicit: "var(--ochre)", read: "var(--ink-3)" };
const OMISSION_LABELS = {
  weak_relevance: "相关度不足",
  jev_below_threshold: "判定为不相关",
  already_present: "已在上下文中",
  post_soft_ineligible: "预算收紧后未入选",
  item_limit: "条数已满",
  budget_or_item_limit: "预算或条数已满",
  representation_unavailable: "缺少可注入的文本",
  deadline_budget: "超时未入选"
};
const PROVENANCE_PREFIXES = {
  operation: "操作",
  source: "写入方式",
  lifecycle: "生命周期",
  quality: "质量修订",
  fixture: "测试数据"
};
const NEIGHBOR_REASONS = {
  no_index: "检索索引还没建好，暂时算不出相似记忆。",
  not_indexed: "这条记忆还没进入检索索引，下次索引重建后就能看到相似记忆。",
  not_active: "只有在用的记忆参与相似度计算。",
  index_unreadable: "检索索引文件读不出来，稍后再试。"
};

function memoryPath(reference) {
  return `/api/memories/${encodeURIComponent(reference)}`;
}

function hasSafety(memory) {
  return (memory.importance ?? []).includes(SAFETY_TAG);
}

function memoryLink(app, link) {
  if (!link) return "—";
  if (!link.catalogued) return h("span", { class: "mono small", title: "不在目录中" }, link.id);
  return h("a", { href: app.href(`/memory/${encodeURIComponent(link.label)}`) },
    h("span", { class: "ref" }, link.label), link.title ? ` ${link.title}` : "",
    link.lifecycle && link.lifecycle !== "active" ? h("span", { class: "muted small" }, `（${link.lifecycle === "archived" ? "已归档" : "已清除"}）`) : null);
}

function textList(items) {
  return h("ul", { class: "mdet-list" }, items.map((item) => h("li", null, item)));
}

function contractSection(title, items) {
  if (!items?.length) return null;
  return h("div", { class: "mdet-contract" }, h("h3", { class: "mdet-subhead" }, title), textList(items));
}

/** How an archive happened and the user-facing reason, from `lifecycle_details.reason`. */
function archiveReason(reason) {
  const text = (value) => (value === "user_request" || value === "" ? null : value);
  if (!reason) return { how: "归档", why: null };
  if (reason.startsWith("manual:")) return { how: "手动归档", why: text(reason.slice(7)) };
  if (reason.startsWith("rescoped:")) return { how: "改作用域时归档", why: text(reason.slice(9)) };
  if (reason.startsWith("merged:")) return { how: "合并时归档", why: "和同一话题的几条一起并成了一条新记忆" };
  if (reason.startsWith("merge_undone:")) return { how: "撤销合并时归档", why: "合并被撤销，原来的几条已恢复" };
  if (reason === "explicit_human_successor") return { how: "归档", why: "被用户写的新版本取代" };
  if (reason === "superseded") return { how: "归档", why: "被更新的记忆取代" };
  return { how: "归档", why: reason };
}

/** Letters and digits only, to tell whether two texts say the same thing in different layout. */
function gist(text) {
  return String(text ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** The heading: the applicability summary, else the identity label, else the first line of the text. */
function headingOf(memory) {
  if (memory.title) return { text: memory.title, derived: false };
  const identity = memory.representations?.identity?.text;
  if (identity) return { text: identity, derived: false };
  const firstLine = String(memory.text || memory.body || "").split("\n").map((line) => line.replace(/^[#>*\-\s]+/, "").trim()).find(Boolean);
  return firstLine ? { text: clip(firstLine, 60), derived: true } : { text: "（无摘要）", derived: true };
}

export default async function render({ root, params, app }) {
  const reference = params.ref;
  app.setTitle("记忆", reference);
  let memory;
  try {
    memory = await app.api.get(memoryPath(reference));
  } catch (error) {
    if (error.code === "memory_not_found") {
      root.append(panel({ body: empty(`找不到 ${reference}`, "它可能从未存在，或者编号写错了。到记忆库里按文字查找。",
        h("a", { class: "btn btn--small", href: app.href("/memories", { q: reference.replace(/^M:/, "") }) }, "去记忆库")) }));
      return undefined;
    }
    root.append(errorBox(error, () => app.rerender()));
    return undefined;
  }
  app.setTitle("记忆", `${memory.label} · ${memory.scope.projectName}`);

  mount(root,
    header(memory, app),
    memory.lifecycle !== "active" ? lifecycleNotice(memory, app) : null,
    h("div", { class: "grid grid--side mdet-grid" },
      h("div", { class: "stack mdet-main" },
        bodyPanel(memory),
        contractPanel(memory),
        injectionPanel(memory, app),
        revisionPanel(memory, app),
        provenancePanel(memory, app),
        neighborPanel(memory)),
      h("div", { class: "stack mdet-side" },
        factsPanel(memory, app),
        relationsPanel(memory, app))));
  return undefined;
}

// ---------- Header and lifecycle ----------

function header(memory, app) {
  const heading = headingOf(memory);
  const actions = [
    button("复制引用", () => copyText(memory.label), { small: true, iconName: "copy", variant: "ghost", title: `复制 ${memory.label}` }),
    memory.obsidianUrl
      ? h("a", { class: "btn btn--small btn--ghost", href: memory.obsidianUrl, title: "用 Obsidian 打开这条记忆的文件" }, icon("external", "btn__icon"), "在 Obsidian 中打开")
      : null,
    memory.lifecycle === "active" ? button("改作用域", () => openRescope(memory, app), { small: true, iconName: "move" }) : null,
    memory.lifecycle === "active" ? button("改类别", () => openRecategorize(memory, app), { small: true, iconName: "tag" }) : null,
    memory.lifecycle === "active"
      ? button("归档", () => openLifecycle(memory, app, "archive"), { small: true, iconName: "archive", variant: "danger" })
      : null
  ];
  return h("section", { class: "panel mdet-head" },
    h("div", { class: "mdet-head__main" },
      h("div", { class: "mdet-head__title" },
        authorityMark(memory.authority),
        h("span", { class: "ref mdet-head__ref" }, memory.label),
        h("h2", { class: ["mdet-head__text", heading.derived && "mdet-head__text--derived"], title: heading.derived ? "没有摘要，取自正文第一行" : undefined }, heading.text)),
      h("div", { class: "memrow__meta" },
        scopeChip(memory.scope),
        categoryChip(memory.category),
        hasSafety(memory) ? safetyChip() : null,
        h("span", { class: "chip" }, label(AUTHORITY_LABELS, memory.authority)),
        lifecycleChip(memory.lifecycle),
        memory.sensitivity === "private" ? chip("私密", "private") : null,
        memory.validity === "review_due" ? chip("待复核", "warn") : null,
        memory.validity === "invalid" ? chip("失效", "bad") : null,
        memory.startup && memory.startup !== "auto" ? chip(label(STARTUP_LABELS, memory.startup), "info") : null,
        memory.parseError ? chip("文件无法解析", "bad") : null,
        h("span", { class: "small muted", title: memory.revisedAt }, `修订于 ${ago(memory.revisedAt)}`))),
    h("div", { class: "mdet-head__actions" }, actions));
}

function lifecycleNotice(memory, app) {
  if (memory.lifecycle === "tombstone") {
    return h("div", { class: "mdet-notice" }, h("strong", null, "正文已清除。"), " 这条记忆只保留了身份和元数据。");
  }
  const details = memory.lifecycleDetails ?? {};
  const archived = archiveReason(details.reason ?? memory.archiveReason);
  return h("div", { class: "mdet-notice" },
    h("div", { class: "stack mdet-notice__text" },
      h("span", null, h("strong", null, `已于 ${date(details.archivedAt ?? memory.archivedAt)} ${archived.how}`), archived.why ? `。原因：${archived.why}` : "。"),
      memory.successor ? h("span", null, "它的内容现在由 ", memoryLink(app, memory.successor), " 承接。") : null,
      details.purgeAfter ? h("span", { class: "muted small" }, `不再被注入或检索；正文保留到 ${date(details.purgeAfter)}，在那之前可以恢复。`) : h("span", { class: "muted small" }, "不再被注入或检索，可以随时恢复。")),
    button("恢复", () => openLifecycle(memory, app, "restore"), { small: true, iconName: "restore", variant: "primary" }));
}

// ---------- Panels ----------

function bodyPanel(memory) {
  if (memory.body === null || memory.body === undefined) {
    return panel({ title: "正文", body: empty(memory.parseError ? "文件无法解析" : "正文已清除", memory.parseError ?? undefined) });
  }
  const prose = markdown(memory.body, "prose mdet-body");
  if (memory.sensitivity !== "private") return panel({ title: "正文", body: prose });
  const veil = h("div", {
    class: "mdet-private blurred", title: "私密记忆，点击显示", role: "button", tabindex: "0",
    onClick: () => { veil.classList.remove("blurred"); veil.removeAttribute("role"); hint.remove(); },
    onKeydown: (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); veil.click(); } }
  }, prose);
  const hint = h("span", { class: "panel__hint" }, "私密记忆，点击正文显示");
  return h("section", { class: "panel" },
    h("header", { class: "panel__head" }, h("h2", { class: "panel__title" }, "正文"), hint),
    h("div", { class: "panel__body" }, veil));
}

function contractPanel(memory) {
  const contract = memory.semanticContract;
  const conditions = [...new Set([...(memory.applicabilityConditions ?? []), ...(contract?.conditions ?? [])])];
  const reps = memory.representations;
  const bodyGist = gist(memory.body);
  const claims = (contract?.claims ?? []).filter((claim) => gist(claim) !== bodyGist);
  const sections = [
    contractSection("要点", claims),
    contractSection("适用条件", conditions),
    contract ? contractSection("不适用的情况", contract.exclusions) : null,
    contract ? contractSection("必须保留的否定", contract.preservedNegations) : null
  ].filter(Boolean);
  const representation = (title, value) => value && value.text
    ? h("div", { class: "mdet-rep" },
      h("div", { class: "mdet-rep__head" },
        h("span", { class: "mdet-subhead" }, title),
        h("span", { class: "muted small" }, `${num(value.tokens)} tokens${value.validated ? "" : " · 未校验"}${gist(value.text) === bodyGist ? " · 与正文相同" : ""}`)),
      gist(value.text) === bodyGist ? null : h("p", { class: "mdet-rep__text" }, value.text))
    : null;
  const reps_ = reps ? [
    representation("精简版（默认注入）", reps.compact),
    reps.standard && reps.standard.text !== reps.compact?.text ? representation("标准版", reps.standard) : null,
    representation("身份标签", reps.identity)
  ].filter(Boolean) : [];
  if (!sections.length && !reps_.length) return null;
  return panel({
    title: "语义要点",
    hint: "Agent 读到的结构化内容",
    body: h("div", { class: "stack mdet-contracts" },
      sections.length ? h("div", { class: "mdet-contract-grid" }, sections) : null,
      reps_.length ? h("div", { class: "stack mdet-reps" }, h("h3", { class: "mdet-subhead" }, "注入时用的文本"), reps_) : null)
  });
}

function injectionPanel(memory, app) {
  const history = memory.injections ?? {};
  const daily = history.daily ?? [];
  const recent = history.recent ?? [];
  const total = (history.selected ?? 0) + (history.omitted ?? 0);
  const automatic = memory.injections?.count ?? 0;
  const chartHost = h("div", { class: "mdet-chart" });
  const anyDaily = daily.some((day) => day.selected > 0);
  if (anyDaily) {
    const kinds = ["user_prompt", "session_start", "explicit", "read"].filter((kind) => daily.some((day) => (day.byCaller?.[kind] ?? 0) > 0));
    mount(chartHost,
      h("div", { class: "row mdet-chart__head" },
        h("span", { class: "small muted" }, "近 30 天每天被选中的次数"),
        h("span", { class: "spacer" }),
        legend(kinds.map((kind) => ({ label: label(CALLER_LABELS, kind), color: CALLER_COLORS[kind] })))),
      bars({
        labels: daily.map((day) => day.day),
        series: kinds.map((kind) => ({ label: label(CALLER_LABELS, kind), color: CALLER_COLORS[kind], values: daily.map((day) => day.byCaller?.[kind] ?? 0) })),
        height: 132,
        formatY: (value) => (Number.isInteger(value) ? String(value) : "")
      }));
  } else {
    mount(chartHost, h("p", { class: "muted small" }, "近 30 天没有被选中注入。"));
  }
  const showAll = { value: false };
  const tableHost = h("div", { class: "table-wrap" });
  const renderTable = () => {
    const rows = showAll.value ? recent : recent.slice(0, 8);
    mount(tableHost, h("table", { class: "table mdet-table" },
      h("thead", null, h("tr", null, ["时间", "方式", "查询", "结果", "相关度", "排名"].map((text, index) => h("th", { class: index === 5 ? "num" : undefined }, text)))),
      h("tbody", null, rows.map((item) => {
        const target = app.href(`/injection/${encodeURIComponent(item.receiptId)}`);
        return h("tr", { "data-href": target, onClick: (event) => { if (!(event.target instanceof HTMLElement && event.target.closest("a"))) app.navigate(target); } },
          h("td", { class: "nowrap" }, h("a", { href: target, title: dateTime(item.createdAt) }, dateTime(item.createdAt))),
          h("td", { class: "nowrap" }, label(CALLER_LABELS, item.callerKind)),
          h("td", { class: "mdet-query" }, item.callerKind === "read"
            ? h("span", { class: "muted" }, `按编号读取${READ_OPERATION_LABELS[item.query] ?? ""}`)
            : item.query ? clip(item.query, 80) : h("span", { class: "muted" }, "（无查询）")),
          h("td", { class: "nowrap" }, item.outcome === "selected"
            ? chip(item.callerKind === "read" ? "已读取" : "选中", "ok")
            : h("span", { class: "muted small", title: item.omissionReason ?? "" }, `未选：${label(OMISSION_LABELS, item.omissionReason)}`)),
          // A read ranks nothing; its band and rank are placeholders.
          h("td", { class: "nowrap" }, item.callerKind === "read" ? "—" : label(BAND_LABELS, item.band)),
          h("td", { class: "num" }, item.callerKind === "read" ? "—" : String((item.rank ?? 0) + 1)));
      }))));
  };
  if (recent.length) renderTable();
  const more = recent.length > 8
    ? button(`显示最近 ${recent.length} 条`, (event) => {
      showAll.value = !showAll.value;
      event.currentTarget.lastChild.textContent = showAll.value ? "收起" : `显示最近 ${recent.length} 条`;
      renderTable();
    }, { small: true, variant: "ghost" })
    : null;
  return panel({
    title: "注入历史",
    hint: "Runtime 仍保留的检索记录",
    body: h("div", { class: "stack" },
      h("p", { class: "mdet-figures" },
        h("strong", null, `被选中 ${num(history.selected ?? 0)} 次`),
        h("span", { class: "muted" }, ` · 自动注入 ${num(automatic)} 次 · 未选中 ${num(history.omitted ?? 0)} 次`),
        memory.injections?.lastAt ? h("span", { class: "muted" }, ` · 最近一次自动注入 ${ago(memory.injections.lastAt)}`) : null),
      total ? [chartHost, tableHost, more] : h("p", { class: "muted small" }, "Runtime 保留的检索记录里还没有提到这条记忆。"))
  });
}

function revisionPanel(memory, app) {
  const revisions = memory.revisions ?? [];
  if (!revisions.length) return null;
  return panel({
    title: "修订历史",
    hint: `${revisions.length} 个修订`,
    flush: true,
    body: h("div", { class: "table-wrap" }, h("table", { class: "table" },
      h("thead", null, h("tr", null, h("th", null, "时间"), h("th", null, "修订"), h("th", null, ""))),
      h("tbody", null, revisions.map((revision) => h("tr", {
        "data-href": "revision",
        onClick: () => openRevision(memory, revision, app)
      },
      h("td", { class: "nowrap" }, dateTime(revision.createdAt)),
      h("td", null, h("span", { class: "mono small", title: revision.revisionId }, clip(revision.revisionId, 22)),
        revision.current ? h("span", { class: "mdet-gap" }, chip("当前", "info")) : null),
      h("td", { class: "num" }, button(revision.current ? "查看" : "查看旧版", (event) => {
        event.stopPropagation();
        openRevision(memory, revision, app);
      }, { small: true, variant: "ghost" })))))))
  });
}

function provenancePanel(memory, app) {
  const entries = memory.provenance ?? [];
  const dreaming = memory.dreaming;
  if (!entries.length && !dreaming) return null;
  const rows = entries.map((entry) => {
    switch (entry.kind) {
      case "session":
        return [h("span", { class: "chip" }, "会话"), h("span", { class: "mono small" }, entry.sessionId)];
      case "dream":
        return [h("span", { class: "chip chip--info" }, "Dreaming"), h("a", { href: app.href(`/dream/${encodeURIComponent(entry.runId)}`), class: "mono small" }, entry.runId),
          entry.itemId ? h("span", { class: "muted small mono" }, entry.itemId) : null];
      case "moved_from":
        return [h("span", { class: "chip" }, "移自"), memoryLink(app, entry.memory)];
      case "merged_from":
        return [h("span", { class: "chip" }, "合并自"), memoryLink(app, entry.memory)];
      case "evidence":
        return [h("span", { class: "chip", title: "证据来源" }, clip(entry.source, 28)), h("span", { class: "small mdet-evidence" }, entry.text)];
      default: {
        const colon = entry.raw.indexOf(":");
        const prefix = colon > 0 ? entry.raw.slice(0, colon) : "";
        const known = PROVENANCE_PREFIXES[prefix];
        return [h("span", { class: "chip", title: prefix || undefined }, known ?? "其他"), h("span", { class: "mono small" }, known ? entry.raw.slice(colon + 1) : entry.raw)];
      }
    }
  });
  return panel({
    title: "出处",
    body: h("div", { class: "stack" },
      dreaming ? h("p", { class: "small" },
        // A merge suggestion the user accepted writes dreaming Memory without a run (ADR-0200).
        dreaming.createdRunId.startsWith("merge:")
          ? `由合并建议 ${dreaming.createdRunId.slice(6)} 写入`
          : ["由 Dreaming 运行 ", h("a", { class: "mono", href: app.href(`/dream/${encodeURIComponent(dreaming.createdRunId)}`) }, clip(dreaming.createdRunId, 24)), " 写入"],
        dreaming.updatedRunId !== dreaming.createdRunId
          ? ["，最近由 ", h("a", { class: "mono", href: app.href(`/dream/${encodeURIComponent(dreaming.updatedRunId)}`) }, clip(dreaming.updatedRunId, 24)), " 更新"]
          : null,
        `；共在 ${num(dreaming.observationCount)} 次运行里观察到。`) : null,
      entries.length ? h("ul", { class: "mdet-provenance" }, rows.map((row) => h("li", null, row))) : null)
  });
}

function neighborPanel(memory) {
  const neighbors = memory.neighbors ?? { items: [], reason: "no_index" };
  const body = neighbors.items.length
    ? h("div", { class: "memlist" }, neighbors.items.map((item) => memoryRow(item, {
      side: [h("span", { title: "向量余弦相似度" }, `相似度 ${item.similarity.toFixed(2)}`), h("span", null, ago(item.revisedAt))]
    })))
    : h("p", { class: "muted small mdet-pad" }, NEIGHBOR_REASONS[neighbors.reason] ?? "没有找到相似的记忆。");
  return panel({ title: "相似记忆", hint: "按检索索引里的向量相似度", flush: Boolean(neighbors.items.length), body, className: "mdet-neighbors" });
}

function factsPanel(memory, app) {
  const validity = memory.validityDetails;
  const validityText = [
    label(VALIDITY_LABELS, memory.validity),
    validity?.validFrom ? `自 ${date(validity.validFrom)}` : null,
    validity?.validUntil ? `至 ${date(validity.validUntil)}` : null
  ].filter(Boolean).join(" · ");
  return panel({
    title: "档案",
    body: h("div", { class: "stack" },
      keyValues([
        ["作用域", memory.scope.kind === "global" ? "全局" : h("a", { href: app.href(`/project/${encodeURIComponent(memory.scope.projectId ?? "")}`) }, memory.scope.projectName)],
        ["来源", h("span", { class: "row mdet-inline" }, authorityMark(memory.authority), label(AUTHORITY_LABELS, memory.authority))],
        ["产生方式", label(ORIGIN_LABELS, memory.origin)],
        ["类别", (memory.categories?.length ? memory.categories : [memory.category]).filter(Boolean).length
          ? h("span", { class: "mdet-chips" }, (memory.categories?.length ? memory.categories : [memory.category]).map((category) => categoryChip(category)))
          : "—"],
        ["重要性", memory.importance?.length
          ? h("span", { class: "mdet-chips" }, memory.importance.map((tag) => (tag === SAFETY_TAG ? safetyChip() : chip(tag))))
          : "—"],
        ["注入方式", label(STARTUP_LABELS, memory.startup)],
        ["有效性", validityText || "—"],
        ["创建于", memory.createdAt ? h("span", { title: memory.createdAt }, dateTime(memory.createdAt)) : "—"],
        ["最近修订", h("span", { title: memory.revisedAt }, dateTime(memory.revisedAt))],
        ["敏感度", label(SENSITIVITY_LABELS, memory.sensitivity)],
        ["引用", h("span", { class: "row mdet-inline" }, h("span", { class: "ref" }, memory.label),
          button("复制", () => copyText(memory.label), { small: true, variant: "ghost", iconName: "copy" }))],
        ["文件", h("span", { class: "stack mdet-file" },
          h("span", { class: "mono small mdet-path", title: memory.path }, memory.path),
          memory.obsidianUrl ? h("a", { href: memory.obsidianUrl, class: "small" }, "在 Obsidian 中打开") : null)]
      ]))
  });
}

function relationsPanel(memory, app) {
  const relationships = memory.relationships ?? [];
  if (!memory.predecessor && !memory.successor && !relationships.length) return null;
  return panel({
    title: "前后关系",
    body: keyValues([
      memory.predecessor ? ["前身", memoryLink(app, memory.predecessor)] : null,
      memory.successor ? ["后继", memoryLink(app, memory.successor)] : null,
      ...relationships.map((relationship) => [relationship.type, memoryLink(app, relationship.target)])
    ])
  });
}

// ---------- Modals and actions ----------

function openRevision(memory, revision, app) {
  const dialog = modal({
    title: `修订 · ${dateTime(revision.createdAt)}`,
    wide: true,
    body: loading(),
    actions: [{ label: "关闭" }]
  });
  app.api.get(`${memoryPath(memory.label)}/revisions/${encodeURIComponent(revision.revisionId)}`)
    .then((older) => mount(dialog.body,
      h("div", { class: "memrow__meta" },
        older.current ? chip("当前修订", "info") : chip("旧修订", "archived"),
        categoryChip(older.category),
        older.lifecycle !== "active" ? chip(older.lifecycle === "archived" ? "当时已归档" : "已清除", "archived") : null,
        h("span", { class: "chip" }, label(STARTUP_LABELS, older.startup)),
        h("span", { class: "mono small muted" }, older.revisionId)),
      older.title ? h("h3", { class: "mdet-revision-title" }, older.title) : null,
      markdown(older.body, "prose mdet-revision-body")))
    .catch((error) => mount(dialog.body, errorBox(error)));
}

function openLifecycle(memory, app, action) {
  const archiving = action === "archive";
  const reasonInput = h("input", { class: "input", type: "text", maxlength: "200", placeholder: "例如：已经过时", "aria-label": "原因" });
  const path = `${memoryPath(memory.label)}/lifecycle`;
  confirmAction({
    title: archiving ? `归档 ${memory.label}` : `恢复 ${memory.label}`,
    preview: () => app.api.post(path, { action, apply: false }),
    describe: (preview) => h("div", { class: "stack" },
      h("p", null, archiving
        ? `归档后 ${memory.label} 不再被注入或检索。${preview?.purgeAfter ? `正文保留到 ${date(preview.purgeAfter)}，` : ""}在那之前随时可以恢复。`
        : `恢复后 ${memory.label} 重新参与注入和检索。`),
      h("div", { class: "preview-box" }, `${memory.title || memory.label} · ${label({ active: "在用", archived: "已归档" }, preview?.from)} 改为 ${label({ active: "在用", archived: "已归档" }, preview?.to)}`),
      archiving ? h("label", { class: "field" }, h("span", { class: "field__label" }, "原因（可选）"), reasonInput) : null),
    confirmLabel: archiving ? "归档" : "恢复",
    danger: archiving,
    apply: () => app.api.post(path, { action, apply: true, ...(reasonInput.value.trim() ? { reason: reasonInput.value.trim() } : {}) }),
    onDone: () => {
      app.toast(archiving ? `${memory.label} 已归档` : `${memory.label} 已恢复`, "ok");
      void app.refreshInbox();
      app.rerender();
    }
  });
}

function openRescope(memory, app) {
  const projects = [
    ...(app.meta.projects ?? []),
    ...(app.meta.otherProjects ?? []).map((project) => ({ ...project, activeCount: 0 }))
  ].filter((project) => project.id !== memory.scope.projectId);
  const choice = { scope: memory.scope.kind === "global" ? "project" : "global", projectId: projects[0]?.id ?? "" };
  const reasonInput = h("input", { class: "input", type: "text", maxlength: "200", placeholder: "例如：其他项目也适用", "aria-label": "原因" });
  const form = h("div", { class: "stack" });
  const errorHost = h("div");
  const draw = () => mount(form,
    h("p", null, `${memory.label} 现在属于「${memory.scope.projectName}」。改作用域会新建一条记忆承接正文、来源和类别，原记忆归档并指向它。`),
    h("div", { class: "field" }, h("span", { class: "field__label" }, "移到"),
      segmented([{ value: "global", label: "全局" }, { value: "project", label: "项目" }], choice.scope, (value) => {
        choice.scope = value;
        draw();
      }, "目标作用域")),
    choice.scope === "project"
      ? h("label", { class: "field" }, h("span", { class: "field__label" }, "项目"),
        projects.length
          ? select(projects.map((project) => ({
            value: project.id,
            label: project.activeCount ? `${project.name}（${num(project.activeCount)} 条）` : `${project.name}（还没有记忆）`
          })), choice.projectId, (value) => { choice.projectId = value; })
          : h("span", { class: "muted small" }, "没有其他已登记的项目。"))
      : null,
    h("label", { class: "field" }, h("span", { class: "field__label" }, "原因（可选）"), reasonInput),
    errorHost);
  draw();
  modal({
    title: `改作用域：${memory.label}`,
    body: form,
    actions: [
      { label: "取消" },
      {
        label: "下一步",
        variant: "primary",
        onClick: (close) => {
          if (choice.scope === "project" && !choice.projectId) {
            mount(errorHost, errorBox(new Error("先选择目标项目。")));
            return;
          }
          close();
          confirmRescope(memory, app, { scope: choice.scope, ...(choice.scope === "project" ? { projectId: choice.projectId } : {}), ...(reasonInput.value.trim() ? { reason: reasonInput.value.trim() } : {}) });
        }
      }
    ]
  });
}

function confirmRescope(memory, app, request) {
  const path = `${memoryPath(memory.label)}/scope`;
  confirmAction({
    title: `改作用域：${memory.label}`,
    preview: () => app.api.post(path, { ...request, apply: false }),
    describe: (preview) => preview.state === "unchanged"
      ? h("p", null, `${memory.label} 已经在「${preview.toName}」里，不需要移动。`)
      : h("div", { class: "stack" },
        h("p", null, `把 ${memory.label} 从「${preview.fromName}」移到「${preview.toName}」。`),
        h("ul", { class: "mdet-list" },
          h("li", null, `在「${preview.toName}」新建一条记忆，正文、来源、类别和出处都不变，会拿到新的编号。`),
          h("li", null, `${memory.label} 归档并指向新记忆；Dreaming 以后也认新记忆。`))),
    confirmLabel: "移动",
    apply: () => app.api.post(path, { ...request, apply: true }),
    onDone: (result) => {
      if (result.state === "unchanged") {
        app.toast("作用域没有变化");
        return;
      }
      app.toast(`已移到「${result.toName}」，新编号 ${result.successorLabel}`, "ok");
      void app.refreshMeta?.();
      if (result.successorLabel) app.navigate(app.href(`/memory/${encodeURIComponent(result.successorLabel)}`));
      else app.rerender();
    }
  });
}

function openRecategorize(memory, app) {
  const legacy = !KNOWLEDGE_CATEGORIES.includes(memory.category);
  // A legacy safety_data_integrity Memory moves its safety into the mark, so the box starts checked.
  const choice = {
    category: legacy ? "" : memory.category,
    safety: hasSafety(memory) || memory.category === "safety_data_integrity"
  };
  const errorHost = h("div");
  const safetyBox = h("input", { type: "checkbox", checked: choice.safety, onChange: (event) => { choice.safety = event.target.checked; } });
  const form = h("div", { class: "stack" },
    h("p", null, `${memory.label} 现在的类别是「${label(CATEGORY_LABELS, memory.category)}」${hasSafety(memory) ? "，带安全标记" : ""}。`,
      legacy ? "这个类别已不再使用，请从下面五类里选一个。" : "按这条记忆主要告诉 Agent 什么来选。"),
    h("div", { class: "field" }, h("span", { class: "field__label" }, "改为"),
      categoryPicker(choice.category, (value) => {
        choice.category = value;
        mount(errorHost);
      }, "目标类别")),
    h("label", { class: "mcat-check" }, safetyBox,
      h("span", { class: "mcat-check__text" },
        h("span", null, "标记为安全相关"),
        h("span", { class: "field__hint" }, "主旨是保护机密或凭据、防止数据丢失、防止不可逆或破坏性操作时勾选。带标记的记忆注入时优先级最高，不会被自动归档。"))),
    errorHost);
  modal({
    title: `改类别：${memory.label}`,
    body: form,
    actions: [
      { label: "取消" },
      {
        label: "下一步",
        variant: "primary",
        onClick: (close) => {
          if (!choice.category) {
            mount(errorHost, errorBox(new Error("先选择一个类别。")));
            return;
          }
          close();
          confirmRecategorize(memory, app, { category: choice.category, safety: choice.safety });
        }
      }
    ]
  });
}

function confirmRecategorize(memory, app, request) {
  const path = `${memoryPath(memory.label)}/category`;
  const safetyText = (safety) => {
    if (safety.from === safety.to) return safety.to ? "保留安全标记。" : null;
    return safety.to ? "加上安全标记：注入时优先级最高，不会被自动归档。" : "去掉安全标记。";
  };
  confirmAction({
    title: `改类别：${memory.label}`,
    preview: () => app.api.post(path, { ...request, apply: false }),
    describe: (preview) => preview.state === "unchanged"
      ? h("p", null, `${memory.label} 已经是「${label(CATEGORY_LABELS, preview.to)}」，安全标记也没有变化，不需要修改。`)
      : h("div", { class: "stack" },
        h("div", { class: "preview-box mcat-change" },
          categoryChip(preview.from), preview.safety.from ? safetyChip() : null,
          h("span", { "aria-label": "改为" }, "→"),
          categoryChip(preview.to), preview.safety.to ? safetyChip() : null),
        h("ul", { class: "mdet-list" },
          h("li", null, preview.from === preview.to
            ? `类别仍是「${label(CATEGORY_LABELS, preview.to)}」。`
            : `类别从「${label(CATEGORY_LABELS, preview.from)}」改为「${label(CATEGORY_LABELS, preview.to)}」。`),
          safetyText(preview.safety) ? h("li", null, safetyText(preview.safety)) : null,
          h("li", null, "写一个新修订：正文、作用域、来源和编号都不变，旧修订留在修订历史里。"),
          memory.authority === "human_authored" ? h("li", null, "这是用户手写的记忆：按你的要求修订，仍然是用户手写。") : null)),
    canApply: (preview) => preview.state !== "unchanged",
    confirmLabel: "修改",
    apply: () => app.api.post(path, { ...request, apply: true }),
    onDone: (result) => {
      if (result.state === "unchanged") {
        app.toast("类别没有变化");
        return;
      }
      app.toast(`${memory.label} 已改为「${label(CATEGORY_LABELS, result.to)}」${result.safety.to ? "，带安全标记" : ""}`, "ok");
      void app.refreshMeta?.();
      app.rerender();
    }
  });
}
