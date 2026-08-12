import assert from "node:assert/strict";
import test from "node:test";

import { defaultMultiAgentConfig } from "../src/sakura/features/multi-agent/config.js";
import { MultiAgentCoordinator } from "../src/sakura/features/multi-agent/coordinator.js";
import type { MultiAgentBatchTrace, MultiAgentTraceStore } from "../src/sakura/features/multi-agent/trace.js";
import type { MultiAgentConfigController } from "../src/sakura/features/multi-agent/config.js";
import type { SubagentRunInput, SubagentRunner } from "../src/sakura/features/multi-agent/types.js";

function configController(): MultiAgentConfigController {
  const config = defaultMultiAgentConfig();
  return { getConfig: () => structuredClone(config), getError: () => undefined, setEnabled: async () => undefined, setTier: async () => undefined, clearTier: async () => undefined };
}

function successfulRunner(events: string[]): SubagentRunner {
  return { async run(input: SubagentRunInput) { events.push("runner:run"); return { taskId: input.task.id, role: input.task.role, status: "completed", summary: "done", evidence: [], risks: [], recommendations: [], usage: { turns: 1, tokens: 1, elapsedMs: 1 }, selection: input.selection }; } };
}

function harness(options: { releaseFails?: boolean; runner?: SubagentRunner } = {}) {
  const events: string[] = [];
  const trace: MultiAgentBatchTrace = { batchId: "batch-1", record: async (type) => { events.push(`trace:${type}`); } };
  const traceStore: MultiAgentTraceStore = { start: async () => { events.push("trace:start"); return trace; } };
  const lease = {
    snapshot: { stage: "intake" as const },
    async acquireMultiAgentLease() { events.push("lease:acquire"); return { version: 1 as const, batchId: "batch-1", ownerId: "owner-1", taskIds: ["s1"], status: "active" as const, acquiredAt: new Date().toISOString() }; },
    async releaseMultiAgentLease() { events.push("lease:release"); if (options.releaseFails) throw new Error("release failed"); },
  };
  const coordinator = new MultiAgentCoordinator({ workspace: "/workspace", lease, config: configController(), runner: options.runner ?? successfulRunner(events), traceStore, ownerId: "owner-1", createBatchId: () => "batch-1" });
  return { coordinator, events };
}

const runOptions = {
  source: "automatic" as const,
  request: { tasks: [{ id: "s1", role: "scout" as const, task: "inspect", dependsOn: [] }] },
  gate: { stage: "intake" as const, hasDiff: false, cancelled: false },
  modelContext: { parentModel: "parent/model", parentThinking: "medium" as const, availableModels: [{ reference: "parent/model" }] },
};

test("validates, leases, traces, runs, and releases in safe order", async () => {
  const { coordinator, events } = harness();
  const result = await coordinator.run(runOptions);
  assert.equal(result.status, "completed");
  assert.ok(events.indexOf("lease:acquire") < events.indexOf("trace:start"));
  assert.ok(events.indexOf("trace:start") < events.indexOf("runner:run"));
  assert.ok(events.indexOf("trace:batch_completed") < events.indexOf("lease:release"));
});

test("does not lease invalid work and remains fail-closed on release failure", async () => {
  const invalid = harness();
  await assert.rejects(invalid.coordinator.run({ ...runOptions, request: { tasks: [] } }), /one to six/i);
  assert.deepEqual(invalid.events, []);
  const failing = harness({ releaseFails: true });
  await assert.rejects(failing.coordinator.run(runOptions), /release failed/);
  assert.equal(failing.events.at(-1), "lease:release");
});

test("cancels an active batch and waits for child settlement", async () => {
  const runner: SubagentRunner = { async run(input) { await new Promise<void>((_resolve, reject) => input.signal.addEventListener("abort", () => reject(input.signal.reason), { once: true })); throw new Error("unreachable"); } };
  const { coordinator } = harness({ runner });
  const pending = coordinator.run(runOptions);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await coordinator.cancelActiveBatch("user cancelled"), true);
  assert.equal((await pending).status, "cancelled");
  assert.equal(coordinator.activeBatchId, undefined);
  assert.equal(await coordinator.cancelActiveBatch("again"), false);
});
