import assert from "node:assert/strict";
import test from "node:test";

import { defaultMultiAgentConfig } from "../src/sakura/features/multi-agent/config.js";
import { classifyDifficulty, selectSubagentModel } from "../src/sakura/features/multi-agent/selection.js";

const light = { files: 1, modules: 1, ambiguity: false, crossLayer: false, highRisk: false, diffLines: 0, evidenceDepth: 1 };
const deep = { files: 8, modules: 4, ambiguity: true, crossLayer: true, highRisk: true, diffLines: 500, evidenceDepth: 3 };
const availableModels = [{ reference: "parent/model" }, { reference: "fast/model" }, { reference: "deep/model" }];

test("classifies subagent difficulty deterministically", () => {
  assert.equal(classifyDifficulty(light), "light");
  assert.equal(classifyDifficulty(deep), "deep");
});

test("selects user, policy, automatic, default, and inherited routes in priority order", () => {
  const roleConfig = defaultMultiAgentConfig().roles.scout;
  const base = { roleConfig, features: light, parent: { model: "parent/model", thinking: "medium" as const }, availableModels };
  assert.deepEqual(selectSubagentModel({ ...base, userOverride: { tier: "deep", model: "deep/model", thinking: "high" } }), {
    tier: "deep", model: "deep/model", thinking: "high", reason: "user override",
  });
  assert.equal(selectSubagentModel({ ...base, forcedRoleTier: "standard" }).reason, "role policy");
  assert.equal(selectSubagentModel(base).reason, "automatic difficulty");
  const { features: _features, ...withoutFeatures } = base;
  assert.equal(selectSubagentModel(withoutFeatures).reason, "role default");
  assert.equal(selectSubagentModel(base).model, "parent/model");
});

test("fails visibly for an explicit unavailable configured model", () => {
  const roleConfig = {
    ...defaultMultiAgentConfig().roles.reviewer,
    tiers: { deep: { model: "missing/model", thinking: "high" as const } },
  };
  assert.throws(() => selectSubagentModel({
    roleConfig,
    features: deep,
    parent: { model: "parent/model", thinking: "medium" },
    availableModels,
  }), /not available/i);
});
