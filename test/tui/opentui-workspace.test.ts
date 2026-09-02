import assert from "node:assert/strict";
import test from "node:test";

import { createTestRenderer } from "@opentui/core/testing";

import type { FrontendCommand, HostEvent } from "../../src/sakura/tui/protocol/schema.js";
import { createSakuraTuiApp, type SakuraRuntimeClientPort } from "../../src/sakura/tui/opentui/app.js";
import { createDiffOverlay } from "../../src/sakura/tui/opentui/components/diff-overlay.js";
import { createSessionDrawer } from "../../src/sakura/tui/opentui/components/session-drawer.js";
import { createTaskRail } from "../../src/sakura/tui/opentui/components/task-rail.js";

test("opens task details without permanently reducing transcript width", async () => {
  const setup = await createTestRenderer({ width: 80, height: 20 });
  const taskRail = createTaskRail({ renderer: setup.renderer });
  setup.renderer.root.add(taskRail.root);

  try {
    taskRail.update({
      stage: "implementing",
      activeStep: "Review 登录修复",
      review: "pending",
      changedFileCount: 2,
    });
    await setup.waitForFrame((frame) => frame.includes("实现") && frame.includes("当前"));

    taskRail.toggleDetails();
    await setup.waitForFrame((frame) => frame.includes("Review") && frame.includes("登录修复"));
    assert.match(setup.captureCharFrame(), /Review[\s\S]*登录修复/u);
  } finally {
    setup.renderer.root.remove(taskRail.root);
    taskRail.dispose();
    setup.renderer.destroy();
  }
});

test("renders a split Diff in a dismissible overlay", async () => {
  const setup = await createTestRenderer({ width: 120, height: 28 });
  const overlay = createDiffOverlay({ renderer: setup.renderer });
  setup.renderer.root.add(overlay.root);

  try {
    overlay.show({
      status: "ready",
      changedFiles: ["src/example.ts"],
      diff: [
        "diff --git a/src/example.ts b/src/example.ts",
        "--- a/src/example.ts",
        "+++ b/src/example.ts",
        "@@ -1 +1 @@",
        "-const a = 1;",
        "+const a = 2;",
      ].join("\n"),
      truncated: false,
      warnings: [],
    });
    await setup.waitForFrame((frame) => frame.includes("const a = 1;") && frame.includes("const a = 2;"));
    assert.equal(overlay.view, "split");

    overlay.hide();
    await setup.waitForFrame((frame) => !frame.includes("const a = 2;"));
  } finally {
    setup.renderer.root.remove(overlay.root);
    overlay.dispose();
    setup.renderer.destroy();
  }
});

test("opens a focusable session drawer from a serializable tree", async () => {
  const setup = await createTestRenderer({ width: 80, height: 20 });
  const selected: string[] = [];
  const drawer = createSessionDrawer({ renderer: setup.renderer, onSelect: (id) => selected.push(id) });
  setup.renderer.root.add(drawer.root);

  try {
    drawer.update([{ id: "entry-1", type: "message", depth: 0, label: "实现登录", selected: true }]);
    drawer.open();
    await setup.waitForFrame((frame) => frame.includes("会话树") && frame.includes("实现登录"));

    setup.mockInput.pressEnter();
    await setup.waitFor(() => selected.includes("entry-1"));
  } finally {
    setup.renderer.root.remove(drawer.root);
    drawer.dispose();
    setup.renderer.destroy();
  }
});

test("uses keyboard shortcuts to request Diff and browse the Host session tree", async () => {
  const setup = await createTestRenderer({ width: 100, height: 24, exitOnCtrlC: false, kittyKeyboard: true });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });

  try {
    client.emit({
      protocol: 1,
      type: "session_tree",
      nodes: [{ id: "entry-1", type: "message", depth: 0, label: "实现登录", selected: true }],
    });
    setup.mockInput.pressKey("g", { ctrl: true });
    await setup.waitForFrame((frame) => frame.includes("会话树") && frame.includes("实现登录"));

    setup.mockInput.pressEscape();
    await setup.waitForFrame((frame) => !frame.includes("会话树"));

    setup.mockInput.pressKey("d", { ctrl: true, shift: true });
    await setup.waitFor(() => client.sent.some((command) => command.type === "show_diff"));
    client.emit({
      protocol: 1,
      type: "workspace_diff",
      snapshot: {
        status: "ready",
        changedFiles: ["src/example.ts"],
        diff: ["diff --git a/src/example.ts b/src/example.ts", "--- a/src/example.ts", "+++ b/src/example.ts", "@@ -1 +1 @@", "-const a = 1;", "+const a = 2;"].join("\n"),
        truncated: false,
        warnings: [],
      },
    });
    await setup.waitForFrame((frame) => frame.includes("const a = 2;"));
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
