import assert from "node:assert/strict";
import test from "node:test";

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionFactory, SessionStats } from "@earendil-works/pi-coding-agent";

import { formatSakuraUsage, type SakuraUsageController } from "../src/runtime/usage.js";
import { createSakuraExtension } from "../src/workflow/extension.js";

function stats(): SessionStats {
  return {
    sessionFile: undefined,
    sessionId: "session-1",
    userMessages: 2,
    assistantMessages: 3,
    toolCalls: 4,
    toolResults: 4,
    totalMessages: 9,
    tokens: { input: 1_200, output: 800, cacheRead: 300, cacheWrite: 100, total: 2_400 },
    cost: 1.234567,
    contextUsage: { tokens: 6_000, contextWindow: 10_000, percent: 60 },
  };
}

function model(provider: string, id: string): Model<Api> {
  return {
    provider,
    id,
    name: id,
    api: "openai-completions",
    baseUrl: "https://example.test/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 10_000,
    maxTokens: 1_000,
  } as Model<Api>;
}

test("Sakura formats session tokens, cost, and context usage in Chinese", () => {
  const output = formatSakuraUsage(stats(), model("deepseek", "chat"));

  assert.match(output, /当前模型：deepseek\/chat/u);
  assert.match(output, /输入 1,200.*输出 800.*缓存读取 300.*缓存写入 100.*合计 2,400/u);
  assert.match(output, /费用：\$1\.234567/u);
  assert.match(output, /上下文：6,000 \/ 10,000 tokens（60%）/u);
  assert.match(output, /用户 2.*助手 3.*工具调用 4/u);
});

test("Sakura reports unknown context usage without inventing a percentage", () => {
  const { contextUsage: _contextUsage, ...value } = stats();
  const output = formatSakuraUsage(value);

  assert.match(output, /上下文：暂无数据/u);
  assert.doesNotMatch(output, /%/u);
});

test("/sakura-usage reads Pi session statistics through Sakura's runtime controller", async () => {
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
  const notifications: string[] = [];
  const usage: SakuraUsageController = { getSessionStats: () => stats() };
  const pi = {
    registerTool: () => undefined,
    registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) => {
      commands.set(name, command);
    },
    on: () => undefined,
  } as unknown as ExtensionAPI;
  const createExtension = createSakuraExtension as unknown as (
    workspace: string,
    coordinator: object,
    options: { persistThemeSettings(): Promise<void>; usageController: SakuraUsageController },
  ) => ExtensionFactory;
  createExtension("/workspace", {}, { persistThemeSettings: async () => undefined, usageController: usage })(pi);

  const command = commands.get("sakura-usage");
  assert.ok(command);
  await command.handler("", {
    model: model("deepseek", "chat"),
    ui: { notify: (message: string) => notifications.push(message) },
  } as unknown as ExtensionCommandContext);

  assert.equal(notifications.length, 1);
  assert.match(notifications[0] ?? "", /费用：\$1\.234567/u);
});
