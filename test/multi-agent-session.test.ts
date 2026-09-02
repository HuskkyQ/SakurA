import assert from "node:assert/strict";
import test from "node:test";

import { PiSubagentRunner } from "../src/pi/multi-agent-session.js";
import type { SubagentRunInput } from "../src/sakura/features/multi-agent/types.js";

test("creates and disposes an isolated read-only Pi session without a provider call", async () => {
  const calls: Record<string, any>[] = [];
  const progress: Array<{ summary: string; usage: { turns: number; tokens: number; elapsedMs: number } }> = [];
  let disposed = 0;
  let aborted = 0;
  const listeners: Array<(event: any) => void> = [];
  const session = {
    getAvailableThinkingLevels: () => ["off", "low", "medium", "high"],
    subscribe(listener: (event: any) => void) { listeners.push(listener); return () => listeners.splice(listeners.indexOf(listener), 1); },
    async prompt(prompt: string) {
      calls.push({ prompt });
      listeners.forEach((listener) => listener({ type: "tool_execution_start", toolCallId: "read-1", toolName: "read", args: { path: `${process.cwd()}/src/pi/runtime.ts` } }));
      listeners.forEach((listener) => listener({ type: "tool_execution_end", toolCallId: "read-1", toolName: "read", result: { content: "must not appear" }, isError: false }));
      listeners.forEach((listener) => listener({ type: "message_update", message: { role: "assistant", content: [] }, assistantMessageEvent: {} }));
      listeners.forEach((listener) => listener({ type: "turn_end", message: { role: "assistant", content: [] }, toolResults: [] }));
    },
    async waitForIdle() {},
    async abort() { aborted += 1; },
    dispose() { disposed += 1; },
    getSessionStats: () => ({ tokens: { total: 42 } }),
    messages: [{ role: "assistant", content: [{ type: "text", text: JSON.stringify({ summary: "done", evidence: [], risks: [], recommendations: [] }) }] }],
  };
  const model = { provider: "test", id: "model" };
  const runner = new PiSubagentRunner({
    workspace: process.cwd(),
    agentDir: "/tmp/sakura-agent",
    modelRuntime: { getModel: () => model } as any,
    sdk: {
      createServices: async (options: any) => { calls.push({ services: options }); return { modelRuntime: { getModel: () => model } }; },
      createSession: async (options: any) => { calls.push({ session: options }); return { session }; },
    },
  });
  const input: SubagentRunInput = {
    task: { id: "s1", role: "scout", task: "inspect", dependsOn: [] },
    selection: { tier: "light", model: "test/model", thinking: "low", reason: "automatic difficulty" },
    priorResults: [], limits: { turns: 4, timeoutMs: 1_000, tokens: 100 }, signal: new AbortController().signal, onProgress: (update) => progress.push(update),
  };
  const result = await runner.run(input);
  const serviceOptions = calls.find((call) => call.services)?.services;
  const sessionOptions = calls.find((call) => call.session)?.session;
  assert.deepEqual(sessionOptions.tools, ["read", "grep", "find", "ls", "inspect_project", "inspect_symbols"]);
  assert.equal(sessionOptions.model, model);
  assert.equal(sessionOptions.thinkingLevel, "low");
  assert.equal(sessionOptions.sessionManager.getSessionFile(), undefined);
  assert.equal(serviceOptions.resourceLoaderOptions.noExtensions, true);
  assert.equal(serviceOptions.resourceLoaderOptions.noSkills, true);
  assert.equal(serviceOptions.resourceLoaderOptions.noContextFiles, true);
  assert.match(serviceOptions.resourceLoaderOptions.systemPromptOverride(), /read-only/i);
  assert.equal(result.usage.tokens, 42);
  assert.deepEqual(progress.map((entry) => entry.summary), [
    "正在读取 src/pi/runtime.ts",
    "已完成读取",
    "正在分析…",
    "已完成第 1 轮",
  ]);
  assert.equal(progress.some((entry) => entry.summary.includes("must not appear")), false);
  assert.equal(disposed, 1);
  assert.equal(listeners.length, 0);
  assert.equal(aborted, 0);
});

test("includes an immutable Diff only in the Reviewer task envelope", async () => {
  let prompt = "";
  const session = {
    getAvailableThinkingLevels: () => ["medium"], subscribe: () => () => undefined,
    async prompt(value: string) { prompt = value; }, async waitForIdle() {}, async abort() {}, dispose() {},
    getSessionStats: () => ({ tokens: { total: 1 } }),
    messages: [{ role: "assistant", content: [{ type: "text", text: '{"summary":"done","evidence":[],"risks":[],"recommendations":[]}' }] }],
  };
  const model = { provider: "test", id: "model" };
  const runner = new PiSubagentRunner({ workspace: process.cwd(), agentDir: "/tmp/sakura-agent", modelRuntime: { getModel: () => model } as any, sdk: { createServices: async () => ({ modelRuntime: { getModel: () => model } }) as any, createSession: async () => ({ session }) as any } });
  await runner.run({ task: { id: "r", role: "reviewer", task: "review", dependsOn: [] }, selection: { tier: "standard", model: "test/model", thinking: "medium", reason: "automatic difficulty" }, priorResults: [], diffSnapshot: "diff --git a/a.ts b/a.ts", limits: { turns: 8, timeoutMs: 1_000, tokens: 100 }, signal: new AbortController().signal, onProgress: () => {} });
  assert.equal(JSON.parse(prompt).diffSnapshot, "diff --git a/a.ts b/a.ts");
});

test("rejects unavailable thinking and aborts a running child", async () => {
  let disposed = 0;
  let abortResolve!: () => void;
  const session = {
    getAvailableThinkingLevels: () => ["off", "low"], subscribe: () => () => undefined,
    async prompt() { await new Promise<void>((resolve) => { abortResolve = resolve; }); }, async waitForIdle() {},
    async abort() { abortResolve?.(); }, dispose() { disposed += 1; }, getSessionStats: () => ({ tokens: { total: 0 } }), messages: [],
  };
  const runner = new PiSubagentRunner({ workspace: process.cwd(), agentDir: "/tmp/sakura-agent", modelRuntime: { getModel: () => ({ provider: "test", id: "model" }) } as any, sdk: { createServices: async () => ({ modelRuntime: { getModel: () => ({}) } }) as any, createSession: async () => ({ session }) as any } });
  const base: SubagentRunInput = { task: { id: "s1", role: "scout", task: "inspect", dependsOn: [] }, selection: { tier: "light", model: "test/model", thinking: "high", reason: "configured" }, priorResults: [], limits: { turns: 4, timeoutMs: 1_000, tokens: 100 }, signal: new AbortController().signal, onProgress: () => undefined };
  await assert.rejects(runner.run(base), /thinking.*not supported/i);
  assert.equal(disposed, 1);
});
