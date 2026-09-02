import assert from "node:assert/strict";
import test from "node:test";

import { createTestRenderer } from "@opentui/core/testing";

import type { FrontendCommand, HostEvent } from "../../src/sakura/tui/protocol/schema.js";
import {
  createSakuraTuiApp,
  type SakuraRuntimeClientPort,
} from "../../src/sakura/tui/opentui/app.js";
import {
  createSakuraKeybindings,
  type SakuraKeyEvent,
} from "../../src/sakura/tui/opentui/keybindings.js";

test("uses Pi-compatible defaults for the Sakura conversation actions", () => {
  const keybindings = createSakuraKeybindings({ readFile: () => undefined });

  assert.equal(keybindings.matches(key("escape"), "app.interrupt"), true);
  assert.equal(keybindings.matches(key("c", { ctrl: true }), "app.clear"), true);
  assert.equal(keybindings.matches(key("d", { ctrl: true }), "app.exit"), true);
  assert.equal(keybindings.matches(key("tab", { shift: true }), "app.thinking.cycle"), true);
  assert.equal(keybindings.matches(key("p", { ctrl: true }), "app.model.cycleForward"), true);
  assert.equal(keybindings.matches(key("p", { ctrl: true, shift: true }), "app.model.cycleBackward"), true);
  assert.equal(keybindings.matches(key("l", { ctrl: true }), "app.model.select"), true);
  assert.equal(keybindings.matches(key("o", { ctrl: true }), "app.tools.expand"), true);
  assert.equal(keybindings.matches(key("t", { ctrl: true }), "app.thinking.toggle"), true);
  assert.equal(keybindings.matches(key("return", { option: true }), "app.message.followUp"), true);
  assert.equal(keybindings.matches(key("up", { option: true }), "app.message.dequeue"), true);
  assert.equal(keybindings.matches(key("v", { ctrl: true }), "app.clipboard.pasteImage"), true);
  assert.equal(keybindings.matches(key("g", { ctrl: true }), "app.session.tree"), true);
});

test("loads Sakura-owned Pi keybinding overrides without accepting malformed values", () => {
  const keybindings = createSakuraKeybindings({
    readFile: () => JSON.stringify({
      "app.tools.expand": "ctrl+q",
      "app.message.followUp": ["alt+enter", "ctrl+enter"],
      "app.session.tree": [],
      "app.model.select": 42,
      unknown: "ctrl+w",
    }),
  });

  assert.equal(keybindings.matches(key("q", { ctrl: true }), "app.tools.expand"), true);
  assert.equal(keybindings.matches(key("o", { ctrl: true }), "app.tools.expand"), false);
  assert.equal(keybindings.matches(key("return", { ctrl: true }), "app.message.followUp"), true);
  assert.equal(keybindings.matches(key("g", { ctrl: true }), "app.session.tree"), false);
  assert.equal(keybindings.matches(key("l", { ctrl: true }), "app.model.select"), true);
});

test("normalizes common terminal names and modifiers without treating extra modifiers as a match", () => {
  const keybindings = createSakuraKeybindings({
    readFile: () => JSON.stringify({
      "app.message.copy": "meta+x",
      "app.message.followUp": "alt+enter",
    }),
  });

  assert.equal(keybindings.matches(key("kpenter", { option: true }), "app.message.followUp"), true);
  assert.equal(keybindings.matches(key("x", { meta: true }), "app.message.copy"), true);
  assert.equal(keybindings.matches(key("x", { meta: true, shift: true }), "app.message.copy"), false);
});

test("routes Pi keyboard actions through explicit Host commands", async () => {
  const setup = await createTestRenderer({ width: 70, height: 20, exitOnCtrlC: false, kittyKeyboard: true });
  const client = new FakeRuntimeClient();
  const keybindings = createSakuraKeybindings({
    readFile: () => JSON.stringify({
      "app.model.select": "ctrl+q",
      "app.thinking.cycle": "alt+t",
      "app.model.cycleForward": "alt+p",
      "app.message.copy": "alt+x",
      "app.session.tree": "alt+g",
    }),
  });
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test", keybindings });

  try {
    setup.mockInput.pressKey("q", { ctrl: true });
    await setup.waitFor(() => client.sent.some((command) => command.type === "shortcut" && command.action === "open_model_selector"));

    setup.mockInput.pressKey("t", { meta: true });
    setup.mockInput.pressKey("p", { meta: true });
    setup.mockInput.pressKey("x", { meta: true });
    await setup.waitFor(() => client.sent.filter((command) => command.type === "shortcut").length === 4);
    assert.deepEqual(client.sent.filter((command) => command.type === "shortcut").map((command) => command.action), [
      "open_model_selector",
      "cycle_thinking",
      "cycle_model_forward",
      "copy_last_message",
    ]);

    setup.mockInput.pressKey("g", { meta: true });
    await setup.waitForFrame((frame) => frame.includes("会话树"));
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});

test("honors a configured tool-output key instead of the hard-coded default", async () => {
  const setup = await createTestRenderer({ width: 70, height: 20, exitOnCtrlC: false, kittyKeyboard: true });
  const client = new FakeRuntimeClient();
  const keybindings = createSakuraKeybindings({ readFile: () => JSON.stringify({ "app.tools.expand": "ctrl+q" }) });
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test", keybindings });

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
    setup.mockInput.pressKey("o", { ctrl: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.doesNotMatch(setup.captureCharFrame(), /long tool result/u);

    setup.mockInput.pressKey("q", { ctrl: true });
    await setup.waitFor(async () => {
      await setup.renderOnce();
      return setup.captureCharFrame().includes("long tool result");
    }, { maxPasses: 50 });
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});

test("reloads keybindings after the Host reloads Sakura resources", async () => {
  const setup = await createTestRenderer({ width: 70, height: 20, exitOnCtrlC: false, kittyKeyboard: true });
  const client = new FakeRuntimeClient();
  let config = JSON.stringify({ "app.model.select": "ctrl+q" });
  const keybindings = createSakuraKeybindings({ readFile: () => config });
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test", keybindings });

  try {
    setup.mockInput.pressKey("q", { ctrl: true });
    await setup.waitFor(() => client.sent.some((command) => command.type === "shortcut" && command.action === "open_model_selector"));

    config = JSON.stringify({ "app.model.select": "ctrl+w" });
    client.emit({ protocol: 1, type: "keybindings_reloaded" } as HostEvent);
    setup.mockInput.pressKey("w", { ctrl: true });
    await setup.waitFor(() => client.sent.filter((command) => command.type === "shortcut" && command.action === "open_model_selector").length === 2);
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});

function key(name: string, modifiers: Partial<SakuraKeyEvent> = {}): SakuraKeyEvent {
  return {
    name,
    ctrl: false,
    shift: false,
    meta: false,
    option: false,
    ...modifiers,
  };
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
