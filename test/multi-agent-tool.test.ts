import assert from "node:assert/strict";
import test from "node:test";

import { createMultiAgentRenderer } from "../src/pi/multi-agent-render.js";
import { createMultiAgentProgress } from "../src/pi/multi-agent-progress.js";
import { registerMultiAgentTool } from "../src/sakura/features/multi-agent/tool.js";
import { createPiToolContext, createPiToolHarness } from "./helpers/pi-tool-host.js";

test("registers one sequential subagents tool and streams batch events", async () => {
  const calls: any[] = [];
  const coordinator = {
    async run(options: any) {
      calls.push(options);
      options.onEvent({ type: "started", taskId: "s1", selection: { tier: "light", model: "fake/model", thinking: "low", reason: "automatic difficulty" } });
      options.onEvent({ type: "progress", taskId: "s1", summary: "正在读取 src/pi/runtime.ts", usage: { turns: 0, tokens: 1, elapsedMs: 2 } });
      const result = { taskId: "s1", role: "scout", status: "completed", summary: "done", evidence: [], risks: [], recommendations: [], usage: { turns: 1, tokens: 2, elapsedMs: 3 }, selection: { tier: "light", model: "fake/model", thinking: "low", reason: "automatic difficulty" } };
      options.onEvent({ type: "completed", taskId: "s1", result });
      return { batchId: "batch-1", status: "completed", results: [result] };
    },
  };
  const harness = createPiToolHarness({ renderers: { subagents: createMultiAgentRenderer() } });
  registerMultiAgentTool(harness.registry, process.cwd(), { snapshot: { stage: "intake", changedFiles: [] } }, coordinator as any, createMultiAgentProgress);
  const tool = harness.tools.get("subagents")!;
  assert.equal(tool.executionMode, "sequential");
  assert.equal(typeof tool.renderResult, "function");
  const updates: any[] = [];
  const result = await tool.execute("call-1", { tasks: [{ id: "s1", role: "scout", task: "inspect" }] }, undefined, (update) => updates.push(update), createPiToolContext());
  assert.ok(updates.some((update) => update.details?.tasks?.[0]?.activity === "正在读取 src/pi/runtime.ts"));
  assert.equal(calls[0].modelContext.parentModel, "fake/model");
  assert.equal((result.details as { status?: string } | undefined)?.status, "completed");
});
