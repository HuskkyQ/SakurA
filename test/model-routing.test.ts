import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { Api, Model } from "@earendil-works/pi-ai";

import {
  classifySakuraTask,
  defaultSakuraRoutingConfig,
  loadSakuraRoutingConfig,
  normalizeSakuraRoutingConfig,
  saveSakuraRoutingConfig,
  selectSakuraFallback,
  selectSakuraRoute,
  selectStrategyModel,
  type SakuraRoutingConfig,
} from "../src/runtime/model-routing.js";

function model(provider: string, id: string, name = id, overrides: Partial<Model<Api>> = {}): Model<Api> {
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
    ...overrides,
  } as Model<Api>;
}

test("Sakura classifies common coding-agent prompts deterministically", () => {
  assert.equal(classifySakuraTask("请 review 这次新增的代码并指出问题"), "review");
  assert.equal(classifySakuraTask("修复登录接口的 bug"), "coding");
  assert.equal(classifySakuraTask("阅读项目并整理结构树"), "analysis");
  assert.equal(classifySakuraTask("你好，介绍一下你自己"), "general");
});

test("Sakura keeps routing disabled and removes malformed entries by default", () => {
  assert.deepEqual(normalizeSakuraRoutingConfig({
    enabled: "yes",
    routes: { coding: "deepseek/chat", unknown: "zai/glm" },
    fallbacks: ["zai/glm", "zai/glm", 1],
  }), defaultSakuraRoutingConfig());
});

test("Sakura route and fallback selection only return available, distinct models", () => {
  const primary = model("deepseek", "chat");
  const reviewer = model("zai", "reviewer");
  const fallback = model("openai", "fallback");
  const config: SakuraRoutingConfig = {
    version: 1,
    enabled: true,
    routes: { review: "zai/reviewer" },
    fallbacks: ["openai/fallback", "missing/model"],
  };

  assert.equal(selectSakuraRoute(config, "请 review 这段代码", [primary, reviewer], primary), reviewer);
  assert.equal(selectSakuraRoute(config, "请 review 这段代码", [primary], primary), undefined);
  assert.equal(selectSakuraFallback(config, primary, [primary, reviewer, fallback], new Set()), fallback);
  assert.equal(selectSakuraFallback(config, fallback, [primary, reviewer, fallback], new Set(["openai/fallback"])), undefined);
});

test("Sakura routing strategies choose deterministic cost and quality models", () => {
  const cheap = model("cheap", "small", "Cheap", {
    cost: { input: 0.000001, output: 0.000001, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_000,
    maxTokens: 4_000,
  });
  const quality = model("quality", "large", "Quality", {
    reasoning: true,
    cost: { input: 0.00002, output: 0.00004, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 256_000,
    maxTokens: 32_000,
  });
  assert.equal(selectStrategyModel("cost", [quality, cheap]), cheap);
  assert.equal(selectStrategyModel("quality", [cheap, quality]), quality);
  assert.equal(selectSakuraRoute({ version: 1, enabled: true, routes: {}, fallbacks: [], strategy: "cost" }, "普通任务", [quality, cheap], quality), cheap);
  assert.equal(selectStrategyModel(undefined, [quality, cheap]), undefined);
});

test("Sakura persists routing only inside its own agent directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-routing-"));
  const agentDir = join(root, "agent");
  await mkdir(agentDir, { recursive: true });
  const config: SakuraRoutingConfig = {
    version: 1,
    enabled: true,
    routes: { coding: "deepseek/chat" },
    fallbacks: ["zai/glm"],
  };

  try {
    await saveSakuraRoutingConfig(agentDir, config);
    assert.deepEqual(JSON.parse(await readFile(join(agentDir, "routing.json"), "utf8")), config);
    assert.deepEqual(await loadSakuraRoutingConfig(agentDir), { config, error: undefined });
    await writeFile(join(agentDir, "routing.json"), "{broken\n");
    const loaded = await loadSakuraRoutingConfig(agentDir);
    assert.deepEqual(loaded.config, defaultSakuraRoutingConfig());
    assert.match(loaded.error ?? "", /JSON/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
