import assert from "node:assert/strict";
import test from "node:test";

import { visibleWidth } from "@earendil-works/pi-tui";

import { createMultiAgentMessageRenderer, createMultiAgentRenderer } from "../src/pi/multi-agent-render.js";
import type { MultiAgentView } from "../src/pi/multi-agent-progress.js";

const theme = { fg: (_tone: string, value: string) => value, bold: (value: string) => value } as any;
const context = {} as any;

const details: MultiAgentView = {
  status: "running",
  startedAt: 1_000,
  updatedAt: 19_000,
  tasks: [{
    taskId: "runtime",
    role: "scout",
    task: "inspect runtime integration and lifecycle",
    dependsOn: [],
    status: "running",
    activity: "正在读取 src/pi/runtime.ts",
    startedAt: 1_000,
    usage: { turns: 1, tokens: 1_200, elapsedMs: 18_000 },
    selection: { tier: "light", model: "test/model", thinking: "low", reason: "automatic difficulty" },
  }],
};

test("renders compact activity by default and details only when expanded", () => {
  const renderer = createMultiAgentRenderer();
  const collapsed = renderer.renderResult!({ content: [], details }, { expanded: false, isPartial: true }, theme, context).render(120).join("\n");
  assert.match(collapsed, /Subagents.*0\/1.*00:18/u);
  assert.match(collapsed, /Scout · runtime.*正在读取/u);
  assert.doesNotMatch(collapsed, /test\/model|1\.2k|automatic difficulty/u);

  const expanded = renderer.renderResult!({ content: [], details }, { expanded: true, isPartial: true }, theme, context).render(120).join("\n");
  assert.match(expanded, /test\/model/u);
  assert.match(expanded, /low/u);
  assert.match(expanded, /1\.2k/u);
  assert.match(expanded, /automatic difficulty/u);
});

test("keeps every rendered line within a narrow terminal", () => {
  const renderer = createMultiAgentRenderer();
  const lines = renderer.renderResult!({ content: [], details }, { expanded: true, isPartial: true }, theme, context).render(44);
  assert.ok(lines.length > 1);
  assert.equal(lines.every((line) => visibleWidth(line) <= 44), true);
});

test("uses the shared renderer for manual history cards", () => {
  const renderer = createMultiAgentMessageRenderer();
  const component = renderer({ role: "custom", customType: "sakura-subagent-result", content: "result", display: true, details, timestamp: Date.now() }, { expanded: false, outputPad: 0 }, theme);
  assert.match(component!.render(80).join("\n"), /Scout · runtime/u);
});

test("renders cancellation separately from failures and truncation", () => {
  const renderer = createMultiAgentRenderer();
  const terminal: MultiAgentView = {
    status: "cancelled",
    startedAt: 1_000,
    updatedAt: 3_000,
    truncated: true,
    tasks: [{ taskId: "review", role: "reviewer", task: "review diff", dependsOn: [], status: "cancelled", reason: "用户取消", startedAt: 1_000, finishedAt: 3_000 }],
  };
  const output = renderer.renderResult!({ content: [], details: terminal }, { expanded: true, isPartial: false }, theme, context).render(100).join("\n");
  assert.match(output, /Reviewer · review.*用户取消/u);
  assert.match(output, /output truncated/u);
});
