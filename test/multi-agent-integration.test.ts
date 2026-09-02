import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { defaultMultiAgentConfig, type MultiAgentConfigController } from "../src/sakura/features/multi-agent/config.js";
import { MultiAgentCoordinator } from "../src/sakura/features/multi-agent/coordinator.js";
import { registerMultiAgentTool } from "../src/sakura/features/multi-agent/tool.js";
import { JsonlMultiAgentTraceStore } from "../src/sakura/features/multi-agent/trace.js";
import type { SubagentResult, SubagentRunInput, SubagentRunner } from "../src/sakura/features/multi-agent/types.js";
import { isSakuraMutationTool } from "../src/sakura/workflow/policy.js";
import { createMultiAgentProgress } from "../src/pi/multi-agent-progress.js";

test("runs two Scouts concurrently before Planner and emits one bounded sanitized parent result", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "sakura-multi-integration-"));
  try {
    let lease: any;
    let running = 0;
    let maximum = 0;
    let disposed = 0;
    const starts: string[] = [];
    const runner: SubagentRunner = {
      async run(input) {
        starts.push(input.task.id);
        assert.equal(lease?.status, "active");
        assert.equal(isSakuraMutationTool("write"), true);
        if (input.task.role === "planner") assert.deepEqual(input.priorResults.map((entry) => entry.taskId), ["scout-a", "scout-b"]);
        running += 1;
        maximum = Math.max(maximum, running);
        try {
          input.onProgress({ summary: `reading ${input.task.id}`, usage: { turns: 1, tokens: 10, elapsedMs: 1 } });
          await new Promise((resolve) => setTimeout(resolve, input.task.role === "scout" ? 10 : 1));
          return completed(input, input.task.id === "scout-a" ? "api_key=super-secret" : input.task.id);
        } finally {
          running -= 1;
          disposed += 1;
        }
      },
    };
    const coordinator = new MultiAgentCoordinator({
      workspace: process.cwd(),
      lease: {
        snapshot: { stage: "implementing" },
        async acquireMultiAgentLease(batchId, ownerId, taskIds) {
          lease = { version: 1, batchId, ownerId, taskIds, status: "active", acquiredAt: new Date().toISOString() };
          return lease;
        },
        async releaseMultiAgentLease() { lease = undefined; },
      },
      config: configController(),
      runner,
      traceStore: new JsonlMultiAgentTraceStore(agentDir),
      ownerId: "integration-owner",
      createBatchId: () => "integration-batch",
    });
    let registered: any;
    registerMultiAgentTool({ registerTool(tool: unknown) { registered = tool; } } as any, process.cwd(), {
      snapshot: { stage: "implementing", changedFiles: [] },
    }, coordinator, createMultiAgentProgress);
    const updates: any[] = [];
    const result = await registered.execute({
      params: { tasks: [
        { id: "scout-a", role: "scout", task: "inspect A" },
        { id: "scout-b", role: "scout", task: "inspect B" },
        { id: "planner", role: "planner", task: "plan", dependsOn: ["scout-a", "scout-b"] },
      ] },
      context: {
        model: { current: "test/parent", thinking: "medium", available: ["test/parent"] },
        update: (partial: any) => updates.push(partial),
      },
    });

    assert.equal(maximum, 2);
    assert.deepEqual(starts.slice(0, 2).sort(), ["scout-a", "scout-b"]);
    assert.equal(starts[2], "planner");
    assert.equal(disposed, 3);
    assert.equal(lease, undefined);
    assert.ok(updates.length > 0);
    assert.equal(updates.every((update) => update.details.tasks.length === 3), true);
    assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") < 48 * 1024);

    const traceFile = (await readdir(agentDir, { recursive: true })).find((file) => file.endsWith("integration-batch.jsonl"));
    assert.ok(traceFile);
    const trace = await readFile(join(agentDir, traceFile), "utf8");
    assert.match(trace, /"selection"/u);
    assert.match(trace, /"usage"/u);
    assert.match(trace, /"batch_completed"/u);
    assert.match(trace, /"lease_released"/u);
    assert.doesNotMatch(trace, /super-secret/u);
    assert.doesNotMatch(trace, /"messages"/u);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("returns partial failure and settles cancellation or batch timeout", async () => {
  const partial = coordinatorFor({
    async run(input) { return completed(input, input.task.id, input.task.id === "bad" ? "failed" : "completed"); },
  });
  const partialResult = await partial.run(runOptions([
    { id: "bad", role: "scout", task: "bad", dependsOn: [] },
    { id: "good", role: "scout", task: "good", dependsOn: [] },
  ]));
  assert.equal(partialResult.status, "partial");

  const hanging: SubagentRunner = {
    async run(input) {
      await new Promise<void>((_resolve, reject) => input.signal.addEventListener("abort", () => reject(input.signal.reason), { once: true }));
      return completed(input, "unreachable");
    },
  };
  const timed = coordinatorFor(hanging, 5);
  assert.equal((await timed.run(runOptions([{ id: "timeout", role: "scout", task: "wait", dependsOn: [] }]))).status, "cancelled");

  const cancelled = coordinatorFor(hanging);
  const controller = new AbortController();
  const pending = cancelled.run({ ...runOptions([{ id: "cancel", role: "scout", task: "wait", dependsOn: [] }]), signal: controller.signal });
  controller.abort(new Error("Esc"));
  assert.equal((await pending).status, "cancelled");
});

function completed(input: SubagentRunInput, summary: string, status: SubagentResult["status"] = "completed"): SubagentResult {
  return {
    taskId: input.task.id,
    role: input.task.role,
    status,
    summary,
    evidence: [],
    risks: [],
    recommendations: [],
    usage: { turns: 1, tokens: 10, elapsedMs: 1 },
    selection: input.selection,
  };
}

function configController(batchTimeoutMs = 300_000): MultiAgentConfigController {
  const config = defaultMultiAgentConfig();
  config.limits.batchTimeoutMs = batchTimeoutMs;
  return { getConfig: () => structuredClone(config), getError: () => undefined, setEnabled: async () => {}, setTier: async () => {}, clearTier: async () => {} };
}

function coordinatorFor(runner: SubagentRunner, batchTimeoutMs = 300_000): MultiAgentCoordinator {
  return new MultiAgentCoordinator({
    workspace: process.cwd(),
    lease: {
      snapshot: { stage: "intake" },
      async acquireMultiAgentLease(batchId, ownerId, taskIds) { return { version: 1, batchId, ownerId, taskIds, status: "active", acquiredAt: new Date().toISOString() }; },
      async releaseMultiAgentLease() {},
    },
    config: configController(batchTimeoutMs),
    runner,
    traceStore: { start: async (workspace, batchId) => ({ batchId, record: async () => {} }) },
  });
}

function runOptions(tasks: Array<{ id: string; role: "scout"; task: string; dependsOn: string[] }>) {
  return {
    source: "automatic" as const,
    request: { tasks },
    gate: { stage: "intake" as const, hasDiff: false, cancelled: false },
    modelContext: { parentModel: "test/parent", parentThinking: "medium" as const, availableModels: [{ reference: "test/parent" }] },
  };
}
