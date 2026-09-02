import assert from "node:assert/strict";
import test from "node:test";

import { SubagentScheduler } from "../src/sakura/features/multi-agent/scheduler.js";
import type { ModelSelection, SubagentResult, SubagentRunInput, SubagentRunner, ValidatedSubagentTask } from "../src/sakura/features/multi-agent/types.js";

const selection: ModelSelection = { tier: "light", model: "test/model", thinking: "low", reason: "automatic difficulty" };
const limits = { turns: 4, timeoutMs: 1_000, tokens: 100 };
const task = (id: string, role: "scout" | "planner" | "reviewer" = "scout", dependsOn: string[] = []): ValidatedSubagentTask => ({ id, role, task: id, dependsOn });
const result = (input: SubagentRunInput, status: SubagentResult["status"] = "completed"): SubagentResult => ({
  taskId: input.task.id, role: input.task.role, status, summary: input.task.id, evidence: [], risks: [], recommendations: [], usage: { turns: 1, tokens: 1, elapsedMs: 1 }, selection: input.selection,
});

test("caps concurrency and starts Planner after both Scouts", async () => {
  let running = 0;
  let maximum = 0;
  const starts: string[] = [];
  const prior: string[][] = [];
  const runner: SubagentRunner = {
    async run(input) {
      starts.push(input.task.id);
      prior.push(input.priorResults.map((entry) => entry.taskId));
      running += 1;
      maximum = Math.max(maximum, running);
      await new Promise((resolve) => setTimeout(resolve, 10));
      running -= 1;
      return result(input);
    },
  };
  const scheduler = new SubagentScheduler({ concurrency: 2, runner, select: () => selection, limitsForTier: () => limits });
  const results = await scheduler.run([task("s1"), task("s2"), task("p", "planner", ["s1", "s2"])], new AbortController().signal);
  assert.equal(maximum, 2);
  assert.deepEqual(starts.slice(0, 2).sort(), ["s1", "s2"]);
  assert.equal(starts[2], "p");
  assert.deepEqual(prior[2], ["s1", "s2"]);
  assert.equal(results.every((entry) => entry.status === "completed"), true);
});

test("blocks failed dependents while independent work continues", async () => {
  const starts: string[] = [];
  const runner: SubagentRunner = { async run(input) { starts.push(input.task.id); return result(input, input.task.id === "bad" ? "failed" : "completed"); } };
  const scheduler = new SubagentScheduler({ concurrency: 3, runner, select: () => selection, limitsForTier: () => limits });
  const results = await scheduler.run([task("bad"), task("dependent", "planner", ["bad"]), task("independent")], new AbortController().signal);
  assert.deepEqual(starts.sort(), ["bad", "independent"]);
  assert.equal(results.find((entry) => entry.taskId === "dependent")?.status, "blocked");
  assert.equal(results.find((entry) => entry.taskId === "independent")?.status, "completed");
});

test("enforces progress budgets, timeout, and caller cancellation", async () => {
  const budgetRunner: SubagentRunner = {
    async run(input) {
      input.onProgress({ summary: "over", usage: { turns: 5, tokens: 101, elapsedMs: 1 } });
      if (input.signal.aborted) throw new Error("Subagent produced no final assistant result");
      await new Promise<void>((_resolve, reject) => input.signal.addEventListener("abort", () => reject(input.signal.reason), { once: true }));
      return result(input);
    },
  };
  const budgetScheduler = new SubagentScheduler({ concurrency: 1, runner: budgetRunner, select: () => selection, limitsForTier: () => limits });
  const budgetResult = (await budgetScheduler.run([task("budget")], new AbortController().signal))[0];
  assert.equal(budgetResult?.status, "failed");
  assert.equal(budgetResult?.summary, "Subagent turn or token budget exceeded");
  assert.deepEqual(budgetResult?.usage, { turns: 5, tokens: 101, elapsedMs: 1 });

  const hangingRunner: SubagentRunner = { async run(input) { await new Promise<void>((_resolve, reject) => input.signal.addEventListener("abort", () => reject(input.signal.reason), { once: true })); return result(input); } };
  const timeoutScheduler = new SubagentScheduler({ concurrency: 1, runner: hangingRunner, select: () => selection, limitsForTier: () => ({ ...limits, timeoutMs: 5 }) });
  assert.equal((await timeoutScheduler.run([task("timeout")], new AbortController().signal))[0]?.status, "timeout");

  const controller = new AbortController();
  const cancelled = new SubagentScheduler({ concurrency: 1, runner: hangingRunner, select: () => selection, limitsForTier: () => limits });
  const pending = cancelled.run([task("running"), task("queued")], controller.signal);
  controller.abort(new Error("cancelled"));
  assert.deepEqual((await pending).map((entry) => entry.status), ["cancelled", "cancelled"]);
});

test("waits for child cleanup after cancellation and passes Diff only to Reviewer", async () => {
  const observed: Array<{ role: string; diff?: string }> = [];
  let cleaned = false;
  const runner: SubagentRunner = {
    async run(input) {
      observed.push({ role: input.task.role, ...(input.diffSnapshot === undefined ? {} : { diff: input.diffSnapshot }) });
      if (input.task.role === "scout") return result(input);
      await new Promise<void>((resolve) => input.signal.addEventListener("abort", () => setTimeout(() => { cleaned = true; resolve(); }, 5), { once: true }));
      return result(input, "cancelled");
    },
  };
  const scheduler = new SubagentScheduler({ concurrency: 1, runner, diffSnapshot: "frozen diff", select: () => selection, limitsForTier: () => limits });
  const controller = new AbortController();
  const pending = scheduler.run([task("s"), task("r", "reviewer", ["s"])], controller.signal);
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort(new Error("cancelled"));
  await pending;
  assert.equal(cleaned, true);
  assert.deepEqual(observed, [{ role: "scout" }, { role: "reviewer", diff: "frozen diff" }]);
});
