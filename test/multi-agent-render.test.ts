import assert from "node:assert/strict";
import test from "node:test";

import { createMultiAgentRenderer, type MultiAgentToolDetails } from "../src/pi/multi-agent-render.js";

const theme = { fg: (_tone: string, value: string) => value, bold: (value: string) => value } as any;
const context = {} as any;

test("renders collapsed and expanded Pi TUI subagent rows", () => {
  const renderer = createMultiAgentRenderer();
  const details: MultiAgentToolDetails = {
    status: "running",
    tasks: [{ taskId: "s1", role: "scout", task: "inspect runtime", status: "running", usage: { turns: 1, tokens: 1_200, elapsedMs: 2_000 }, selection: { tier: "light", model: "test/model", thinking: "low", reason: "automatic difficulty" }, summary: "reading runtime" }],
  };
  const collapsed = renderer.renderResult!({ content: [], details }, { expanded: false, isPartial: true }, theme, context).render(120).join("\n");
  assert.match(collapsed, /Scout.*inspect runtime.*2s.*1\.2k.*light.*test\/model.*low/i);
  assert.doesNotMatch(collapsed, /automatic difficulty/);
  const expanded = renderer.renderResult!({ content: [], details }, { expanded: true, isPartial: true }, theme, context).render(120).join("\n");
  assert.match(expanded, /automatic difficulty/);
  assert.match(expanded, /reading runtime/);
});

test("renders terminal failures and truncation", () => {
  const renderer = createMultiAgentRenderer();
  const details: MultiAgentToolDetails = { status: "partial", truncated: true, tasks: [{ taskId: "r1", role: "reviewer", task: "review diff", status: "timeout", summary: "timed out" }] };
  const output = renderer.renderResult!({ content: [], details }, { expanded: true, isPartial: false }, theme, context).render(100).join("\n");
  assert.match(output, /Reviewer.*review diff/i);
  assert.match(output, /output truncated/i);
});
