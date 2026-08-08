import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { createSakuraExtension } from "../src/pi/compatibility.js";
import { TraceStore } from "../src/sakura/workflow/trace.js";

test("Sakura extension records an Agent Loop and exposes trace and resume commands", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-trace-extension-"));
  const workspace = join(root, "workspace");
  await mkdir(workspace, { recursive: true });
  const traceStore = new TraceStore(join(root, "runs"));
  const handlers = new Map<string, (event: any, ctx: any) => Promise<unknown>>();
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
  const notifications: string[] = [];
  const sentMessages: string[] = [];
  const pi = {
    registerTool: () => undefined,
    registerCommand: (name: string, command: { handler: (args: string, ctx: any) => Promise<void> }) => commands.set(name, command),
    on: (name: string, handler: (event: any, ctx: any) => Promise<unknown>) => handlers.set(name, handler),
    sendUserMessage: (message: string) => { sentMessages.push(message); },
  } as unknown as ExtensionAPI;
  const coordinator = {
    snapshot: { stage: "intake", changedFiles: [] },
    refresh: async () => undefined,
  };

  try {
    createSakuraExtension(workspace, coordinator as never, {
      persistThemeSettings: async () => undefined,
      traceStore,
    })(pi);

    await handlers.get("before_agent_start")?.({ prompt: "读取项目" }, {});
    await handlers.get("agent_start")?.({}, {});
    await handlers.get("turn_start")?.({ turnIndex: 0 }, {});
    await handlers.get("tool_call")?.({ toolCallId: "tool-1", toolName: "read", input: { path: "README.md" } }, {});
    await handlers.get("tool_result")?.({ toolCallId: "tool-1", toolName: "read", content: [], isError: false, details: undefined }, {});
    await handlers.get("agent_end")?.({ messages: [{ role: "assistant", content: [], stopReason: "stop" }] }, {});
    await handlers.get("agent_settled")?.({}, {});

    const summaries = await traceStore.list(workspace);
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0]?.status, "completed");
    const events = await traceStore.readEvents(workspace, summaries[0]!.runId);
    assert.ok(events.some((event) => event.type === "tool_call_started"));
    assert.ok(events.some((event) => event.type === "tool_call_finished"));
    assert.ok(events.some((event) => event.type === "checkpoint"));

    const traceCommand = commands.get("sakura-trace");
    assert.ok(traceCommand);
    await traceCommand.handler(summaries[0]!.runId, { ui: { notify: (message: string) => notifications.push(message) } });
    assert.match(notifications[0] ?? "", /tool_call_started/u);

    const paused = await traceStore.start(workspace, "恢复任务");
    await paused.pause("模拟进程中断");
    const resumeCommand = commands.get("sakura-resume");
    assert.ok(resumeCommand);
    await resumeCommand.handler(paused.summary.runId, { isIdle: () => true, ui: { notify: (message: string) => notifications.push(message) } });
    assert.match(sentMessages[0] ?? "", /恢复任务/u);
    assert.equal((await traceStore.load(workspace, paused.summary.runId))?.summary.status, "running");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
