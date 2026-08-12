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

test("manual completion is delivered as nextTurn without starting a main turn", async () => {
  const fixture = commandFixture();
  await fixture.commands.get("subagent")!.handler("scout inspect runtime", fixture.commandContext);

  assert.equal(fixture.runs.length, 1);
  assert.equal(fixture.runs[0]?.source, "manual");
  assert.equal(fixture.messages.length, 1);
  assert.equal(fixture.messages[0]?.message.customType, "sakura-subagent-result");
  assert.deepEqual(fixture.messages[0]?.options, { deliverAs: "nextTurn", triggerTurn: false });
  assert.equal(fixture.userMessages, 0);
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

function commandFixture(order: string[] = []) {
  const commands = new Map<string, { handler(args: string, ctx: any): Promise<void> }>();
  const messages: Array<{ message: any; options: any }> = [];
  const notifications: Array<{ message: string; level: string }> = [];
  const tiers = new Map<string, { model: string; thinking: string }>();
  const runs: any[] = [];
  let userMessages = 0;
  let enabled = true;
  const multiAgent = {
    activeBatchId: undefined,
    async run(options: any) {
      runs.push(options);
      return { batchId: "batch-1", status: "completed", results: [] };
    },
    async cancelActiveBatch() {
      order.push("cancel");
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
    sendMessage(message: any, options: any) {
      messages.push({ message, options });
    },
    sendUserMessage() {
      userMessages += 1;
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
    ui: { notify: (message: string, level: string) => notifications.push({ message, level }) },
  };
  registerMultiAgentCommands(pi as any, context as any);
  return { commands, messages, notifications, tiers, runs, commandContext, get userMessages() { return userMessages; } };
}
