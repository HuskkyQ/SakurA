import assert from "node:assert/strict";
import test from "node:test";

import { describeSubagentActivity } from "../src/pi/multi-agent-activity.js";

const workspace = "/workspace/project";

test("maps allowed child events without exposing raw content", () => {
  assert.equal(describeSubagentActivity({ type: "tool_execution_start", toolCallId: "1", toolName: "read", args: { path: "/workspace/project/src/pi/runtime.ts" } } as any, workspace), "正在读取 src/pi/runtime.ts");
  assert.equal(describeSubagentActivity({ type: "tool_execution_start", toolCallId: "2", toolName: "grep", args: { pattern: "MultiAgentCoordinator" } } as any, workspace), "正在搜索 MultiAgentCoordinator");
  assert.equal(describeSubagentActivity({ type: "tool_execution_start", toolCallId: "3", toolName: "inspect_project", args: { secret: "never-show" } } as any, workspace), "正在分析项目结构");
  assert.equal(describeSubagentActivity({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: "private draft" }] }, assistantMessageEvent: {} } as any, workspace), "正在分析…");
  assert.equal(describeSubagentActivity({ type: "tool_execution_update", toolCallId: "3", toolName: "read", args: {}, partialResult: { content: "raw output" } } as any, workspace), undefined);
});

test("bounds and sanitizes paths, patterns, and unknown tools", () => {
  assert.equal(describeSubagentActivity({ type: "tool_execution_start", toolCallId: "1", toolName: "read", args: { path: "/private/secret/token.txt" } } as any, workspace), "正在读取 token.txt");
  const search = describeSubagentActivity({ type: "tool_execution_start", toolCallId: "2", toolName: "grep", args: { pattern: "sk-1234567890SECRET\nnext" } } as any, workspace) ?? "";
  assert.doesNotMatch(search, /SECRET|\n/u);
  assert.equal(describeSubagentActivity({ type: "tool_execution_start", toolCallId: "3", toolName: "custom_lookup", args: { value: "do-not-serialize" } } as any, workspace), "正在使用 custom_lookup");
});
