import assert from "node:assert/strict";
import test from "node:test";

import { createTestRenderer } from "@opentui/core/testing";

import type { FrontendCommand, HostEvent } from "../../src/sakura/tui/protocol/schema.js";
import {
  createSakuraTuiApp,
  type SakuraRuntimeClientPort,
} from "../../src/sakura/tui/opentui/app.js";

test("completes a Sakura command without executing it in the Bun frontend", async () => {
  const setup = await createTestRenderer({ width: 70, height: 20, exitOnCtrlC: false });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });

  try {
    await setup.mockInput.typeText("/sakura-st");
    await setup.waitForFrame((frame) => frame.includes("/sakura-status"));

    setup.mockInput.pressTab();
    await setup.waitForFrame((frame) => frame.includes("/sakura-status "));
    assert.equal(client.sent.some((command) => command.type === "command"), false);

    setup.mockInput.pressEnter();
    await setup.waitFor(() => client.sent.some((command) => command.type === "command"));
    assert.deepEqual(client.sent.find((command) => command.type === "command"), {
      protocol: 1,
      type: "command",
      requestId: "input-1",
      text: "/sakura-status",
    });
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
}
