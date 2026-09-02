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

test("pulses running activity once per heartbeat and restores it after 180ms", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1_000 });
  const snapshots: any[] = [];
  const progress = createMultiAgentProgress(
    tasks.slice(0, 1),
    (snapshot) => snapshots.push(snapshot),
  );
  t.after(() => progress.dispose());

  progress.onEvent({ type: "started", taskId: "runtime", selection });
  snapshots.length = 0;

  t.mock.timers.tick(1_000);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0]?.tasks[0]?.activityPulse, true);
  assert.equal(snapshots[0]?.updatedAt, 2_000);

  t.mock.timers.tick(179);
  assert.equal(snapshots.length, 1);

  t.mock.timers.tick(1);
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots[1]?.tasks[0]?.activityPulse, false);
  assert.equal(snapshots[1]?.updatedAt, 2_180);
});

test("never pulses queued or terminal tasks and clears recovery timers", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1_000 });
  const snapshots: any[] = [];
  const progress = createMultiAgentProgress(tasks, (snapshot) => snapshots.push(snapshot));
  t.after(() => progress.dispose());

  progress.onEvent({ type: "started", taskId: "runtime", selection });
  snapshots.length = 0;
  t.mock.timers.tick(1_000);

  assert.equal(snapshots.at(-1)?.tasks[0]?.activityPulse, true);
  assert.equal(snapshots.at(-1)?.tasks[1]?.activityPulse, false);

  progress.onEvent({
    type: "completed",
    taskId: "runtime",
    result: {
      taskId: "runtime",
      role: "scout",
      status: "completed",
      summary: "done",
      evidence: [],
      risks: [],
      recommendations: [],
      usage: { turns: 1, tokens: 10, elapsedMs: 1_050 },
      selection,
    },
  });
  const afterTerminal = snapshots.length;
  assert.equal(progress.snapshot().tasks[0]?.activityPulse, false);

  t.mock.timers.tick(2_000);
  assert.equal(snapshots.slice(afterTerminal).every((snapshot) => snapshot.tasks[0]?.activityPulse === false), true);
});

test("fail and dispose clear pulse timers without publishing stale frames", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1_000 });
  const failedSnapshots: any[] = [];
  const failed = createMultiAgentProgress(tasks.slice(0, 1), (snapshot) => failedSnapshots.push(snapshot));
  failed.onEvent({ type: "started", taskId: "runtime", selection });
  t.mock.timers.tick(1_000);
  failed.fail("provider failed");
  const afterFail = failedSnapshots.length;
  assert.equal(failed.snapshot().tasks[0]?.activityPulse, false);
  t.mock.timers.tick(2_000);
  assert.equal(failedSnapshots.length, afterFail);
  failed.dispose();

  const disposedSnapshots: any[] = [];
  const disposed = createMultiAgentProgress(tasks.slice(0, 1), (snapshot) => disposedSnapshots.push(snapshot));
  disposed.onEvent({ type: "started", taskId: "runtime", selection });
  t.mock.timers.tick(1_000);
  disposed.dispose();
  const afterDispose = disposedSnapshots.length;
  t.mock.timers.tick(2_000);
  assert.equal(disposedSnapshots.length, afterDispose);
});

test("stops animation publication when the UI publisher throws", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1_000 });
  let calls = 0;
  const progress = createMultiAgentProgress(tasks.slice(0, 1), () => {
    calls += 1;
    throw new Error("widget unavailable");
  });
  t.after(() => progress.dispose());

  assert.doesNotThrow(() => progress.onEvent({ type: "started", taskId: "runtime", selection }));
  assert.equal(calls, 1);
  assert.equal(progress.snapshot().tasks[0]?.activityPulse, false);

  progress.onEvent({
    type: "completed",
    taskId: "runtime",
    result: {
      taskId: "runtime",
      role: "scout",
      status: "completed",
      summary: "done despite UI failure",
      evidence: [],
      risks: [],
      recommendations: [],
      usage: { turns: 1, tokens: 10, elapsedMs: 20 },
      selection,
    },
  });
  assert.equal(progress.snapshot().tasks[0]?.status, "completed");

  t.mock.timers.tick(2_000);
  assert.equal(calls, 1);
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
