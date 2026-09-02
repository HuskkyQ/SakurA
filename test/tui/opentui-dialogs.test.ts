import assert from "node:assert/strict";
import test from "node:test";

import { createTestRenderer } from "@opentui/core/testing";

import type { FrontendCommand, HostEvent } from "../../src/sakura/tui/protocol/schema.js";
import {
  createSakuraTuiApp,
  type SakuraRuntimeClientPort,
} from "../../src/sakura/tui/opentui/app.js";

test("renders one select dialog and then the queued confirmation", async () => {
  const setup = await createTestRenderer({ width: 70, height: 20, exitOnCtrlC: false });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });

  try {
    client.emit(uiRequest("r1", "select", "模型", { options: ["a", "b"] }));
    client.emit(uiRequest("r2", "confirm", "删除", { message: "继续吗？" }));

    await setup.waitForFrame((frame) => frame.includes("模型"));
    setup.mockInput.pressArrow("down");
    setup.mockInput.pressEnter();
    await setup.waitFor(() => responses(client).length === 1);
    assert.deepEqual(responses(client), [{ protocol: 1, type: "ui_response", requestId: "r1", status: "ok", value: "b" }]);

    await setup.waitForFrame((frame) => frame.includes("删除"));
    setup.mockInput.pressEnter();
    await setup.waitFor(() => responses(client).length === 2);
    assert.deepEqual(responses(client).at(-1), {
      protocol: 1,
      type: "ui_response",
      requestId: "r2",
      status: "ok",
      value: true,
    });
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});

test("Escape cancels a focused dialog exactly once", async () => {
  const setup = await createTestRenderer({ width: 70, height: 20, exitOnCtrlC: false });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });

  try {
    client.emit(uiRequest("r1", "input", "名称", { placeholder: "输入名称" }));
    await setup.waitForFrame((frame) => frame.includes("名称"));
    setup.mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 40));
    await setup.waitFor(() => responses(client).length === 1);
    setup.mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 40));

    assert.deepEqual(responses(client), [{ protocol: 1, type: "ui_response", requestId: "r1", status: "cancelled" }]);
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});

function uiRequest(
  requestId: string,
  kind: Extract<HostEvent, { type: "ui_request" }> ["kind"],
  title: string,
  payload: Extract<HostEvent, { type: "ui_request" }> ["payload"],
): Extract<HostEvent, { type: "ui_request" }> {
  return { protocol: 1, type: "ui_request", requestId, kind, title, payload };
}

function responses(client: FakeRuntimeClient): Array<Extract<FrontendCommand, { type: "ui_response" }>> {
  return client.sent.filter((command): command is Extract<FrontendCommand, { type: "ui_response" }> => command.type === "ui_response");
}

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
