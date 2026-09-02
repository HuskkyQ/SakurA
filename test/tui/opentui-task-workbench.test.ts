import assert from "node:assert/strict";
import test from "node:test";

import { createTestRenderer } from "@opentui/core/testing";

import type { FrontendCommand, HostEvent } from "../../src/sakura/tui/protocol/schema.js";
import { createSakuraTuiApp, type SakuraRuntimeClientPort } from "../../src/sakura/tui/opentui/app.js";

test("宽屏把任务轨道放在对话左侧，并保持底部输入框", async () => {
  const setup = await createTestRenderer({ width: 120, height: 28, exitOnCtrlC: false });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });
  try {
    client.emit({
      protocol: 1,
      type: "task_snapshot",
      task: { stage: "implementing", activeStep: "实现工作台", review: "not_started", changedFileCount: 2 },
    });
    client.emit({ protocol: 1, type: "assistant_delta", eventId: 1, messageId: "assistant-1", delta: "对话证据" });
    await setup.waitForFrame((frame) => frame.includes("任务交付") && frame.includes("对话证据") && frame.includes("Enter 提交"));
    const lines = setup.captureCharFrame().split("\n");
    assert.ok(lines.findIndex((line) => line.includes("任务交付")) >= 0);
    assert.ok(lines.findIndex((line) => line.includes("Enter 提交")) > lines.findIndex((line) => line.includes("对话证据")));
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});

test("窄屏折叠为单行阶段栏，Ctrl+K 展开当前阶段详情", async () => {
  const setup = await createTestRenderer({ width: 80, height: 24, exitOnCtrlC: false, kittyKeyboard: true });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });
  try {
    client.emit({
      protocol: 1,
      type: "task_snapshot",
      task: { stage: "implementing", activeStep: "实现工作台", review: "findings", changedFileCount: 2 },
    });
    await setup.waitForFrame((frame) => frame.includes("阶段：实现"));
    setup.mockInput.pressKey("k", { ctrl: true });
    await setup.waitForFrame((frame) => frame.includes("实现工作台") && frame.includes("Review 状态：findings"));
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});

test("没有 task_snapshot 时不显示任务轨道，但对话和输入框仍可用", async () => {
  const setup = await createTestRenderer({ width: 80, height: 24, exitOnCtrlC: false });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });
  try {
    client.emit({ protocol: 1, type: "assistant_delta", eventId: 1, messageId: "assistant-1", delta: "无任务快照的回答" });
    await setup.waitForFrame((frame) => frame.includes("无任务快照的回答") && frame.includes("Enter 提交"));
    assert.doesNotMatch(setup.captureCharFrame(), /任务交付/u);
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
