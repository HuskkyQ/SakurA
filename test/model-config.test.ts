import assert from "node:assert/strict";
import test from "node:test";

import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";

import {
  findSakuraModel,
  formatSakuraModelOption,
  listSakuraModelOptions,
  selectSakuraModel,
} from "../src/runtime/model-config.js";
import { createSakuraExtension } from "../src/workflow/extension.js";

function model(provider: string, id: string, name = id): Model<Api> {
  return {
    provider,
    id,
    name,
    api: "openai-completions",
    baseUrl: "https://example.test/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 16_384,
  } as Model<Api>;
}

test("Sakura model options expose provider/model references and sort deterministically", () => {
  const models = [
    model("zai", "glm-4", "GLM 4"),
    model("deepseek", "deepseek-chat", "DeepSeek Chat"),
  ];

  assert.deepEqual(listSakuraModelOptions(models, (provider) => provider === "zai" ? "Z.AI" : "DeepSeek"), [
    {
      value: "deepseek/deepseek-chat",
      label: "DeepSeek / DeepSeek Chat",
      provider: "deepseek",
      id: "deepseek-chat",
    },
    {
      value: "zai/glm-4",
      label: "Z.AI / GLM 4",
      provider: "zai",
      id: "glm-4",
    },
  ]);
  assert.equal(formatSakuraModelOption(models[0]!, "Z.AI"), "Z.AI / GLM 4");
});

test("Sakura disambiguates duplicate selector labels with canonical references", () => {
  const options = listSakuraModelOptions([
    model("provider-a", "same", "Shared"),
    model("provider-b", "same", "Shared"),
  ], () => "Shared Provider");

  assert.deepEqual(options.map(({ label, value }) => ({ label, value })), [
    { label: "Shared Provider / Shared [provider-a/same]", value: "provider-a/same" },
    { label: "Shared Provider / Shared [provider-b/same]", value: "provider-b/same" },
  ]);
});

test("Sakura resolves canonical, bare id, and display name references", () => {
  const deepseek = model("deepseek", "deepseek-chat", "DeepSeek Chat");
  const models = [deepseek, model("zai", "glm-4", "GLM 4")];

  assert.equal(findSakuraModel(models, "deepseek/deepseek-chat"), deepseek);
  assert.equal(findSakuraModel(models, "deepseek-chat"), deepseek);
  assert.equal(findSakuraModel(models, "DeepSeek Chat"), deepseek);
  assert.equal(findSakuraModel(models, "missing"), undefined);
});

test("Sakura refuses ambiguous model references and preserves the previous model on failure", async () => {
  const first = model("provider-a", "same", "Shared");
  const second = model("provider-b", "same", "Shared");
  let selected: Model<Api> | undefined = first;
  const session = {
    get model() {
      return selected;
    },
    setModel: async (next: Model<Api>) => {
      selected = next;
    },
  };

  await assert.rejects(selectSakuraModel(session, [first, second], "same"), /ambiguous/i);
  assert.equal(selected, first);
  await assert.rejects(selectSakuraModel(session, [first, second], "missing"), /not found/i);
  assert.equal(selected, first);
});

test("Sakura manual selection delegates to the session and returns the selected model", async () => {
  const first = model("deepseek", "deepseek-chat");
  const second = model("zai", "glm-4");
  let selected: Model<Api> | undefined = first;
  const calls: Model<Api>[] = [];
  const session = {
    get model() {
      return selected;
    },
    setModel: async (next: Model<Api>) => {
      calls.push(next);
      selected = next;
    },
  };

  const result = await selectSakuraModel(session, [first, second], "zai/glm-4");

  assert.equal(result, second);
  assert.deepEqual(calls, [second]);
  assert.equal(selected, second);
});

test("/sakura-model selects from Sakura's available provider catalog and persists through the controller", async () => {
  const first = model("deepseek", "deepseek-chat", "DeepSeek Chat");
  const second = model("zai", "glm-4", "GLM 4");
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
  const notifications: Array<{ message: string; type: "info" | "warning" | "error" | undefined }> = [];
  const selectedOptions: string[][] = [];
  const selectedModels: Model<Api>[] = [];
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
    options: {
      persistThemeSettings(): Promise<void>;
      modelController: { setModel(model: Model<Api>): Promise<void> };
    },
  ) => ExtensionFactory;
  createExtension("/workspace", {}, {
    persistThemeSettings: async () => undefined,
    modelController: {
      setModel: async (selected) => { selectedModels.push(selected); },
    },
  })(pi);

  const command = commands.get("sakura-model");
  assert.ok(command);
  await command.handler("", {
    model: first,
    modelRegistry: {
      refresh: async () => undefined,
      getAvailable: () => [first, second],
      getProviderDisplayName: (provider: string) => provider === "zai" ? "Z.AI" : "DeepSeek",
    },
    ui: {
      select: async (_title: string, options: string[]) => {
        selectedOptions.push(options);
        return "Z.AI / GLM 4";
      },
      notify: (message: string, type?: "info" | "warning" | "error") => notifications.push({ message, type }),
    },
  } as unknown as ExtensionCommandContext);

  assert.deepEqual(selectedOptions, [["DeepSeek / DeepSeek Chat", "Z.AI / GLM 4"]]);
  assert.deepEqual(selectedModels, [second]);
  assert.deepEqual(notifications, [{ message: "Sakura 模型已切换：zai/glm-4。", type: "info" }]);
});

test("/sakura-model keeps the current model when a requested model is unavailable", async () => {
  const current = model("deepseek", "deepseek-chat");
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
  const notifications: Array<{ message: string; type: "info" | "warning" | "error" | undefined }> = [];
  let setModelCalls = 0;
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
    options: {
      persistThemeSettings(): Promise<void>;
      modelController: { setModel(model: Model<Api>): Promise<void> };
    },
  ) => ExtensionFactory;
  createExtension("/workspace", {}, {
    persistThemeSettings: async () => undefined,
    modelController: {
      setModel: async () => { setModelCalls += 1; },
    },
  })(pi);

  const command = commands.get("sakura-model");
  assert.ok(command);
  await command.handler("missing-model", {
    model: current,
    modelRegistry: {
      refresh: async () => undefined,
      getAvailable: () => [current],
      getProviderDisplayName: (provider: string) => provider,
    },
    ui: {
      select: async () => "missing-model",
      notify: (message: string, type?: "info" | "warning" | "error") => notifications.push({ message, type }),
    },
  } as unknown as ExtensionCommandContext);

  assert.equal(setModelCalls, 0);
  assert.deepEqual(notifications, [{ message: "Sakura 模型未找到：missing-model。", type: "error" }]);
});
