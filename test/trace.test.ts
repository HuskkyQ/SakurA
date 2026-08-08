import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  TraceStore,
  createTaskCheckpoint,
  renderTraceEvents,
  renderTraceSummary,
} from "../src/sakura/workflow/trace.js";
import type { TaskState } from "../src/sakura/workflow/types.js";

function taskState(workspace: string): TaskState {
  return {
    version: 1,
    workspace,
    stage: "blocked",
    requirementRevision: 1,
    confirmedRequirementIds: ["BUG-1"],
    changedFiles: ["src/auth/login.ts"],
    plan: {
      version: 1,
      requirementRevision: 1,
      items: [
        { id: "inspect", title: "Inspect", requirementIds: ["BUG-1"], dependsOn: [], status: "completed" },
        { id: "implement", title: "Implement", requirementIds: ["BUG-1"], dependsOn: ["inspect"], status: "in_progress" },
        { id: "test", title: "Test", requirementIds: ["BUG-1"], dependsOn: ["implement"], status: "pending" },
      ],
      updatedAt: "2026-08-06T00:00:00.000Z",
    },
    inFlightMutation: { kind: "file", path: "src/auth/login.ts" },
    blockedReason: "Mutation completion is not durably confirmed",
    updatedAt: "2026-08-06T00:00:00.000Z",
  };
}

test("TraceStore persists structured events and checkpoints without leaking secrets", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-trace-"));
  const workspace = join(root, "workspace");
  const store = new TraceStore(join(root, "runs"));

  try {
    const run = await store.start(workspace, "修复登录问题 API_KEY=sk-test-secret-123456");
    await run.record("tool_call_started", {
      toolName: "bash",
      command: "DATABASE_URL=postgres://user:password@localhost/test pnpm test",
    });
    await run.checkpoint(createTaskCheckpoint(taskState(workspace), "before_tool", "等待确认"));
    await run.pause("终端中断");

    const restored = await store.load(workspace, run.summary.runId);
    assert.ok(restored);
    assert.equal(restored.summary.status, "paused");
    assert.equal(restored.summary.checkpoint?.phase, "before_tool");
    assert.deepEqual(restored.summary.checkpoint?.completedSteps, ["inspect"]);
    assert.deepEqual(restored.summary.checkpoint?.pendingSteps, ["implement", "test"]);

    const events = await restored.events();
    assert.equal(events.length, 4);
    assert.equal(events[0]?.type, "run_started");
    assert.equal(events.at(-1)?.type, "run_paused");
    const persisted = await readFile(store.pathFor(workspace, run.summary.runId), "utf8");
    assert.doesNotMatch(persisted, /sk-test-secret|password/u);
    assert.match(persisted, /API_KEY=\[REDACTED\]/u);

    const listed = await store.list(workspace);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.runId, run.summary.runId);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("TraceStore can resume a persisted run and keeps completed runs out of the resumable list", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-trace-"));
  const workspace = join(root, "workspace");
  const store = new TraceStore(join(root, "runs"));

  try {
    const run = await store.start(workspace, "继续任务");
    await run.pause("等待恢复");
    const resumed = await store.resume(workspace, run.summary.runId);
    assert.ok(resumed);
    assert.equal(resumed.summary.status, "running");
    assert.equal((await resumed.events()).at(-1)?.type, "run_resumed");
    await resumed.complete("任务完成");

    assert.deepEqual(await store.listResumable(workspace), []);
    assert.equal((await store.list(workspace))[0]?.status, "completed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Trace renderers expose a bounded, path-safe recovery summary", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-trace-"));
  const workspace = join(root, "workspace");
  const store = new TraceStore(join(root, "runs"));

  try {
    const run = await store.start(workspace, "查看状态");
    await run.record("tool_call_finished", { toolName: "read", ok: true });
    const summary = renderTraceSummary(run.summary);
    const events = renderTraceEvents(await run.events());
    assert.match(summary, /状态：running/u);
    assert.match(summary, /runId:/u);
    assert.match(events, /tool_call_finished/u);
    assert.doesNotMatch(`${summary}\n${events}`, /\/Users\//u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("TraceStore creates private run files", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-trace-"));
  const store = new TraceStore(join(root, "runs"));

  try {
    await store.start(join(root, "workspace"), "x");
    const workspaceDirectories = await readdir(join(root, "runs"));
    assert.equal(workspaceDirectories.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
