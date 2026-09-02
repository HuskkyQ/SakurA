import assert from "node:assert/strict";
import test from "node:test";

import { registerSakuraCommands } from "../src/pi/register-commands.js";
import { registerSakuraLifecycle } from "../src/pi/lifecycle.js";
import { isSakuraMutationTool } from "../src/sakura/workflow/policy.js";

test("classifies all Sakura state writers behind the multi-agent lease", () => {
  for (const tool of ["edit", "write", "bash", "submit_requirements", "submit_plan", "update_plan", "submit_review", "run_checks", "prepare_git_workspace", "git_commit", "git_push", "memory_save", "knowledge_index"]) {
    assert.equal(isSakuraMutationTool(tool), true, tool);
  }
  for (const tool of ["read", "grep", "find", "ls", "inspect_project", "inspect_symbols", "subagents"]) {
    assert.equal(isSakuraMutationTool(tool), false, tool);
  }
});

test("lifecycle blocks mutation tools but leaves inspection available while leased", async () => {
  const handlers = new Map<string, (...args: any[]) => any>();
  const pi = { on: (name: string, handler: (...args: any[]) => any) => handlers.set(name, handler) };
  const snapshot = {
    stage: "implementing",
    plan: { items: [] },
    quality: { approval: "not_required" },
    git: { status: "prepared", delivery: { status: "ready" } },
    multiAgentLease: { batchId: "batch-active", status: "active" },
  };
  const context = {
    options: {},
    coordinator: { snapshot, async refresh() {} },
    state: {
      coSubmittedMutationCallIds: new Set(),
      inFlightMutations: new Map(),
      attemptedFallbacks: new Set(),
    },
    workspacePath: process.cwd(),
    workspaceRealPath: Promise.resolve(process.cwd()),
    async recordTrace() {},
    async checkpointTrace() {},
    stopLoopGuard() {},
    loopGuard: {},
    loopLimits: { maxDurationMs: 1 },
  };
  registerSakuraLifecycle(pi as any, context as any);
  const toolCall = handlers.get("tool_call")!;

  for (const toolName of ["edit", "bash", "submit_plan", "memory_save", "git_commit"]) {
    const decision = await toolCall({ toolName, toolCallId: toolName, input: {} });
    assert.equal(decision.block, true);
    assert.match(decision.reason, /batch-active/u);
  }
  assert.equal(await toolCall({ toolName: "inspect_project", toolCallId: "inspect", input: {} }), undefined);
  assert.equal(await toolCall({ toolName: "subagents", toolCallId: "agents", input: {} }), undefined);
  const confirmation = await handlers.get("input")!({ text: "全部确认", source: "interactive" });
  assert.equal(confirmation.action, "transform");
  assert.match(confirmation.text, /batch-active/u);
});

test("installs an expandable Sakura startup header for Pi TUI", async () => {
  const handlers = new Map<string, (...args: any[]) => any>();
  const pi = { on: (name: string, handler: (...args: any[]) => any) => handlers.set(name, handler) };
  let startupUiSettingsApplied = 0;
  const context = {
    options: {
      applyStartupUiSettings: () => { startupUiSettingsApplied += 1; },
      startupSkillNames: () => ["alpha", "beta"],
    },
    coordinator: { snapshot: { stage: "intake" } },
    state: {},
    workspacePath: process.cwd(),
    workspaceRealPath: Promise.resolve(process.cwd()),
    loopGuard: {},
    loopLimits: { maxDurationMs: 1 },
  };

  registerSakuraLifecycle(pi as any, context as any);
  const sessionStart = handlers.get("session_start");
  assert.ok(sessionStart);
  let headerFactory: ((tui: unknown, theme: unknown) => { render(width: number): string[] }) | undefined;
  await sessionStart({ type: "session_start", reason: "startup" }, {
    mode: "tui",
    ui: { setHeader: (factory: typeof headerFactory) => { headerFactory = factory; } },
  });

  assert.ok(headerFactory);
  assert.equal(startupUiSettingsApplied, 1);
});

test("sakura-cancel settles children before cancelling and aborting the main run", async () => {
  const commands = new Map<string, { handler(args: string, ctx: any): Promise<void> }>();
  const order: string[] = [];
  const activeTrace = {
    summary: { runId: "main-run", status: "running" },
    async cancel() { order.push("main"); },
  };
  const context = {
    workspacePath: process.cwd(),
    coordinator: { snapshot: { stage: "intake", confirmedRequirementIds: [], changedFiles: [], requirementRevision: 0 } },
    state: { activeTrace },
    multiAgent: { async cancelActiveBatch() { order.push("child"); return true; } },
    options: {
      traceStore: { async load() { return undefined; }, async list() { return []; }, async listResumable() { return []; } },
      persistThemeSettings: async () => {},
    },
  };
  const pi = {
    registerCommand(name: string, command: { handler(args: string, ctx: any): Promise<void> }) { commands.set(name, command); },
    sendMessage() {},
  };
  await registerSakuraCommands(pi as any, context as any);
  await commands.get("sakura-cancel")!.handler("", {
    isIdle: () => false,
    abort: () => order.push("abort"),
    ui: { notify() {} },
  });
  assert.deepEqual(order, ["child", "main", "abort"]);
});
