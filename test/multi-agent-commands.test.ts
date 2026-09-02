import assert from "node:assert/strict";
import test from "node:test";

import { parseSubagentCommand, registerMultiAgentCommands, tokenizeArguments } from "../src/pi/multi-agent-commands.js";

test("parses manual roles, quoted tasks, overrides, and literal flag-like text", () => {
  assert.deepEqual(parseSubagentCommand("scout inspect runtime"), { role: "scout", task: "inspect runtime", override: {} });
  assert.deepEqual(parseSubagentCommand('planner "plan auth flow" --tier deep --model test/deep --thinking high'), {
    role: "planner",
    task: "plan auth flow",
    override: { tier: "deep", model: "test/deep", thinking: "high" },
  });
  assert.equal(parseSubagentCommand("scout -- inspect --tier literally").task, "inspect --tier literally");
  assert.deepEqual(tokenizeArguments("scout 'a b' c\\ d"), ["scout", "a b", "c d"]);
  assert.throws(() => parseSubagentCommand("writer implement"), /用法/u);
  assert.throws(() => parseSubagentCommand("scout --wat inspect"), /未知参数/u);
  assert.throws(() => parseSubagentCommand("scout"), /不能为空/u);
});

test("manual completion is displayed immediately without starting a main turn", async () => {
  const fixture = commandFixture();
  await fixture.commands.get("subagent")!.handler("scout inspect runtime", fixture.commandContext);

  assert.equal(fixture.runs.length, 1);
  assert.equal(fixture.runs[0]?.source, "manual");
  assert.equal(fixture.messages.length, 1);
  assert.equal(fixture.messages[0]?.message.customType, "sakura-subagent-result");
  assert.equal(fixture.messages[0]?.options, undefined);
  assert.equal(fixture.userMessages, 0);
});

test("manual subagent shows a widget, consumes Esc, and leaves a history card", async () => {
  const fixture = commandFixture([], { deferUntilCancel: true });
  const pending = fixture.commands.get("subagent")!.handler("scout inspect runtime", fixture.commandContext);
  await new Promise((resolve) => setImmediate(resolve));

  assert.ok(fixture.widgets.some((entry) => entry.content !== undefined));
  assert.equal(fixture.press("x")?.consume, undefined);
  assert.equal(fixture.press("\u001b")?.consume, true);
  await pending;

  assert.equal(fixture.cancelCalls, 1);
  assert.equal(fixture.widgets.at(-1)?.content, undefined);
  assert.equal(fixture.messages.at(-1)?.message.customType, "sakura-subagent-result");
  assert.ok(fixture.messageRenderers.has("sakura-subagent-result"));
});

test("manual subagent clears listeners and widget after failure", async () => {
  const fixture = commandFixture([], { runError: new Error("provider failed") });
  await fixture.commands.get("subagent")!.handler("scout inspect runtime", fixture.commandContext);
  assert.equal(fixture.widgets.at(-1)?.content, undefined);
  assert.equal(fixture.hasTerminalInput(), false);
  assert.match(fixture.notifications.at(-1)?.message ?? "", /provider failed/u);
  assert.equal(fixture.messages.at(-1)?.message.customType, "sakura-subagent-result");
  assert.equal(fixture.messages.at(-1)?.options, undefined);
});

test("configuration commands validate models and cancel before disabling", async () => {
  const order: string[] = [];
  const fixture = commandFixture(order);
  const agents = fixture.commands.get("sakura-agents")!;

  await agents.handler("set scout light test/fast medium", fixture.commandContext);
  assert.deepEqual(fixture.tiers.get("scout/light"), { model: "test/fast", thinking: "medium" });
  await agents.handler("clear scout light", fixture.commandContext);
  assert.equal(fixture.tiers.has("scout/light"), false);
  await agents.handler("off", fixture.commandContext);
  assert.deepEqual(order.slice(-2), ["cancel", "disabled"]);
  await agents.handler("set scout light missing/model medium", fixture.commandContext);
  assert.match(fixture.notifications.at(-1)?.message ?? "", /模型不可用/u);
});

function commandFixture(order: string[] = [], options: { deferUntilCancel?: boolean; runError?: Error } = {}) {
  const commands = new Map<string, { handler(args: string, ctx: any): Promise<void> }>();
  const messages: Array<{ message: any; options: any }> = [];
  const notifications: Array<{ message: string; level: string }> = [];
  const tiers = new Map<string, { model: string; thinking: string }>();
  const runs: any[] = [];
  const widgets: Array<{ key: string; content: unknown }> = [];
  const messageRenderers = new Map<string, (...args: any[]) => any>();
  let terminalInput: ((data: string) => { consume?: boolean } | undefined) | undefined;
  let settleCancellation: (() => void) | undefined;
  let cancelCalls = 0;
  let userMessages = 0;
  let enabled = true;
  const selection = { tier: "light", model: "test/parent", thinking: "low", reason: "automatic difficulty" };
  const multiAgent = {
    activeBatchId: undefined as string | undefined,
    async run(runOptions: any) {
      runs.push(runOptions);
      multiAgent.activeBatchId = "batch-1";
      runOptions.onEvent?.({ type: "started", taskId: "scout-manual", selection });
      runOptions.onEvent?.({ type: "progress", taskId: "scout-manual", summary: "正在读取 src/pi/runtime.ts", usage: { turns: 0, tokens: 1, elapsedMs: 2 } });
      if (options.runError) throw options.runError;
      if (options.deferUntilCancel) await new Promise<void>((resolve) => { settleCancellation = resolve; });
      const status = options.deferUntilCancel ? "cancelled" : "completed";
      multiAgent.activeBatchId = undefined;
      return {
        batchId: "batch-1",
        status,
        results: [{ taskId: "scout-manual", role: "scout", status, summary: status === "cancelled" ? "用户取消" : "done", evidence: [], risks: [], recommendations: [], usage: { turns: 1, tokens: 2, elapsedMs: 3 }, selection }],
      };
    },
    async cancelActiveBatch() {
      cancelCalls += 1;
      order.push("cancel");
      settleCancellation?.();
      return true;
    },
  };
  const config = {
    getConfig: () => ({
      version: 1,
      enabled,
      limits: { concurrency: 3, maxTasks: 6, batchTimeoutMs: 300_000 },
      roles: {
        scout: { defaultTier: "light", tiers: {} },
        planner: { defaultTier: "standard", tiers: {} },
        reviewer: { defaultTier: "standard", tiers: {} },
      },
    }),
    getError: () => undefined,
    async setEnabled(value: boolean) {
      enabled = value;
      order.push(value ? "enabled" : "disabled");
    },
    async setTier(role: string, tier: string, value: { model: string; thinking: string }) {
      tiers.set(`${role}/${tier}`, value);
    },
    async clearTier(role: string, tier: string) {
      tiers.delete(`${role}/${tier}`);
    },
  };
  const pi = {
    registerCommand(name: string, command: { handler(args: string, ctx: any): Promise<void> }) {
      commands.set(name, command);
    },
    sendMessage(message: any, options?: any) {
      messages.push({ message, options });
    },
    sendUserMessage() {
      userMessages += 1;
    },
    registerMessageRenderer(type: string, renderer: (...args: any[]) => any) {
      messageRenderers.set(type, renderer);
    },
  };
  const context = {
    workspacePath: process.cwd(),
    multiAgent,
    options: { multiAgentConfig: config },
    coordinator: {
      snapshot: { stage: "intake", changedFiles: [] },
      async recoverMultiAgentLease() {},
    },
  };
  const commandContext = {
    isIdle: () => true,
    model: { provider: "test", id: "parent" },
    thinkingLevel: "medium",
    modelRegistry: { getAvailable: () => [{ provider: "test", id: "parent" }, { provider: "test", id: "fast" }] },
    ui: {
      notify: (message: string, level: string) => notifications.push({ message, level }),
      setWidget(key: string, content: unknown) { widgets.push({ key, content }); },
      onTerminalInput(handler: (data: string) => { consume?: boolean } | undefined) {
        terminalInput = handler;
        return () => { terminalInput = undefined; };
      },
    },
  };
  registerMultiAgentCommands(pi as any, context as any);
  return {
    commands,
    messages,
    notifications,
    tiers,
    runs,
    widgets,
    messageRenderers,
    commandContext,
    press(data: string) { return terminalInput?.(data); },
    hasTerminalInput() { return terminalInput !== undefined; },
    get cancelCalls() { return cancelCalls; },
    get userMessages() { return userMessages; },
  };
}
