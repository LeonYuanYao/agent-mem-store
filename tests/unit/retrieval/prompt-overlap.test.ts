import { expect, test } from "vitest";

import {
  containmentRatio,
  extractOverlapUnits,
  isMemoryAlreadyInPrompt
} from "../../../src/retrieval/prompt-overlap.js";

test("detects memories whose rules are already explicitly stated in a scheduled-task prompt", () => {
  const prompt = [
    "这是周一到周五 09:00 的 MemStore 记忆整理简报任务。",
    "1. 执行 memstore dream digest。",
    "2. 如果输出包含「没有改动记忆」或「没有新写入或修订」，不发送任何消息。",
    "3. 否则把输出原样保存到 /Users/bytedance/Documents/projects/AgentScratchpad/tmp/memstore-digest-today.md。",
    "5. 结束前清理：不管发送成功还是失败，都删除 /Users/bytedance/Documents/projects/AgentScratchpad/tmp/memstore-digest-today.md；本次运行另外建的临时文件或临时文档也一并删除。确认文件已不存在后再给最终回复。"
  ].join(" ");
  const promptUnits = extractOverlapUnits(prompt);
  const cleanupMemory = "AgentScratchpad 的 MemStore 简报任务结束时，无论发送成功或失败，都要删除本次创建的简报文件及其他临时文件或临时文档，并确认简报文件已不存在。";
  expect(isMemoryAlreadyInPrompt(promptUnits, cleanupMemory, cleanupMemory)).toBe(true);
});

test("preserves memories whose full standard text adds concrete steps or caveats not in the prompt", () => {
  const prompt = "这是 personal-copilot 的工作日晨间简报定时任务。请按 references/daily-brief.md 执行：1. 飞书读取一律用本机个人 profile 的用户身份：lark-cli --profile cli_aa89067c --as user。2. 简报里不写私人安排；正文不写真实人名，只用代号。";
  const promptUnits = extractOverlapUnits(prompt);
  const compact = "personal-copilot 定时任务调用飞书时必须使用本机个人 profile 和 --as user。";
  const richStandard = `${compact} 额外坑点：在 zsh 子脚本里不能把多个 flag 拼进单个字符串变量，否则 word splitting 不生效导致 lark-cli 参数解析失败；必须封装为 shell 函数并校验 stdout 的 exit code 与 stderr 中的 token_expired 刷新流程。`;
  expect(isMemoryAlreadyInPrompt(promptUnits, compact, compact)).toBe(true);
  expect(isMemoryAlreadyInPrompt(promptUnits, compact, richStandard)).toBe(false);
});

test("preserves diagnostic or novel factual memories that merely share topic terms with a long user prompt", () => {
  const prompt = "查一下我刚才就一个 codex 会话的飞书消息收到了下面的警告，和我们之前做的 adopt 会话追问的改动有关吗？警告消息：这条消息已经发给 Codex，但它的会话记录（transcript）里一直没出现这一轮，botmux 采集不到本轮回复。";
  const promptUnits = extractOverlapUnits(prompt);
  const diagnosticMemory = "普通 tmux adopt 路径桥接原终端，不会自动连接原 Codex 会话的 App Server RPC。";
  expect(isMemoryAlreadyInPrompt(promptUnits, diagnosticMemory, diagnosticMemory)).toBe(false);
  expect(containmentRatio(extractOverlapUnits(diagnosticMemory), promptUnits)).toBeLessThan(0.45);
});

test("does not suppress very short memories below the minimum unit count", () => {
  const prompt = "Please run pnpm typecheck and pnpm lint on MemStore before committing any retrieval or dreaming changes to main.";
  const promptUnits = extractOverlapUnits(prompt);
  expect(isMemoryAlreadyInPrompt(promptUnits, "Run pnpm typecheck and pnpm lint before committing.")).toBe(false);
});
