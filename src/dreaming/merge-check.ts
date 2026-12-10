/**
 * The mechanical half of the automatic merge check (ADR-0201): values a merged Memory must keep
 * verbatim. A draft that drops a port, a flag or a method name says less than its members while
 * reading as complete, and a reviewing model can miss that; a string match cannot. In the
 * 2026-12-11 evaluation it never flagged a draft the reviewers accepted.
 */

/** Code spans, URLs, paths, flags, dotted or snake_case or camelCase identifiers, and numbers of two or more digits. */
export function mergeValues(text: string): string[] {
  const values = new Set<string>();
  for (const match of text.matchAll(/`([^`\n]+)`/gu)) values.add(match[1]?.trim() ?? "");
  const plain = text.replace(/`[^`\n]+`/gu, " ");
  for (const match of plain.matchAll(/https?:\/\/[^\s，。；、）)]+/gu)) values.add(match[0]);
  for (const match of plain.matchAll(/(?:~|\.{1,2})?\/[\w.\-/<>~]+/gu)) if (match[0].length > 2) values.add(match[0]);
  for (const match of plain.matchAll(/--[A-Za-z][\w-]*/gu)) values.add(match[0]);
  for (const match of plain.matchAll(/\b[A-Za-z][A-Za-z0-9]*(?:[_.][A-Za-z0-9]+)+\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b/gu)) values.add(match[0]);
  // A dotted run of digits (an address, a version) is one value.
  for (const match of plain.matchAll(/\b\d+(?:\.\d+)*\b/gu)) if (match[0].length >= 2) values.add(match[0]);
  values.delete("");
  return [...values];
}

const squash = (text: string): string => text.replace(/\s+/gu, " ");

/** A number counts only as a whole number: a member's port 80 is not kept by a draft's 8080. */
function contains(text: string, value: string): boolean {
  if (!/^\d+(?:\.\d+)*$/u.test(value)) return text.includes(value);
  return new RegExp(`(?<![\\d.])${value.replaceAll(".", "\\.")}(?![\\d]|\\.\\d)`, "u").test(text);
}

/** The members' values the draft does not contain verbatim (whitespace aside). */
export function missingMergeValues(members: readonly string[], draft: { readonly title: string; readonly statement: string; readonly detail: string }): string[] {
  const merged = squash(`${draft.title}\n${draft.statement}\n${draft.detail}`);
  return [...new Set(members.flatMap((text) => mergeValues(text)))].filter((value) => !contains(merged, squash(value)));
}
