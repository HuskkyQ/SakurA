import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createMultiAgentConfigController,
  defaultMultiAgentConfig,
  loadMultiAgentConfig,
  normalizeMultiAgentConfig,
  saveMultiAgentConfig,
} from "../src/sakura/features/multi-agent/config.js";

test("loads defaults when multi-agent.json is absent", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-multi-agent-config-"));
  try {
    assert.deepEqual(await loadMultiAgentConfig(root), { config: defaultMultiAgentConfig(), error: undefined });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects malformed and over-cap configuration without silently clamping", async () => {
  assert.throws(() => normalizeMultiAgentConfig({ version: 1, enabled: true, limits: { concurrency: 4 } }), /concurrency/i);
  const root = await mkdtemp(join(tmpdir(), "sakura-multi-agent-config-invalid-"));
  try {
    await writeFile(join(root, "multi-agent.json"), "{broken\n");
    const loaded = await loadMultiAgentConfig(root);
    assert.deepEqual(loaded.config, defaultMultiAgentConfig());
    assert.match(loaded.error ?? "", /读取失败|JSON/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("persists private normalized configuration and updates a live controller", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-multi-agent-config-save-"));
  try {
    const controller = createMultiAgentConfigController(root, { config: defaultMultiAgentConfig(), error: undefined });
    await controller.setTier("scout", "deep", { model: "provider/deep", thinking: "high" });
    await controller.setEnabled(false);
    assert.equal(controller.getConfig().enabled, false);
    assert.deepEqual(controller.getConfig().roles.scout.tiers.deep, { model: "provider/deep", thinking: "high" });
    assert.equal((await stat(join(root, "multi-agent.json"))).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(join(root, "multi-agent.json"), "utf8")), controller.getConfig());
    await controller.clearTier("scout", "deep");
    assert.equal(controller.getConfig().roles.scout.tiers.deep, undefined);
    await saveMultiAgentConfig(root, defaultMultiAgentConfig());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
