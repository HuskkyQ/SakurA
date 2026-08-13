import assert from "node:assert/strict";
import test from "node:test";

import { createMultiAgentProgress } from "../src/pi/multi-agent-progress.js";

const tasks = [
  { id: "runtime", role: "scout" as const, task: "inspect runtime", dependsOn: [] },
  { id: "plan", role: "planner" as const, task: "plan changes", dependsOn: ["runtime"] },
];
const selection = { tier: "light" as const, model: "test/model", thinking: "low" as const, reason: "automatic difficulty" };

test("aggregates events and flushes terminal state", () => {
  const snapshots: any[] = [];
  const progress = createMultiAgentProgress(tasks, (snapshot) => snapshots.push(snapshot), { throttleMs: 1_000, heartbeatMs: 60_000 });
  progress.onEvent({ type: "started", taskId: "runtime", selection });
  progress.onEvent({ type: "progress", taskId: "runtime", summary: "正在读取 src/pi/runtime.ts", usage: { turns: 0, tokens: 10, elapsedMs: 20 } });
  const details = progress.finish({ batchId: "batch-1", status: "partial", results: [
    { taskId: "runtime", role: "scout", status: "completed", summary: "found runtime", evidence: [], risks: [], recommendations: [], usage: { turns: 1, tokens: 20, elapsedMs: 30 }, selection },
    { taskId: "plan", role: "planner", status: "blocked", summary: "Blocked", evidence: [], risks: [], recommendations: [], usage: { turns: 0, tokens: 0, elapsedMs: 0 }, selection },
  ] });
  assert.equal(details.status, "partial");
  assert.equal(details.tasks[0]?.activity, "正在读取 src/pi/runtime.ts");
  assert.equal(details.tasks[0]?.summary, "found runtime");
  assert.equal(details.tasks[1]?.status, "blocked");
  assert.equal(snapshots.at(-1)?.status, "partial");
  progress.dispose();
});

test("heartbeats while running and stops after dispose", async () => {
  const snapshots: any[] = [];
  const progress = createMultiAgentProgress(tasks.slice(0, 1), (snapshot) => snapshots.push(snapshot), { throttleMs: 1, heartbeatMs: 5 });
  progress.onEvent({ type: "started", taskId: "runtime", selection });
  await new Promise((resolve) => setTimeout(resolve, 18));
  const beforeDispose = snapshots.length;
  assert.ok(beforeDispose >= 2);
  progress.dispose();
  await new Promise((resolve) => setTimeout(resolve, 12));
  assert.equal(snapshots.length, beforeDispose);
});

test("coalesces high-frequency activity and keeps the latest value", async () => {
  const snapshots: any[] = [];
  const progress = createMultiAgentProgress(tasks.slice(0, 1), (snapshot) => snapshots.push(snapshot), { throttleMs: 20, heartbeatMs: 60_000 });
  progress.onEvent({ type: "started", taskId: "runtime", selection });
  progress.onEvent({ type: "progress", taskId: "runtime", summary: "first", usage: { turns: 0, tokens: 1, elapsedMs: 1 } });
  progress.onEvent({ type: "progress", taskId: "runtime", summary: "latest", usage: { turns: 0, tokens: 2, elapsedMs: 2 } });
  assert.equal(snapshots.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots.at(-1)?.tasks[0]?.activity, "latest");
  progress.dispose();
});

test("sanitizes and bounds every model-visible display field", (t) => {
  const progress = createMultiAgentProgress([{
    id: "runtime\u001b[31m",
    role: "scout",
    task: "inspect /Users/example/private/project\nwith sk-1234567890SECRET",
    dependsOn: [],
  }], () => undefined, { heartbeatMs: 60_000 });
  t.after(() => progress.dispose());
  progress.onEvent({
    type: "started",
    taskId: "runtime\u001b[31m",
    selection: { ...selection, reason: "picked from /Users/example/private/config\nBearer hidden-token" },
  });
  progress.onEvent({
    type: "progress",
    taskId: "runtime\u001b[31m",
    summary: "reading /Users/example/private/secret.ts\n\u001b[2J sk-1234567890SECRET",
    usage: { turns: 0, tokens: 1, elapsedMs: 2 },
  });

  const serialized = JSON.stringify(progress.snapshot());
  assert.doesNotMatch(serialized, /\u001b|SECRET|\/Users\/example|hidden-token|\\n/u);
});
