import assert from "node:assert/strict";
import test from "node:test";

import { createSessionEventMapper } from "../src/sakura/tui/host/session-events.js";

test("maps an assistant stream and tool lifecycle without emitting raw Pi objects", () => {
  const mapper = createSessionEventMapper();

  assert.deepEqual(mapper.onPiEvent({
    type: "message_start",
    message: { role: "assistant", content: [] },
  }), [{
    protocol: 1,
    type: "message_started",
    eventId: 1,
    messageId: "assistant-1",
    role: "assistant",
    text: "",
    streaming: true,
  }]);
  assert.deepEqual(mapper.onPiEvent({
    type: "message_update",
    message: { role: "assistant", content: [] },
    assistantMessageEvent: { type: "text_delta", delta: "你好" },
  }), [{
    protocol: 1,
    type: "assistant_delta",
    eventId: 2,
    messageId: "assistant-1",
    delta: "你好",
  }]);
  assert.deepEqual(mapper.onPiEvent({
    type: "tool_execution_start",
    toolCallId: "tool-1",
    toolName: "read",
    args: { path: "/Users/sevan/project/README.md" },
  }), [{
    protocol: 1,
    type: "tool_start",
    eventId: 3,
    toolCallId: "tool-1",
    name: "read",
    args: { path: "[PATH REDACTED]" },
  }]);
  assert.deepEqual(mapper.onPiEvent({
    type: "tool_execution_update",
    toolCallId: "tool-1",
    partialResult: { api_key: "sk-super-secret-token", text: "partial" },
  }), [{
    protocol: 1,
    type: "tool_update",
    eventId: 4,
    toolCallId: "tool-1",
    result: { api_key: "[REDACTED]", text: "partial" },
  }]);
  assert.deepEqual(mapper.onPiEvent({
    type: "tool_execution_end",
    toolCallId: "tool-1",
    result: { content: [{ type: "text", text: "done" }] },
    isError: false,
  }), [{
    protocol: 1,
    type: "tool_end",
    eventId: 5,
    toolCallId: "tool-1",
    result: { content: [{ type: "text", text: "done" }] },
    isError: false,
  }]);
  assert.deepEqual(mapper.onPiEvent({
    type: "message_end",
    message: { role: "assistant", content: [], stopReason: "stop" },
  }), [{
    protocol: 1,
    type: "message_final",
    eventId: 6,
    messageId: "assistant-1",
    stopReason: "stop",
  }]);
});

test("renders a safe image attachment marker for user messages without sending inline image bytes", () => {
  const mapper = createSessionEventMapper();
  const events = mapper.onPiEvent({
    type: "message_start",
    message: {
      role: "user",
      content: [
        { type: "text", text: "检查这张截图" },
        { type: "image", mimeType: "image/png", data: "base64-image-bytes-must-not-cross-jsonl" },
      ],
    },
  });

  assert.deepEqual(events, [{
    protocol: 1,
    type: "message_started",
    eventId: 1,
    messageId: "user-1",
    role: "user",
    text: "检查这张截图\n\n📎 已附加 1 张图片",
    streaming: false,
  }]);
  assert.doesNotMatch(events[0]?.text ?? "", /base64-image-bytes/u);
});

test("maps queue, compaction, retry, agent, and session status events explicitly", () => {
  const mapper = createSessionEventMapper();

  assert.deepEqual(mapper.onPiEvent({ type: "queue_update", steering: ["先回答"], followUp: ["再检查"] }), [{
    protocol: 1,
    type: "queue_changed",
    eventId: 1,
    steering: ["先回答"],
    followUp: ["再检查"],
  }]);
  assert.deepEqual(mapper.onPiEvent({ type: "compaction_start", reason: "threshold" }), [{
    protocol: 1,
    type: "compaction_started",
    eventId: 2,
    reason: "threshold",
  }]);
  assert.deepEqual(mapper.onPiEvent({ type: "auto_retry_start", attempt: 2, maxAttempts: 3, delayMs: 500, errorMessage: "temporary" }), [{
    protocol: 1,
    type: "retry_started",
    eventId: 3,
    attempt: 2,
    maxAttempts: 3,
    delayMs: 500,
    errorMessage: "temporary",
  }]);
  assert.deepEqual(mapper.onPiEvent({ type: "agent_start" }), [{ protocol: 1, type: "agent_started", eventId: 4 }]);
  assert.deepEqual(mapper.onPiEvent({ type: "agent_end", willRetry: false }), [{
    protocol: 1,
    type: "agent_ended",
    eventId: 5,
    willRetry: false,
  }]);
  assert.deepEqual(mapper.onPiEvent({ type: "agent_settled" }), [{ protocol: 1, type: "agent_settled", eventId: 6 }]);
  assert.deepEqual(mapper.onPiEvent({ type: "thinking_level_changed", level: "high" }), [{
    protocol: 1,
    type: "thinking_level_changed",
    eventId: 7,
    level: "high",
  }]);
  assert.deepEqual(mapper.onPiEvent({ type: "session_info_changed", name: "新会话" }), [{
    protocol: 1,
    type: "session_info_changed",
    eventId: 8,
    name: "新会话",
  }]);
});
