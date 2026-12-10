// #/inbox — what needs the user: rule suggestions, instruction-file suggestions, merge suggestions,
// memories due for review, unreadable canonical files and conflicts. Sections render only when they have items.

import { h } from "../lib/dom.js";
import { CATEGORY_LABELS, ago, date, dateTime, label, num } from "../lib/format.js";
import { button, chip, confirmAction, copyText, empty, icon, load, memoryList, panel, select } from "../lib/ui.js";
import { shortPath } from "./projects.js";

const REASON_LABELS = { explicit_user: "你的原话", recurring: "多次出现", confirmed: "已核实" };

function memoryLink(app, memory) {
  return h("a", { class: "ref", href: app.href(`/memory/${encodeURIComponent(memory.label)}`) }, memory.label);
}

function previewText(text) {
  return h("div", { class: "preview-box care-quote" }, text);
}

/** After any write: report, refresh the sidebar badge, redraw the page. */
function done(app, message, kind = "ok") {
  app.toast(message, kind);
  void app.refreshInbox();
  app.rerender();
}

// ---------- 规则提议 ----------

function ruleCard(rule, app) {
  const state = { editing: false, scope: rule.scope };
  const textNode = h("p", { class: "care-rule__text" }, rule.text);
  const editor = h("textarea", { class: "textarea care-rule__editor", rows: 3, "aria-label": "改写规则", hidden: true }, rule.text);
  const scopeControl = h("label", { class: "care-scope" }, "写成",
    select([{ value: "project", label: `项目 · ${rule.projectName}` }, { value: "global", label: "全局" }],
      state.scope, (value) => { state.scope = value; }, { class: "select care-scope__select", "aria-label": "写成哪个作用域的记忆" }));

  const currentText = () => (state.editing ? editor.value.trim() : rule.text);
  const body = () => {
    const text = currentText();
    return {
      ...(text !== rule.text ? { text } : {}),
      ...(state.scope !== rule.scope ? { scope: state.scope } : {})
    };
  };
  const editButton = button("改写", () => {
    state.editing = !state.editing;
    editor.hidden = !state.editing;
    textNode.hidden = state.editing;
    editButton.lastChild.textContent = state.editing ? "用原文" : "改写";
    if (state.editing) editor.focus();
    else editor.value = rule.text;
  }, { small: true, variant: "ghost" });

  const accept = () => {
    if (!currentText()) {
      app.toast("规则文字不能为空", "error");
      return;
    }
    const request = body();
    confirmAction({
      title: "记住这条规则",
      confirmLabel: "记住",
      preview: () => app.api.post(`/api/rules/${encodeURIComponent(rule.id)}/accept`, { ...request, apply: false }),
      describe: (preview) => describeAccept(preview, rule, request),
      apply: () => app.api.post(`/api/rules/${encodeURIComponent(rule.id)}/accept`, { ...request, apply: true }),
      onDone: (result) => {
        const outcome = result.remember?.state;
        if (result.state === "accepted") done(app, result.memoryLabel ? `已记住，写成手写记忆 ${result.memoryLabel}` : "已记住，写成你的手写记忆");
        else if (outcome === "conflict") done(app, "和已有的手写记忆说法不一致，没有写入；冲突已列在本页下方，提议仍保留", "error");
        else if (outcome === "blocked_secret" || outcome === "quarantined") done(app, "这段文字含敏感信息，没有写入。改写去掉敏感内容后再试", "error");
        else done(app, `没有写入（${outcome ?? "未知原因"}），提议仍保留`, "error");
      }
    });
  };
  const dismiss = () => confirmAction({
    title: "不要这条规则",
    confirmLabel: "不要",
    danger: true,
    preview: () => app.api.post(`/api/rules/${encodeURIComponent(rule.id)}/dismiss`, { apply: false }),
    describe: (preview) => h("div", { class: "stack" },
      h("p", null, preview.wouldDismiss
        ? "这条提议会标记为“不要”，不写入记忆；Dreaming 之后也不会再提它。"
        : `这条提议已经处理过（${preview.state}），不会有变化。`),
      previewText(preview.text)),
    apply: () => app.api.post(`/api/rules/${encodeURIComponent(rule.id)}/dismiss`, { apply: true }),
    onDone: () => done(app, "已标记为不要")
  });

  return h("article", { class: "care-item" },
    h("div", { class: "care-item__main" },
      textNode,
      editor,
      rule.note ? h("p", { class: "care-item__warn" }, rule.note) : null,
      rule.detail ? h("details", { class: "care-item__detail" }, h("summary", null, "细节"), h("p", null, rule.detail)) : null,
      h("div", { class: "care-item__meta" },
        rule.scope === "global" ? chip("建议全局", "info") : h("a", { class: "chip", href: app.href(`/project/${encodeURIComponent(rule.projectId)}`) }, rule.projectName),
        rule.reason ? chip(label(REASON_LABELS, rule.reason)) : null,
        h("span", { title: dateTime(rule.suggestedAt) }, `${ago(rule.suggestedAt)}提出`),
        h("code", { class: "care-item__id", title: "命令行里用这个编号：memstore rules accept <编号>" }, rule.id))),
    h("div", { class: "care-item__actions" },
      scopeControl,
      h("div", { class: "row" },
        editButton,
        button("不要", dismiss, { small: true, variant: "danger" }),
        button("记住", accept, { small: true, variant: "primary", iconName: "check" }))));
}

function describeAccept(preview, rule, request) {
  const remember = preview.remember ?? {};
  const scopeText = preview.scope === "global" ? "全局（所有项目）" : `项目「${rule.projectName}」`;
  const warnings = remember.warnings ?? [];
  return h("div", { class: "stack" },
    h("p", null, `将写成你的手写记忆，作用域：${scopeText}，按相关性注入。`),
    previewText(preview.text),
    request.text !== undefined ? h("p", { class: "muted small" }, "用的是你改写后的文字；提议会记下改写。") : null,
    remember.existing_memory_id ? h("p", { class: "muted small" }, "已有一条相同的手写记忆，不会重复写入；这条提议会标记为已记住。") : null,
    remember.would_accept === false || warnings.length
      ? h("p", { class: "care-item__warn" }, warnings.some((warning) => warning.code === "secret" || warning.code === "private" || warning.code === "uncertain")
        ? "这段文字看起来含敏感信息，可能不会写入。改写去掉敏感内容后再试。"
        : "预览给出了警告，写入可能不成功。")
      : null);
}

function rulesSection(rules, app) {
  return panel({
    title: "规则提议",
    hint: `${num(rules.length)} 条。2026-12-03 之前 Dreaming 从你的原话里看出的规则，之后不再产生，也不计入侧栏数字；记住后成为你的手写记忆，不处理也不影响注入。`,
    flush: true,
    body: h("div", { class: "care-items" }, rules.map((rule) => ruleCard(rule, app)))
  });
}

// ---------- 全局指令建议 ----------

function instructionCard(suggestion, app) {
  const dismiss = () => confirmAction({
    title: "不再建议这条规则",
    confirmLabel: "不再建议",
    danger: true,
    preview: () => app.api.post(`/api/instructions/${encodeURIComponent(suggestion.label)}/dismiss`, { apply: false }),
    describe: (preview) => h("div", { class: "stack" },
      h("p", null, preview.wouldDismiss
        ? `以后不再建议把 ${preview.label} 写进全局指令文件。不会改动任何文件，记忆本身也不变。`
        : `${preview.label} 已经不再建议，不会有变化。`),
      preview.statement ? previewText(preview.statement) : null),
    apply: () => app.api.post(`/api/instructions/${encodeURIComponent(suggestion.label)}/dismiss`, { apply: true }),
    onDone: () => done(app, `不再建议 ${suggestion.label}`)
  });
  return h("article", { class: "care-item" },
    h("div", { class: "care-item__main" },
      h("p", { class: "care-rule__text" }, suggestion.statement),
      suggestion.reason ? h("p", { class: "muted small" }, suggestion.reason) : null,
      h("ul", { class: "care-files" }, suggestion.files.map((file) => h("li", null,
        h("div", { class: "care-files__head" },
          h("span", null, "写进 "),
          h("code", { class: "care-path", title: file.path }, shortPath(file.path)),
          file.mergeInto ? h("span", { class: "muted" }, `并入「${file.mergeInto}」`) : null),
        h("div", { class: "care-command" },
          h("code", null, file.text),
          button("", () => copyText(file.text), { small: true, variant: "ghost", iconName: "copy", title: "复制这段文字" }))))),
      h("div", { class: "care-item__meta" },
        memoryLink(app, suggestion),
        h("span", { title: dateTime(suggestion.firstSuggestedAt) }, `${ago(suggestion.firstSuggestedAt)}提出`))),
    h("div", { class: "care-item__actions" },
      button("不再建议", dismiss, { small: true, variant: "danger" })));
}

function instructionsSection(instructions, app) {
  return panel({
    title: "全局指令建议",
    hint: "每个会话都适用、但不常被召回的规则，建议写进全局指令文件。MemStore 不会改这些文件；写入后下次判断会自动消失。",
    flush: true,
    body: h("div", { class: "care-items" }, instructions.map((suggestion) => instructionCard(suggestion, app)))
  });
}

// ---------- 合并建议 ----------

/** The draft as it would be written: statement, then one line per further fact. */
function draftBox(merge) {
  const facts = merge.detail.split("\n").map((line) => line.replace(/^\s*[-*]\s*/, "").trim()).filter(Boolean);
  return h("div", { class: "preview-box care-merge__draft" },
    h("p", { class: "care-rule__text" }, merge.statement),
    facts.length ? h("ul", { class: "care-merge__facts" }, facts.map((fact) => h("li", null, fact))) : null);
}

/** Merges the automatic check (ADR-0201) leaves to the user; the rest it is still handling. */
const MERGE_NEEDS_USER = new Set(["off", "safety", "declined", "failed", "interrupted"]);

const MERGE_AUTO = {
  checking: { chip: ["等自动核对", "info"], text: "下次 Dreaming 会让另一个模型对照原文核对这份草稿，通过就自动合并，不用你处理。" },
  revising: { chip: ["改稿中", "info"], text: "自动核对发现了问题，下次 Dreaming 会按下面的意见改一稿再核对；还不通过才交给你。" },
  queued: { chip: ["核对通过", "ok"], text: "下次 Dreaming 会自动合并（每周最多 10 组），合并后可以在总览的「最近整理」里撤销。" },
  safety: { chip: ["需要你确认", "warn"], text: "自动核对通过了，但其中有安全类记忆，这类不自动合并。" },
  declined: { chip: ["需要你确认", "warn"], text: "自动核对通过了，但你之前拒绝或撤销过其中几条的合并，这组不自动合并。" },
  failed: { chip: ["需要你确认", "warn"], text: "自动核对没通过，请对照原文决定合不合。" },
  interrupted: { chip: ["合并中断", "bad"], text: "上次合并写到一半中断了：点「合并」接着做完（不会多写一条），或等下次 Dreaming 自动续完。" }
};

/** What the automatic check found, in the reviewer's words. */
function checkFindings(check) {
  if (!check || check.pass) return null;
  const rows = [
    check.lost.length ? ["漏了", check.lost] : null,
    check.added.length ? ["原文没有", check.added] : null,
    check.missing.length ? ["没原样保留", check.missing.map((value) => `\`${value}\``)] : null,
    !check.sameTopic ? ["话题", ["这几条不是同一件事"]] : null
  ].filter(Boolean);
  return h("div", { class: "care-merge__check small" },
    check.reason ? h("p", null, check.reason) : null,
    rows.length ? h("ul", null, rows.flatMap(([name, items]) => items.map((item) => h("li", null, h("span", { class: "muted" }, `${name}：`), item)))) : null);
}

function autoNote(merge) {
  const state = MERGE_AUTO[merge.auto];
  if (!state) return null;
  return h("div", { class: "care-merge__auto stack" },
    h("p", { class: "small" }, chip(...state.chip), " ", state.text),
    checkFindings(merge.check));
}

function mergeCard(merge, app) {
  const path = (action) => `/api/merges/${encodeURIComponent(merge.id)}/${action}`;
  const accept = () => {
    // The draft is editable: a judge found about one draft in four needs a small fix (ADR-0200).
    const fields = {
      title: h("input", { class: "input", type: "text", maxlength: "60", value: merge.title, "aria-label": "话题名" }),
      statement: h("textarea", { class: "textarea care-merge__edit", rows: "3", maxlength: "600", "aria-label": "核心陈述" }, merge.statement),
      detail: h("textarea", { class: "textarea care-merge__edit", rows: "8", maxlength: "6000", "aria-label": "其余事实" }, merge.detail)
    };
    const edits = () => Object.fromEntries(Object.entries(fields)
      .filter(([key, field]) => field.value.trim() !== String(merge[key] ?? "").trim())
      .map(([key, field]) => [key, field.value]));
    confirmAction({
      title: `合并 ${merge.members.length} 条记忆`,
      confirmLabel: "合并",
      preview: () => app.api.post(path("accept"), { apply: false }),
      describe: () => h("div", { class: "stack" },
        h("p", null, `会在「${merge.scopeName}」写一条新记忆，然后归档 ${merge.members.map((member) => member.label).join("、")}。下面是草稿，可以先改再合并。`),
        h("label", { class: "field" }, h("span", { class: "field__label" }, "话题名"), fields.title),
        h("label", { class: "field" }, h("span", { class: "field__label" }, "核心陈述（会被直接注入）"), fields.statement),
        h("label", { class: "field" }, h("span", { class: "field__label" }, "其余事实（每行一条，agent 需要时读全文）"), fields.detail),
        h("p", { class: "muted small" }, "原来那几条只是归档：觉得合错了，在总览「最近整理」的合并记录里点「撤销」即可。")),
      apply: () => app.api.post(path("accept"), { apply: true, ...edits() }),
      onDone: (result) => {
        done(app, `已合并为 ${result.mergedLabel ?? "新记忆"}`);
      }
    });
  };
  const dismiss = () => confirmAction({
    title: "不合并这几条",
    confirmLabel: "不合并",
    danger: true,
    preview: () => app.api.post(path("dismiss"), { apply: false }),
    describe: (preview) => h("p", null, `以后不再建议合并 ${preview.members.join("、")}。记忆本身不变。`),
    apply: () => app.api.post(path("dismiss"), { apply: true }),
    onDone: () => done(app, "这几条不再建议合并")
  });
  return h("article", { class: "care-item" },
    h("div", { class: "care-item__main" },
      h("p", { class: "care-merge__title" }, h("strong", null, merge.title), h("span", { class: "muted small" }, ` · ${merge.scopeName} · ${num(merge.members.length)} 条合成 1 条`)),
      autoNote(merge),
      draftBox(merge),
      merge.reason ? h("p", { class: "muted small" }, merge.reason) : null,
      h("details", { class: "care-merge__members" },
        h("summary", null, `原来的 ${num(merge.members.length)} 条`),
        h("ul", null, merge.members.map((member) => h("li", null,
          memoryLink(app, member), " ",
          member.title ? h("span", { class: "muted small" }, member.title) : null,
          h("div", { class: "small care-merge__body" }, member.body || member.text))))),
      merge.others.length ? h("p", { class: "muted small" }, "同一群里这几条和话题不同，保持原样：", merge.others.map((member) => [memoryLink(app, member), " "])) : null,
      h("div", { class: "care-item__meta" },
        h("span", { class: "mono small muted" }, merge.id),
        h("span", { title: dateTime(merge.suggestedAt) }, `${ago(merge.suggestedAt)}提出`))),
    h("div", { class: "care-item__actions" },
      button("合并", accept, { small: true, variant: "primary" }),
      button("不合并", dismiss, { small: true, variant: "danger" })));
}

function mergesSection(merges, app) {
  const needed = merges.filter((merge) => MERGE_NEEDS_USER.has(merge.auto));
  const automatic = merges.filter((merge) => !MERGE_NEEDS_USER.has(merge.auto));
  const list = (items) => h("div", { class: "care-items" }, items.map((merge) => mergeCard(merge, app)));
  return panel({
    title: "合并建议",
    hint: "同一个话题被 Dreaming 拆成了好几条，检索时互相挤占名额。每周起草一次合并稿，另一个模型对照原文核对，通过的自动合并；没通过的才需要你看。",
    flush: true,
    body: [
      needed.length ? list(needed) : null,
      automatic.length ? h("details", { class: "care-merge__automatic" },
        h("summary", null, `自动处理中的 ${num(automatic.length)} 组（不用你处理，也可以手动合并或不合并）`),
        list(automatic)) : null
    ]
  });
}

// ---------- 无法读取 / 冲突 ----------

/** A canonical path relative to the Vault, as Obsidian shows it. */
function vaultPath(path, vaultRoot) {
  return vaultRoot && path.startsWith(`${vaultRoot}/`) ? path.slice(vaultRoot.length + 1) : shortPath(path);
}

function parseErrorsSection(parseErrors, app) {
  return panel({
    title: "无法读取的记忆文件",
    hint: "目录里登记了这些记忆，但 Vault 里的文件缺失或格式不对，检索时会跳过它们。在 Obsidian 里修好文件，或运行 memstore doctor --deep 查看详情。",
    flush: true,
    body: h("div", { class: "table-wrap" }, h("table", { class: "table" },
      h("thead", null, h("tr", null, h("th", null, "记忆"), h("th", null, "Vault 里的文件"), h("th", null, "问题"))),
      h("tbody", null, parseErrors.map((entry) => h("tr", null,
        h("td", { class: "nowrap" }, h("span", { class: "ref" }, entry.label), entry.lifecycle === "archived" ? h("span", { class: "care-sub" }, "已归档") : null),
        h("td", null, h("span", { class: "care-path", title: entry.path }, vaultPath(entry.path, app.meta.vaultRoot))),
        h("td", null, h("span", { class: "care-item__warn" }, entry.error === "canonical_file_missing" ? "文件不存在" : entry.error)))))))
  });
}

function conflictRow(conflict, app) {
  if (conflict.kind === "vault") {
    return h("article", { class: "care-item" },
      h("div", { class: "care-item__main" },
        h("p", null, "写入 ", memoryLink(app, conflict.memory), " 时发现文件已被别处改动（例如同时在 Obsidian 里编辑），这次写入没有覆盖它。"),
        h("div", { class: "care-item__meta" }, chip("文件冲突", "warn"), h("span", { title: dateTime(conflict.detectedAt) }, date(conflict.detectedAt)),
          h("code", { class: "care-item__id" }, conflict.id))));
  }
  return h("article", { class: "care-item" },
    h("div", { class: "care-item__main" },
      h("p", null, "新的手写记忆 ", memoryLink(app, conflict.proposed), " 与 ",
        conflict.conflicting.flatMap((memory, index) => [index ? "、" : null, memoryLink(app, memory)]), " 说法不一致。"),
      h("div", { class: "care-command" }, h("code", null, `memstore review resolve-conflict ${conflict.id} --resolution keep-existing|adopt-new|distinguish`),
        button("", () => copyText(`memstore review resolve-conflict ${conflict.id} --resolution `), { small: true, variant: "ghost", iconName: "copy", title: "复制命令" })),
      h("div", { class: "care-item__meta" },
        chip("手写记忆冲突", "bad"),
        conflict.scope.kind === "global" ? chip("全局", "scope-global") : chip(conflict.scope.projectName),
        chip(label(CATEGORY_LABELS, conflict.category)),
        h("span", { title: dateTime(conflict.createdAt) }, date(conflict.createdAt)))));
}

function conflictsSection(conflicts, app) {
  return panel({
    title: "冲突",
    hint: "需要你决定保留哪一条，或说明各自适用的情况",
    flush: true,
    body: h("div", { class: "care-items" }, conflicts.map((conflict) => conflictRow(conflict, app)))
  });
}

// ---------- Page ----------

export default async function render({ root, app }) {
  app.setTitle("待处理");
  await load(root, () => app.api.get("/api/inbox"), (inbox) => {
    const total = inbox.rules.length + inbox.instructions.length + inbox.merges.length + inbox.reviewDue.length + inbox.parseErrors.length + inbox.conflicts.length;
    const mergesWaiting = inbox.merges.filter((merge) => !MERGE_NEEDS_USER.has(merge.auto)).length;
    const needed = total - inbox.rules.length - mergesWaiting;
    app.setTitle("待处理", needed ? `${num(needed)} 项等你处理` : inbox.rules.length ? "没有必须处理的事" : "");
    if (!total) {
      return panel({ body: h("div", { class: "care-calm" },
        icon("check", "care-calm__icon"),
        empty("没有需要处理的事",
          "全局指令建议在每晚 Dreaming 之后出现，合并建议每周起草一次（自动核对没通过的才放这里）；待复核的记忆、无法读取的记忆文件和冲突一出现也会列在这里，侧栏的“待处理”会显示数量。")) });
    }
    return [
      inbox.rules.length ? rulesSection(inbox.rules, app) : null,
      inbox.instructions.length ? instructionsSection(inbox.instructions, app) : null,
      inbox.merges.length ? mergesSection(inbox.merges, app) : null,
      inbox.reviewDue.length ? panel({
        title: "待复核的记忆",
        hint: "有效性被标为待复核或失效的在用记忆。打开核对后修订或归档。",
        flush: true,
        body: memoryList(inbox.reviewDue)
      }) : null,
      inbox.parseErrors.length ? parseErrorsSection(inbox.parseErrors, app) : null,
      inbox.conflicts.length ? conflictsSection(inbox.conflicts, app) : null
    ];
  });
}
