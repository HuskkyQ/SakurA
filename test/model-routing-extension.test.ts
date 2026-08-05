import assert from "node:assert/strict";
import test from "node:test";

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";

import { createSakuraExtension } from "../src/workflow/extension.js";
import type { SakuraModelRoutingController } from "../src/runtime/model-routing.js";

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
    contextWindow: 128_000,
    maxTokens: 16_384,
  } as Model<Api>;
}

function setup(options: { routing: SakuraModelRoutingController; setModel?: (model: Model<Api>) => Promise<void> }) {
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
  const handlers = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
  const sentMessages: unknown[] = [];
  const pi = {
    registerTool: () => undefined,
    registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) => {
      commands.set(name, command);
    },
    on: (name: string, handler: (event: any, ctx: any) => Promise<unknown>) => {
      handlers.set(name, handler);
    },
    sendUserMessage: (message: unknown) => { sentMessages.push(message); },
  } as unknown as ExtensionAPI;
  const createExtension = createSakuraExtension as unknown as (
    workspace: string,
    coordinator: object,
    options: {
      persistThemeSettings(): Promise<void>;
      modelController: { setModel(model: Model<Api>): Promise<void> };
      modelRouting: SakuraModelRoutingController;
    },
  ) => ExtensionFactory;
  createExtension("/workspace", {}, {
    persistThemeSettings: async () => undefined,
    modelController: { setModel: options.setModel ?? (async () => undefined) },
    modelRouting: options.routing,
  })(pi);
  return { commands, handlers, sentMessages };
}

test("/sakura-routing toggles automatic routing and renders its current policy", async () => {
  let enabled = false;
  const notifications: string[] = [];
  const routing = {
    getConfig: () => ({ version: 1 as const, enabled, routes: { review: "zai/reviewer" }, fallbacks: ["deepseek/chat"] }),
    getError: () => undefined,
    setEnabled: async (value: boolean) => { enabled = value; },
    setRoute: async () => undefined,
    setFallbacks: async () => undefined,
    selectRoute: () => undefined,
    selectFallback: () => undefined,
  } satisfies SakuraModelRoutingController;
  const { commands } = setup({ routing });
  const command = commands.get("sakura-routing");
  assert.ok(command);
  const context = {
    modelRegistry: { getAvailable: () => [] },
    ui: { notify: (message: string) => notifications.push(message) },
  } as unknown as ExtensionCommandContext;

  await command.handler("on", context);
  assert.equal(enabled, true);
  await command.handler("", context);
  assert.match(notifications.at(-1) ?? "", /已开启/u);
  assert.match(notifications.at(-1) ?? "", /review=zai\/reviewer/u);
});

test("/sakura-routing persists a deterministic model selection strategy", async () => {
  let strategy: "manual" | "cost" | "quality" | "balanced" = "manual";
  const notifications: string[] = [];
  const routing = {
    getConfig: () => ({ version: 1 as const, enabled: true, routes: {}, fallbacks: [], ...(strategy === "manual" ? {} : { strategy }) }),
    getError: () => undefined,
    setEnabled: async () => undefined,
    setRoute: async () => undefined,
    setFallbacks: async () => undefined,
    setStrategy: async (value: typeof strategy) => { strategy = value; },
    selectRoute: () => undefined,
    selectFallback: () => undefined,
  } satisfies SakuraModelRoutingController;
  const { commands } = setup({ routing });
  const command = commands.get("sakura-routing");
  assert.ok(command);
  const context = {
    modelRegistry: { getAvailable: () => [] },
    ui: { notify: (message: string) => notifications.push(message) },
  } as unknown as ExtensionCommandContext;

  await command.handler("strategy cost", context);
  assert.equal(strategy, "cost");
  assert.match(notifications[0] ?? "", /cost/u);
});

test("Sakura automatically routes a prompt before the Agent Loop starts", async () => {
  const current = model("deepseek", "chat");
  const reviewer = model("zai", "reviewer");
  const notifications: string[] = [];
  const routing = {
    getConfig: () => ({ version: 1 as const, enabled: true, routes: { review: "zai/reviewer" }, fallbacks: [] }),
    getError: () => undefined,
    setEnabled: async () => undefined,
    setRoute: async () => undefined,
    setFallbacks: async () => undefined,
    selectRoute: (_prompt: string, models: readonly Model<Api>[], selected: Model<Api> | undefined) => selected === current && models.includes(reviewer) ? reviewer : undefined,
    selectFallback: () => undefined,
  } satisfies SakuraModelRoutingController;
  const selected: Model<Api>[] = [];
  const { handlers } = setup({ routing, setModel: async (next) => { selected.push(next); } });
  const handler = handlers.get("before_agent_start");
  assert.ok(handler);

  await handler({ prompt: "请 review 这次代码修改" }, {
    model: current,
    modelRegistry: { getAvailable: () => [current, reviewer] },
    ui: { notify: (message: string) => notifications.push(message) },
  });
  assert.deepEqual(selected, [reviewer]);
  assert.match(notifications[0] ?? "", /自动路由/u);
});

test("Sakura retries a deterministic provider failure with the next fallback model", async () => {
  const current = model("deepseek", "chat");
  const fallback = model("zai", "fallback");
  const selected: Model<Api>[] = [];
  const notifications: string[] = [];
  let attempted: readonly string[] = [];
  const routing = {
    getConfig: () => ({ version: 1 as const, enabled: false, routes: {}, fallbacks: ["zai/fallback"] }),
    getError: () => undefined,
    setEnabled: async () => undefined,
    setRoute: async () => undefined,
    setFallbacks: async () => undefined,
    selectRoute: () => undefined,
    selectFallback: (_current: Model<Api> | undefined, _models: readonly Model<Api>[], seen: ReadonlySet<string>) => {
      attempted = [...seen];
      return seen.has("zai/fallback") ? undefined : fallback;
    },
  } satisfies SakuraModelRoutingController;
  const { handlers, sentMessages } = setup({ routing, setModel: async (next) => { selected.push(next); } });
  const handler = handlers.get("agent_end");
  assert.ok(handler);

  await handler({ messages: [
    { role: "user", content: [{ type: "text", text: "继续处理" }] },
    { role: "assistant", content: [], stopReason: "error", errorMessage: "invalid api key" },
  ] }, {
    model: current,
    modelRegistry: { getAvailable: () => [current, fallback] },
    ui: { notify: (message: string) => notifications.push(message) },
  });
  assert.deepEqual(selected, [fallback]);
  assert.deepEqual(sentMessages, [[{ type: "text", text: "继续处理" }]]);
  assert.deepEqual(attempted, ["deepseek/chat"]);
  assert.match(notifications[0] ?? "", /备用模型/u);
});
