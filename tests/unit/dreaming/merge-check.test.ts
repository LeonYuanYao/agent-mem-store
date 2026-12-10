import { expect, test } from "vitest";

import { mergeValues, missingMergeValues } from "../../../src/dreaming/merge-check.js";

// ADR-0201: the values a merged Memory must keep verbatim. The cases are the misses the 2026-12-11
// evaluation found (a port, a method name, a service name).
test("finds code spans, flags, paths, identifiers and numbers of two or more digits", () => {
  const values = mergeValues("健康检查走 claude-vps 17891，调用 `preview.reloadAndCapture()`，见 ~/Library/LaunchAgents/x.plist，加 --enable-multi-instance；服务 local.wired-ipv6-guard，重试 3 次。");
  expect(values).toEqual(expect.arrayContaining(["17891", "preview.reloadAndCapture()", "~/Library/LaunchAgents/x.plist", "--enable-multi-instance",
    // Outside a code span only the dotted part is taken; a draft that drops the name still misses it.
    "local.wired"]));
  // A single digit is wording, not a value to keep.
  expect(values).not.toContain("3");
});

test("reports the values a draft drops, ignoring whitespace", () => {
  const members = ["claude-vps 17891 的健康检查走 SSH SOCKS。", "用 `npm run build -- --release` 构建。"];
  expect(missingMergeValues(members, { title: "隧道", statement: "claude-vps 健康检查走 SSH SOCKS。", detail: "- 用 `npm run build --  --release` 构建。" }))
    .toEqual(["17891"]);
  expect(missingMergeValues(members, { title: "隧道", statement: "claude-vps 17891 的健康检查走 SSH SOCKS。", detail: "- 用 `npm run build -- --release` 构建。" }))
    .toEqual([]);
});

test("a number is kept only as a whole number", () => {
  expect(missingMergeValues(["监听端口 80。"], { title: "", statement: "监听端口 8080。", detail: "" })).toEqual(["80"]);
  expect(missingMergeValues(["每周二 21:30 刷新。"], { title: "", statement: "周二 21:30 刷新。", detail: "" })).toEqual([]);
  expect(missingMergeValues(["超时 2.5 秒。"], { title: "", statement: "超时 12.5 秒。", detail: "" })).toEqual(["2.5"]);
  // An address is one value, kept or not as a whole.
  expect(missingMergeValues(["代理在 127.0.0.1:7897。"], { title: "", statement: "代理地址 127.0.0.1:7897。", detail: "" })).toEqual([]);
  expect(missingMergeValues(["代理在 127.0.0.1:7897。"], { title: "", statement: "代理地址 127.0.0.2:7897。", detail: "" })).toEqual(["127.0.0.1"]);
});
