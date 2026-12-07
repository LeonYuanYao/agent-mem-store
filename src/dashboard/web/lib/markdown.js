// Minimal, safe Markdown renderer for memory bodies and dreaming reports.
// Builds DOM nodes directly (no innerHTML), so stored text can never inject markup.
// Supports headings, paragraphs, lists, fenced code, blockquotes, tables, rules,
// inline code, bold, italic, links (http/https and in-page only) and Obsidian [[wikilinks]] as text.

import { h } from "./dom.js";

// Stored text is model- or agent-written; obsidian: links could make Obsidian overwrite Vault files, so
// only web and in-page links become clickable. The dashboard builds its own obsidian://open links.
const SAFE_LINK = /^(https?:|#)/i;

function inline(text) {
  const nodes = [];
  const pattern = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\[\[[^\]]+\]\])|(\[[^\]]+\]\([^)\s]+\))|(\*[^*\s][^*]*\*)/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) nodes.push(text.slice(last, match.index));
    const token = match[0];
    if (match[1]) nodes.push(h("code", null, token.slice(1, -1)));
    else if (match[2]) nodes.push(h("strong", null, inline(token.slice(2, -2))));
    else if (match[3]) nodes.push(h("span", { class: "muted" }, token.slice(2, -2).split("|").at(-1)));
    else if (match[4]) {
      const linkMatch = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token);
      const url = linkMatch?.[2] ?? "";
      nodes.push(SAFE_LINK.test(url)
        ? h("a", { href: url, target: url.startsWith("#") ? undefined : "_blank", rel: "noreferrer" }, inline(linkMatch?.[1] ?? url))
        : h("span", null, linkMatch?.[1] ?? token));
    } else if (match[5]) nodes.push(h("em", null, inline(token.slice(1, -1))));
    last = match.index + token.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

function splitRow(line) {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
}

/** Renders Markdown text into a `.prose` element. */
export function markdown(source, className = "prose") {
  const root = h("div", { class: className });
  const lines = String(source ?? "").replace(/\r\n?/g, "\n").split("\n");
  let index = 0;
  let paragraph = [];
  const flush = () => {
    if (paragraph.length) {
      const children = [];
      paragraph.forEach((line, lineIndex) => {
        if (lineIndex > 0) children.push(h("br"));
        children.push(...inline(line));
      });
      root.appendChild(h("p", null, children));
      paragraph = [];
    }
  };
  while (index < lines.length) {
    const line = lines[index];
    const fence = /^\s*(```|~~~)(.*)$/.exec(line);
    if (fence) {
      flush();
      const body = [];
      index += 1;
      while (index < lines.length && !lines[index].trim().startsWith(fence[1])) {
        body.push(lines[index]);
        index += 1;
      }
      index += 1;
      root.appendChild(h("pre", null, h("code", null, body.join("\n"))));
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      const level = Math.min(4, heading[1].length);
      root.appendChild(h(`h${level}`, null, inline(heading[2])));
      index += 1;
      continue;
    }
    if (/^\s*([-*_])\s*\1\s*\1[\s\1]*$/.test(line)) {
      flush();
      root.appendChild(h("hr"));
      index += 1;
      continue;
    }
    if (/^\s*>/.test(line)) {
      flush();
      const quoted = [];
      while (index < lines.length && /^\s*>/.test(lines[index])) {
        quoted.push(lines[index].replace(/^\s*>\s?/, ""));
        index += 1;
      }
      root.appendChild(h("blockquote", null, [...markdown(quoted.join("\n"), "").childNodes]));
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line) && index + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[index + 1])) {
      flush();
      const header = splitRow(line);
      index += 2;
      const rows = [];
      while (index < lines.length && /^\s*\|.*\|\s*$/.test(lines[index])) {
        rows.push(splitRow(lines[index]));
        index += 1;
      }
      root.appendChild(h("div", { class: "table-wrap" }, h("table", null,
        h("thead", null, h("tr", null, header.map((cell) => h("th", null, inline(cell))))),
        h("tbody", null, rows.map((row) => h("tr", null, row.map((cell) => h("td", null, inline(cell)))))))));
      continue;
    }
    const listItem = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (listItem) {
      flush();
      const ordered = /\d/.test(listItem[2]);
      const list = h(ordered ? "ol" : "ul");
      while (index < lines.length) {
        const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[index]);
        if (item) {
          const text = item[3].replace(/^\[( |x|X)\]\s+/, (_, mark) => (mark.trim() ? "☑ " : "☐ "));
          list.appendChild(h("li", { style: item[1].length >= 2 ? { marginLeft: `${Math.min(4, Math.floor(item[1].length / 2))}em` } : undefined }, inline(text)));
          index += 1;
        } else if (/^\s{2,}\S/.test(lines[index]) && list.lastChild) {
          list.lastChild.appendChild(document.createTextNode(` ${lines[index].trim()}`));
          index += 1;
        } else break;
      }
      root.appendChild(list);
      continue;
    }
    if (line.trim() === "") {
      flush();
      index += 1;
      continue;
    }
    paragraph.push(line);
    index += 1;
  }
  flush();
  return root;
}
