import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  inspectSakuraProviderConfig,
  migrateSakuraProviderConfig,
  renderSakuraProviderConfigReport,
  validateSakuraProviderConfig,
} from "../src/sakura/runtime/provider-config.js";
import { createSakuraExtension } from "../src/pi/compatibility.js";

test("validates Sakura models.json without exposing provider secrets", () => {
  const result = validateSakuraProviderConfig({
    providers: {
      deepseek: {
        name: "DeepSeek",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-secret-value",
        api: "openai-completions",
        headers: { Authorization: "Bearer secret-header" },
        models: [{ id: "deepseek-chat", name: "DeepSeek Chat", input: ["text"] }],
      },
    },
  });

  assert.equal(result.valid, true);
  assert.equal(result.providerCount, 1);
  assert.equal(result.modelCount, 1);
  assert.match(renderSakuraProviderConfigReport(result), /DeepSeek/);
  assert.doesNotMatch(renderSakuraProviderConfigReport(result), /sk-secret-value|secret-header/u);
});

test("provider config reports hide the local models.json path", () => {
  const report = validateSakuraProviderConfig(
    { providers: {} },
    "/Users/tester/ai-tasks/pi-agent/sakura/models.json",
  );

  const rendered = renderSakuraProviderConfigReport(report);
  assert.match(rendered, /文件：\[PATH REDACTED\]/u);
  assert.doesNotMatch(rendered, /\/Users\/tester\/ai-tasks\/pi-agent\/sakura/u);
});

test("reports invalid provider and model fields with stable paths", () => {
  const result = validateSakuraProviderConfig({
    providers: {
      broken: {
        baseUrl: "not-a-url",
        models: [{ id: "" }, { id: "duplicate" }, { id: "duplicate" }],
      },
    },
  });

  assert.equal(result.valid, false);
  assert.ok(result.errors.some(({ path }) => path === "providers.broken.baseUrl"));
  assert.ok(result.errors.some(({ path }) => path === "providers.broken.models[0].id"));
  assert.ok(result.errors.some(({ path }) => path === "providers.broken.models[2].id"));
});

test("inspects missing or malformed Sakura config without throwing", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-provider-config-"));
  try {
    const missing = await inspectSakuraProviderConfig(root);
    assert.equal(missing.status, "missing");
    await writeFile(join(root, "models.json"), "{broken\n");
    const invalid = await inspectSakuraProviderConfig(root);
    assert.equal(invalid.status, "invalid");
    assert.ok(invalid.errors.length > 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("migrates a valid Pi models.json once and refuses overwrite by default", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-provider-config-"));
  const source = join(root, "pi");
  const target = join(root, "sakura");
  await mkdir(source, { recursive: true });
  await mkdir(target, { recursive: true });
  await writeFile(join(source, "models.json"), JSON.stringify({ providers: { local: { baseUrl: "http://localhost:11434/v1", api: "openai-completions", models: [{ id: "llama" }] } } }));
  try {
    const migrated = await migrateSakuraProviderConfig(target, source);
    assert.equal(migrated.status, "migrated");
    assert.deepEqual(JSON.parse(await readFile(join(target, "models.json"), "utf8")), { providers: { local: { baseUrl: "http://localhost:11434/v1", api: "openai-completions", models: [{ id: "llama" }] } } });
    assert.equal((await stat(join(target, "models.json"))).mode & 0o777, 0o600);

    await writeFile(join(target, "models.json"), "{\"providers\":{}}\n");
    const skipped = await migrateSakuraProviderConfig(target, source);
    assert.equal(skipped.status, "skipped");
    assert.equal(JSON.parse(await readFile(join(target, "models.json"), "utf8")).providers.local, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("/sakura-config exposes validation and explicit migration without implicit writes", async () => {
  const commands = new Map<string, { handler: (args: string, ctx: { ui: { notify(message: string, type?: string): void } }) => Promise<void> }>();
  const notifications: Array<{ message: string; type: string | undefined }> = [];
  const pi = {
    registerTool: () => undefined,
    registerCommand: (name: string, command: { handler: (args: string, ctx: { ui: { notify(message: string, type?: string): void } }) => Promise<void> }) => commands.set(name, command),
    on: () => undefined,
  };
  const factory = createSakuraExtension("/workspace", {} as never, {
    persistThemeSettings: async () => undefined,
    providerConfig: {
      inspect: async () => validateSakuraProviderConfig({ providers: {} }),
      migrate: async () => ({
        status: "skipped" as const,
        sourcePath: "/pi/models.json",
        destinationPath: "/sakura/models.json",
        report: validateSakuraProviderConfig({ providers: {} }),
        message: "Sakura models.json 已存在，默认不覆盖。",
      }),
    },
  });
  factory(pi as never);
  const command = commands.get("sakura-config");
  assert.ok(command);
  await command.handler("validate", { ui: { notify: (message, type) => notifications.push({ message, type }) } });
  await command.handler("migrate /pi", { ui: { notify: (message, type) => notifications.push({ message, type }) } });
  await command.handler("migrate", { ui: { notify: (message, type) => notifications.push({ message, type }) } });
  assert.equal(notifications[0]?.type, "info");
  assert.match(notifications[1]?.message ?? "", /默认不覆盖/);
  assert.equal(notifications[2]?.type, "error");
});
