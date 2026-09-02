import assert from "node:assert/strict";
import test from "node:test";

import { createTestRenderer } from "@opentui/core/testing";

import type { FrontendCommand, HostEvent } from "../../src/sakura/tui/protocol/schema.js";
import {
  createSakuraTuiApp,
  type SakuraRuntimeClientPort,
} from "../../src/sakura/tui/opentui/app.js";

test("renders loading, ready, and Host error states", async () => {
  const setup = await createTestRenderer({ width: 70, height: 16 });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });

  try {
    await setup.waitForFrame((frame) => frame.includes("正在连接 Sakura Runtime"));

    client.emit({
      protocol: 1,
      type: "runtime_ready",
      session: { id: "session-1", title: "Sakura" },
    });
    await setup.waitForFrame((frame) => frame.includes("Sakura 已就绪"));

    client.emit({ protocol: 1, type: "diagnostic", level: "error", message: "测试错误" });
    await setup.waitForFrame((frame) => frame.includes("测试错误"));

    assert.equal(client.sent[0]?.type, "frontend_ready");
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});

test("keeps the composer usable after a terminal resize", async () => {
  const setup = await createTestRenderer({ width: 100, height: 24, exitOnCtrlC: false });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });

  try {
    client.emit({
      protocol: 1,
      type: "task_snapshot",
      task: { stage: "implementing", activeStep: "缩放测试", review: "not_started", changedFileCount: 1 },
    });
    setup.resize(42, 12);
    await setup.waitForFrame((frame) => frame.includes("阶段：实现") && frame.includes("输入消息或 /命令"));
    await setup.mockInput.typeText("缩放后继续发送");
    setup.mockInput.pressEnter();
    await setup.waitFor(() => client.sent.some((command) => command.type === "prompt"));
    assert.equal(client.sent.find((command) => command.type === "prompt")?.text, "缩放后继续发送");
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
