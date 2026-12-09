import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";

import { dreamDigest } from "../../../src/dreaming/digest.js";
import {
  dismissInstructionSuggestion,
  readInstructionSuggestions,
  refreshInstructionSuggestions
} from "../../../src/dreaming/instructions.js";
import type { DreamModel, InstructionJudgment } from "../../../src/dreaming/model.js";
import { instructionSuggestionsPath } from "../../../src/dreaming/instructions.js";
import { readCanonicalMemory, writeCanonicalMemory } from "../../../src/vault/index.js";
import { makeCanonicalMemory } from "../../helpers/canonical-memory.js";

// ADR-0181: Global rules that hold in every session are suggested for the instruction files.
// ADR-0198: each rule is judged once per text; a file edit reopens only rules still suggested for that file.
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const chinese = makeCanonicalMemory({ memoryId: "msmem_123e4567-e89b-42d3-a456-426614177001", revisionId: "msrev_123e4567-e89b-42d3-a456-426614177011",
  body: "默认用中文回复用户；代码和命令保持原样。", scope: { kind: "global" } });
const proxy = makeCanonicalMemory({ memoryId: "msmem_123e4567-e89b-42d3-a456-426614177002", revisionId: "msrev_123e4567-e89b-42d3-a456-426614177012",
  body: "没有用户同意时不要碰代理和 VPS 配置。", scope: { kind: "global" } });
const devbox = makeCanonicalMemory({ memoryId: "msmem_123e4567-e89b-42d3-a456-426614177003", revisionId: "msrev_123e4567-e89b-42d3-a456-426614177013",
  body: "排查 devbox 故障时先登录检查进程和内存。", scope: { kind: "global" } });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "memstore-instructions-"));
  directories.push(root);
  const runtimeRoot = join(root, "runtime");
  const vaultRoot = join(root, "vault");
  await mkdir(runtimeRoot, { recursive: true });
  await mkdir(vaultRoot, { recursive: true });
  await writeFile(join(runtimeRoot, "config.toml"), "schema_version = 1\n");
  for (const memory of [chinese, proxy, devbox]) await writeCanonicalMemory({ vaultRoot, runtimeRoot, actor: "human", memory });
  const claude = join(root, ".claude", "CLAUDE.md");
  const codex = join(root, ".codex", "AGENTS.md");
  await mkdir(join(root, ".claude"));
  await mkdir(join(root, ".codex"));
  await writeFile(claude, "# 全局规则\n\n## 不要碰代理\n\n没有同意不要碰代理配置。\n");
  await writeFile(codex, "# Global\n\n## Proxy\n\nDo not touch proxy settings without consent.\n");
  return { runtimeRoot, vaultRoot, claude, codex };
}

/** Judges the Chinese rule missing everywhere, the proxy rule present, the devbox note not universal. */
function judgeModel(calls: { rules: string[] }[], fail = false): Pick<DreamModel, "judgeInstructions"> {
  return {
    judgeInstructions: (request) => {
      calls.push({ rules: request.rules.map((rule) => rule.text) });
      // A file that already states the Chinese rule covers it.
      const states = (fileId: string) => request.files.find((file) => file.id === fileId)?.text.includes("中文回复") === true;
      if (fail) return Promise.reject(new Error("network down"));
      const results: InstructionJudgment[] = request.rules.map((rule) => {
        const universal = !rule.text.includes("devbox");
        const missing = rule.text.includes("中文");
        return { id: rule.id, applies_everywhere: universal, reason: "test",
          files: request.files.map((file) => {
            const lacks = universal && missing && !states(file.id);
            return { file: file.id, covered: !lacks,
              merge_into: lacks && file.path.includes(".codex") ? "Personality and Behavior" : "",
              proposal: lacks ? `${file.path.includes(".codex") ? "Codex" : "Claude Code"}: reply in Chinese` : "" };
          }) };
      });
      return Promise.resolve({ results, usage: { tokens: 10, seconds: 1 } });
    }
  };
}

test("only a rule for every session that a file lacks is suggested, once per change of input", async () => {
  const { runtimeRoot, vaultRoot, claude, codex } = await fixture();
  const calls: { rules: string[] }[] = [];
  const base = { runtimeRoot, vaultRoot, files: [claude, codex], model: judgeModel(calls) };
  const first = await refreshInstructionSuggestions({ ...base, now: "2026-11-20T03:00:00.000Z" });
  expect(first.outcome).toBe("judged");
  expect(first.state.suggestions.map((suggestion) => suggestion.memoryId)).toEqual([chinese.memoryId]);
  expect(first.state.suggestions[0]?.files).toEqual([
    { path: claude, mergeInto: "", text: "Claude Code: reply in Chinese" },
    { path: codex, mergeInto: "Personality and Behavior", text: "Codex: reply in Chinese" }
  ]);

  // Nothing changed: no model call.
  expect((await refreshInstructionSuggestions({ ...base, now: "2026-11-20T04:00:00.000Z" })).outcome).toBe("current");
  expect(calls).toHaveLength(1);

  // An edited file reopens only the rule still suggested for it; the suggestion keeps when it was first made.
  await writeFile(codex, "# Global\n\n## Proxy\n\nDo not touch proxy settings without consent.\n\nBe concise.\n");
  const second = await refreshInstructionSuggestions({ ...base, now: "2026-11-21T03:00:00.000Z" });
  expect(second.outcome).toBe("judged");
  expect(calls).toHaveLength(2);
  expect(calls[1]?.rules).toEqual([chinese.body]);
  expect(second.state.suggestions[0]?.firstSuggestedAt).toBe("2026-11-20T03:00:00.000Z");

  // The digest lists a suggestion in the window it was first made, and not again.
  const ref = (await readCanonicalMemory({ runtimeRoot, vaultRoot, memoryId: chinese.memoryId }))?.memory.memoryRef;
  const day = await dreamDigest({ runtimeRoot, vaultRoot, since: "2026-11-19T03:00:00.000Z", now: "2026-11-20T03:30:00.000Z", timeZone: "Asia/Shanghai" });
  expect(day.instructionSuggestions).toBe(1);
  // The scheduled digest sends nothing for these phrases; a digest with suggestions avoids them.
  expect(day.text).toContain("有 1 条规则建议写进全局指令文件");
  expect(day.text).not.toMatch(/没有改动记忆|没有新写入或修订/u);
  expect(day.text).toContain(`- M:${String(ref)} 默认用中文回复用户`);
  expect(day.text).toContain(`写进 \`${codex}\`（并入「Personality and Behavior」）：Codex: reply in Chinese`);
  const next = await dreamDigest({ runtimeRoot, vaultRoot, since: "2026-11-20T03:30:00.000Z", now: "2026-11-21T03:30:00.000Z", timeZone: "Asia/Shanghai" });
  expect(next.instructionSuggestions).toBe(0);
  expect(next.text).toBe("MemStore 11-21：dreaming 没有改动记忆。");

  // A dismissed rule is neither suggested nor sent to the judge again.
  await dismissInstructionSuggestion({ runtimeRoot, memoryRef: Number(ref), now: "2026-11-21T05:00:00.000Z" });
  expect((await readInstructionSuggestions(runtimeRoot)).suggestions).toEqual([]);
  const third = await refreshInstructionSuggestions({ ...base, now: "2026-11-22T03:00:00.000Z", force: true });
  expect(third.outcome).toBe("judged");
  expect(calls.at(-1)?.rules.some((text) => text.includes("中文"))).toBe(false);
  expect(third.state.suggestions).toEqual([]);
});

test("a failed judgment is recorded and retried the next night, never thrown", async () => {
  const { runtimeRoot, vaultRoot, claude, codex } = await fixture();
  const calls: { rules: string[] }[] = [];
  const failing = { runtimeRoot, vaultRoot, files: [claude, codex], model: judgeModel(calls, true) };
  const failed = await refreshInstructionSuggestions({ ...failing, now: "2026-11-20T03:00:00.000Z" });
  expect(failed.outcome).toBe("failed");
  expect(failed.state).toMatchObject({ failedAt: "2026-11-20T03:00:00.000Z", failure: "network down" });
  expect((await refreshInstructionSuggestions({ ...failing, now: "2026-11-20T05:00:00.000Z" })).outcome).toBe("waiting_after_failure");
  expect(calls).toHaveLength(1);
  const retried = await refreshInstructionSuggestions({ ...failing, model: judgeModel(calls), now: "2026-11-21T03:00:00.000Z" });
  expect(retried.outcome).toBe("judged");
  expect(retried.state.suggestions).toHaveLength(1);
  expect(retried.state.failedAt).toBeUndefined();
});

test("a file edit reopens only rules still suggested for that file; new rules, new files and --refresh are judged", async () => {
  const { runtimeRoot, vaultRoot, claude, codex } = await fixture();
  const calls: { rules: string[] }[] = [];
  const base = { runtimeRoot, vaultRoot, model: judgeModel(calls) };
  await refreshInstructionSuggestions({ ...base, files: [claude, codex], now: "2026-12-09T03:00:00.000Z" });
  expect(calls[0]?.rules).toHaveLength(3);

  // Compressing a file the user maintains, even dropping a covered rule, reopens nothing.
  await writeFile(claude, "# 全局规则\n\n- 只留最必要的约束。\n");
  const compressed = await refreshInstructionSuggestions({ ...base, files: [claude, codex], now: "2026-12-09T04:00:00.000Z" });
  expect(compressed.outcome).toBe("judged");
  expect(calls).toHaveLength(2);
  expect(calls[1]?.rules).toEqual([chinese.body]);

  // Writing the suggested rule into one file clears it for that file only.
  await writeFile(claude, "# 全局规则\n\n- 默认中文回复。\n");
  const written = await refreshInstructionSuggestions({ ...base, files: [claude, codex], now: "2026-12-09T05:00:00.000Z" });
  expect(calls[2]?.rules).toEqual([chinese.body]);
  expect(written.state.suggestions.map((suggestion) => suggestion.files.map((file) => file.path))).toEqual([[codex]]);

  // Untouched rules and files: no call; the judgments are kept per rule.
  expect((await refreshInstructionSuggestions({ ...base, files: [claude, codex], now: "2026-12-09T06:00:00.000Z" })).outcome).toBe("current");
  expect(calls).toHaveLength(3);
  const saved = JSON.parse(await readFile(instructionSuggestionsPath(runtimeRoot), "utf8")) as { judgments: Record<string, { appliesEverywhere: boolean; files: object }> };
  expect(saved.judgments[devbox.memoryId]).toMatchObject({ appliesEverywhere: false, files: {} });

  // A newly configured file is judged only for the rules that hold everywhere.
  const gemini = join(runtimeRoot, "..", ".gemini", "AGENTS.md");
  await mkdir(join(runtimeRoot, "..", ".gemini"));
  await writeFile(gemini, "# Global\n");
  const added = await refreshInstructionSuggestions({ ...base, files: [claude, codex, gemini], now: "2026-12-09T07:00:00.000Z" });
  expect(added.outcome).toBe("judged");
  expect(calls[3]?.rules.sort()).toEqual([chinese.body, proxy.body].sort());
  expect(added.state.suggestions[0]?.files.map((file) => file.path)).toEqual([codex, gemini]);

  // Refiling a rule (a new revision with the same text) reopens nothing; changing its text does.
  const refiled = { ...makeCanonicalMemory({ memoryId: proxy.memoryId, body: proxy.body, scope: { kind: "global" },
    revisionId: "msrev_123e4567-e89b-42d3-a456-426614177022", primaryCategory: "failure_recovery_hazard", categoryTags: ["failure_recovery_hazard"] }), predecessorRevisionId: proxy.revisionId };
  const identity = async (): Promise<string> => {
    const loaded = await readCanonicalMemory({ runtimeRoot, vaultRoot, memoryId: proxy.memoryId });
    if (loaded === undefined) throw new Error("proxy rule missing");
    return loaded.contentIdentity;
  };
  await writeCanonicalMemory({ runtimeRoot, vaultRoot, actor: "human", memory: refiled, expectedContentIdentity: await identity() });
  expect((await refreshInstructionSuggestions({ ...base, files: [claude, codex, gemini], now: "2026-12-09T08:00:00.000Z" })).outcome).toBe("current");
  const revised = { ...makeCanonicalMemory({ memoryId: proxy.memoryId, body: "没有用户同意时不要碰代理、VPS 和隧道配置。", scope: { kind: "global" },
    revisionId: "msrev_123e4567-e89b-42d3-a456-426614177023" }), predecessorRevisionId: refiled.revisionId };
  await writeCanonicalMemory({ runtimeRoot, vaultRoot, actor: "human", memory: revised, expectedContentIdentity: await identity() });
  await refreshInstructionSuggestions({ ...base, files: [claude, codex, gemini], now: "2026-12-09T09:00:00.000Z" });
  expect(calls[4]?.rules).toEqual([revised.body]);

  // --refresh judges every rule against every file again.
  await refreshInstructionSuggestions({ ...base, files: [claude, codex, gemini], now: "2026-12-09T10:00:00.000Z", force: true });
  expect(calls[5]?.rules).toHaveLength(3);
});

test("state written before ADR-0198 keeps its dismissals and is judged in full once", async () => {
  const { runtimeRoot, vaultRoot, claude, codex } = await fixture();
  await mkdir(join(runtimeRoot, "state"), { recursive: true });
  await writeFile(instructionSuggestionsPath(runtimeRoot), JSON.stringify({ version: 1, inputKey: "old", judgedAt: "2026-12-08T19:30:08.000Z",
    suggestions: [], dismissed: { [devbox.memoryId]: "2026-12-08T22:05:00.000Z" }, firstSeen: { [chinese.memoryId]: "2026-11-19T19:00:00.000Z" } }));
  const calls: { rules: string[] }[] = [];
  const base = { runtimeRoot, vaultRoot, files: [claude, codex], model: judgeModel(calls) };
  const first = await refreshInstructionSuggestions({ ...base, now: "2026-12-09T03:00:00.000Z" });
  expect(first.outcome).toBe("judged");
  expect(calls[0]?.rules.sort()).toEqual([chinese.body, proxy.body].sort());
  expect(first.state.dismissed).toEqual({ [devbox.memoryId]: "2026-12-08T22:05:00.000Z" });
  expect(first.state.suggestions[0]?.firstSuggestedAt).toBe("2026-11-19T19:00:00.000Z");
  expect((await refreshInstructionSuggestions({ ...base, now: "2026-12-09T04:00:00.000Z" })).outcome).toBe("current");
});
