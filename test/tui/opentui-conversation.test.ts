import assert from "node:assert/strict";
import test from "node:test";

import { createTestRenderer } from "@opentui/core/testing";

import type { FrontendCommand, HostEvent } from "../../src/sakura/tui/protocol/schema.js";
import {
  createSakuraTuiApp,
  type SakuraRuntimeClientPort,
} from "../../src/sakura/tui/opentui/app.js";
import { initialTuiState, reduceTuiEvent } from "../../src/sakura/tui/opentui/state.js";

test("keeps a streaming markdown message as one transcript entry", () => {
  let state = initialTuiState();
  state = reduceTuiEvent(state, {
    protocol: 1,
    type: "assistant_delta",
    eventId: 1,
    messageId: "assistant-1",
    delta: "# Hello\n",
  });
  state = reduceTuiEvent(state, {
    protocol: 1,
    type: "assistant_delta",
    eventId: 2,
    messageId: "assistant-1",
    delta: "world",
  });

  assert.equal(state.messages.find((message) => message.id === "assistant-1")?.markdown, "# Hello\nworld");
  assert.equal(state.messages.filter((message) => message.id === "assistant-1").length, 1);
});

test("updates the model snapshot after a Host model change", () => {
  const state = reduceTuiEvent(initialTuiState(), {
    protocol: 1,
    type: "model_changed",
    model: { provider: "provider", id: "model-2", name: "Model 2" },
  });

  assert.deepEqual(state.model, { provider: "provider", id: "model-2", name: "Model 2" });
});

test("工作台保持 Sakura 对话证据可见", async () => {
  const setup = await createTestRenderer({ width: 80, height: 24, exitOnCtrlC: false });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });
  try {
    client.emit({ protocol: 1, type: "assistant_delta", eventId: 1, messageId: "assistant-1", delta: "Sakura 证据" });
    await setup.waitForFrame((frame) => frame.includes("Sakura 证据"));
    assert.match(setup.captureCharFrame(), /Sakura 证据/u);
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});

test("keeps submitted user text and completed assistant text visible across streaming", async () => {
  const setup = await createTestRenderer({ width: 70, height: 20, exitOnCtrlC: false });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });

  try {
    client.emit({
      protocol: 1,
      type: "message_started",
      eventId: 1,
      messageId: "user-1",
      role: "user",
      text: "用户问题内容",
      streaming: false,
    });
    await setup.waitForFrame((frame) => frame.includes("用户问题内容"));

    client.emit({
      protocol: 1,
      type: "message_started",
      eventId: 2,
      messageId: "assistant-1",
      role: "assistant",
      text: "",
      streaming: true,
    });
    client.emit({
      protocol: 1,
      type: "assistant_delta",
      eventId: 3,
      messageId: "assistant-1",
      delta: "完整回答内容",
    });
    await setup.renderOnce();
    client.emit({ protocol: 1, type: "message_final", eventId: 4, messageId: "assistant-1" });
    await setup.renderOnce();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    assert.match(frame, /你/u);
    assert.match(frame, /用户问题内容/u);
    assert.match(frame, /完整回答内容/u);
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});

test("renders tool calls in event order and hides empty assistant placeholders", async () => {
  const setup = await createTestRenderer({ width: 80, height: 32, exitOnCtrlC: false });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });

  try {
    client.emit({
      protocol: 1,
      type: "message_started",
      eventId: 1,
      messageId: "user-1",
      role: "user",
      text: "查询资料",
      streaming: false,
    });
    client.emit({
      protocol: 1,
      type: "message_started",
      eventId: 2,
      messageId: "assistant-tool-call",
      role: "assistant",
      text: "",
      streaming: true,
    });
    client.emit({
      protocol: 1,
      type: "tool_start",
      eventId: 3,
      toolCallId: "tool-1",
      name: "web_search",
      args: { query: "Sakura" },
    });
    client.emit({
      protocol: 1,
      type: "tool_end",
      eventId: 4,
      toolCallId: "tool-1",
      result: { ok: true },
      isError: false,
    });
    client.emit({
      protocol: 1,
      type: "message_started",
      eventId: 5,
      messageId: "assistant-answer",
      role: "assistant",
      text: "",
      streaming: true,
    });
    client.emit({
      protocol: 1,
      type: "assistant_delta",
      eventId: 6,
      messageId: "assistant-answer",
      delta: "最终回答",
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    await setup.renderOnce();
    const lines = setup.captureCharFrame().split("\n");
    const toolIndex = lines.findIndex((line) => line.includes("工具：web_search"));
    const answerIndex = lines.findIndex((line) => line.includes("最终回答"));
    const assistantLabels = lines.filter((line) => line.trim() === "Sakura");

    assert.ok(toolIndex >= 0, "tool card should be rendered");
    assert.ok(answerIndex >= 0, "assistant answer should be rendered");
    assert.ok(toolIndex < answerIndex, "tool card should remain at its event position");
    assert.equal(assistantLabels.length, 1, "empty tool-calling assistant messages should not add labels");
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});

test("anchors the composer at the terminal bottom for a short transcript", async () => {
  const setup = await createTestRenderer({ width: 80, height: 24, exitOnCtrlC: false });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });

  try {
    client.emit({
      protocol: 1,
      type: "assistant_delta",
      eventId: 1,
      messageId: "assistant-1",
      delta: "短回答",
    });
    await setup.waitForFrame((frame) => frame.includes("短回答") && frame.includes("Enter 提交"));
    await setup.renderOnce();
    const lines = setup.captureCharFrame().split("\n");
    const answerIndex = lines.findIndex((line) => line.includes("短回答"));
    const hintIndex = lines.findIndex((line) => line.includes("Enter 提交"));
    const bottomBorderLine = lines.reduce(
      (last, line, index) => line.includes("└") ? index : last,
      -1,
    );

    assert.ok(answerIndex >= 0, "assistant answer should be rendered");
    assert.ok(hintIndex > answerIndex, "composer should follow the transcript");
    assert.ok(bottomBorderLine >= lines.length - 3, `composer should stay at the bottom (${bottomBorderLine}/${lines.length})`);
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});

test("shows an explicit working status while the Agent Loop is running", async () => {
  const setup = await createTestRenderer({ width: 70, height: 20, exitOnCtrlC: false });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });

  try {
    client.emit({ protocol: 1, type: "agent_started", eventId: 1 });
    await setup.waitForFrame((frame) => frame.includes("正在处理请求"));
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});

test("animates the working status while the Agent Loop is running", async () => {
  const setup = await createTestRenderer({ width: 70, height: 20, exitOnCtrlC: false });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });

  try {
    client.emit({ protocol: 1, type: "agent_started", eventId: 1 });
    await setup.waitForFrame((frame) => frame.includes("正在处理请求"));
    const firstStatus = setup.captureCharFrame().split("\n").find((line) => line.includes("正在处理请求"));

    await new Promise((resolve) => setTimeout(resolve, 180));
    await setup.renderOnce();
    const secondStatus = setup.captureCharFrame().split("\n").find((line) => line.includes("正在处理请求"));

    assert.ok(firstStatus, "working status should be visible");
    assert.ok(secondStatus, "working status should remain visible");
    assert.notEqual(secondStatus, firstStatus, "working status should visibly advance its animation");
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});

test("places the working status below the transcript and above the composer", async () => {
  const setup = await createTestRenderer({ width: 80, height: 24, exitOnCtrlC: false });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });

  try {
    client.emit({
      protocol: 1,
      type: "assistant_delta",
      eventId: 1,
      messageId: "assistant-1",
      delta: "正在查询天气",
    });
    client.emit({ protocol: 1, type: "agent_started", eventId: 2 });
    await setup.waitForFrame((frame) => frame.includes("正在查询天气") && frame.includes("正在处理请求"));

    const lines = setup.captureCharFrame().split("\n");
    const answerIndex = lines.findIndex((line) => line.includes("正在查询天气"));
    const workingIndex = lines.findIndex((line) => line.includes("正在处理请求"));
    const hintIndex = lines.findIndex((line) => line.includes("Enter 提交"));

    assert.ok(answerIndex >= 0, "assistant answer should be rendered");
    assert.ok(workingIndex > answerIndex, "working status should be below the transcript");
    assert.ok(hintIndex > workingIndex, "composer should remain below the working status");
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});

test("keeps a multi-line composer visible below a bounded transcript viewport", async () => {
  const setup = await createTestRenderer({ width: 70, height: 20, exitOnCtrlC: false });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });

  try {
    client.emit({
      protocol: 1,
      type: "assistant_delta",
      eventId: 1,
      messageId: "assistant-1",
      delta: Array.from({ length: 30 }, (_, index) => `回答第${index + 1}行：长文本布局测试`).join("\n"),
    });
    await setup.renderOnce();
    const lines = setup.captureCharFrame().split("\n");
    const hintLine = lines.findIndex((line) => line.includes("Enter 提交"));
    const bottomBorderLine = lines.findIndex((line) => line.includes("└"));
    assert.ok(hintLine >= 0, "composer hint should remain visible");
    assert.ok(bottomBorderLine - hintLine >= 4, "composer should reserve multiple rows");
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});

test("tool cards stay collapsed until Ctrl+O expands them", async () => {
  const setup = await createTestRenderer({ width: 70, height: 20 });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });

  try {
    client.emit({
      protocol: 1,
      type: "tool_start",
      eventId: 1,
      toolCallId: "tool-1",
      name: "read",
      args: { path: "README.md" },
    });
    client.emit({
      protocol: 1,
      type: "tool_end",
      eventId: 2,
      toolCallId: "tool-1",
      result: "long tool result",
      isError: false,
    });

    await setup.renderOnce();
    assert.match(setup.captureCharFrame(), /工具：read/u);
    assert.doesNotMatch(setup.captureCharFrame(), /long tool result/u);

    setup.mockInput.pressKey("o", { ctrl: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await setup.renderOnce();
    assert.match(setup.captureCharFrame(), /long tool result/u);
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});

test("submits the composer with Enter and queues a follow-up with Alt+Enter", async () => {
  const setup = await createTestRenderer({ width: 70, height: 20 });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });

  try {
    await setup.mockInput.typeText("你好");
    setup.mockInput.pressEnter();
    await setup.waitFor(() => client.sent.some((command) => command.type === "prompt"));
    assert.deepEqual(client.sent.find((command) => command.type === "prompt"), {
      protocol: 1,
      type: "prompt",
      requestId: "input-1",
      text: "你好",
    });

    await setup.mockInput.typeText("请继续");
    setup.mockInput.pressEnter({ meta: true });
    await setup.waitFor(() => client.sent.some((command) => command.type === "follow_up"));
    assert.deepEqual(client.sent.find((command) => command.type === "follow_up"), {
      protocol: 1,
      type: "follow_up",
      requestId: "input-2",
      text: "请继续",
    });
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});

test("keeps clipboard image references in the composer and preserves text fallback", async () => {
  const setup = await createTestRenderer({ width: 70, height: 20, exitOnCtrlC: false });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });

  try {
    setup.mockInput.pressKey("v", { ctrl: true });
    await setup.waitFor(() => client.sent.some((command) => command.type === "clipboard_paste"));
    client.emit({
      protocol: 1,
      type: "clipboard_pasted",
      requestId: "clipboard-1",
      attachment: { path: "attachments/login.png", mimeType: "image/png" },
    } as HostEvent);
    await setup.waitForFrame((frame) => frame.includes("图片附件：1 张"));

    client.emit({ protocol: 1, type: "clipboard_pasted", requestId: "clipboard-2", text: "补充说明" } as HostEvent);
    await setup.mockInput.typeText("检查截图");
    setup.mockInput.pressEnter();
    await setup.waitFor(() => client.sent.some((command) => command.type === "prompt"));
    assert.deepEqual(client.sent.find((command) => command.type === "prompt"), {
      protocol: 1,
      type: "prompt",
      requestId: "input-2",
      text: "补充说明检查截图",
      images: [{ path: "attachments/login.png", mimeType: "image/png" }],
    });

    client.emit({ protocol: 1, type: "image_attachments_cleared", requestId: "input-2" } as HostEvent);
    await setup.waitForFrame((frame) => !frame.includes("图片附件：1 张"));
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});

test("maps Escape, Alt+Up, and double Ctrl+C to their conversation actions", async () => {
  const setup = await createTestRenderer({ width: 70, height: 20, exitOnCtrlC: false });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });

  try {
    client.emit({ protocol: 1, type: "agent_started", eventId: 1 });
    setup.mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 40));
    await setup.waitFor(() => client.sent.some((command) => command.type === "abort"));

    client.emit({
      protocol: 1,
      type: "queue_changed",
      eventId: 2,
      steering: ["先完成类型检查"],
      followUp: ["然后补测试"],
    });
    setup.mockInput.pressArrow("up", { meta: true });
    await setup.waitFor(() => client.sent.some((command) => command.type === "dequeue"));
    await setup.waitForFrame((frame) => frame.includes("先完成类型检查"));

    setup.mockInput.pressCtrlC();
    await new Promise((resolve) => setTimeout(resolve, 20));
    setup.mockInput.pressCtrlC();
    await app.waitForExit();

    assert.equal(client.sent.find((command) => command.type === "abort")?.type, "abort");
    assert.equal(client.sent.find((command) => command.type === "dequeue")?.type, "dequeue");
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});

class FakeRuntimeClient implements SakuraRuntimeClientPort {
  readonly sent: FrontendCommand[] = [];
  readonly #listeners = new Set<(event: HostEvent) => void>();

  send(command: FrontendCommand): void {
    this.sent.push(command);
  }

  onEvent(listener: (event: HostEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  emit(event: HostEvent): void {
    for (const listener of this.#listeners) listener(event);
  }
}
