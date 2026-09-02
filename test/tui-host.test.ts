import assert from "node:assert/strict";
import test from "node:test";

import type { FrontendCommand, HostEvent } from "../src/sakura/tui/protocol/schema.js";
import {
  createSakuraTuiHost,
  type SakuraTuiHostTransport,
  type SakuraTuiRuntimePort,
} from "../src/sakura/tui/host/host.js";

test("does not create the runtime before frontend_ready", async () => {
  const harness = createHostHarness();

  await harness.host.start();
  assert.equal(harness.createRuntimeCalls, 0);

  await harness.frontend.emit({
    protocol: 1,
    type: "frontend_ready",
    uiVersion: "0.1.0",
    terminalCapabilities: {},
  });

  assert.equal(harness.createRuntimeCalls, 1);
  assert.equal(harness.frontend.takeEvent("runtime_ready")?.type, "runtime_ready");
});

test("turns select into one request and resolves it once", async () => {
  const harness = createHostHarness();
  await harness.host.start();
  await harness.frontend.emit({ protocol: 1, type: "frontend_ready", uiVersion: "0.1.0", terminalCapabilities: {} });

  const pending = harness.host.ui.select("Choose", ["a", "b"]);
  const request = harness.frontend.takeEvent("ui_request");
  assert.ok(request);
  assert.equal(request.kind, "select");

  await harness.frontend.emit({
    protocol: 1,
    type: "ui_response",
    requestId: request.requestId,
    status: "ok",
    value: "b",
  });
  assert.equal(await pending, "b");

  await harness.frontend.emit({
    protocol: 1,
    type: "ui_response",
    requestId: request.requestId,
    status: "ok",
    value: "a",
  });
  assert.equal(harness.frontend.eventsOf("diagnostic").length, 1);
});

test("keeps Pi custom UI isolated and provides a Pi TUI recovery hint", async () => {
  const harness = createHostHarness();
  await harness.host.start();
  await harness.frontend.emit({ protocol: 1, type: "frontend_ready", uiVersion: "0.1.0", terminalCapabilities: {} });

  const custom = (harness.host.ui as unknown as { custom(): Promise<unknown> }).custom;
  assert.equal(await custom(), undefined);
  assert.deepEqual(harness.frontend.takeEvent("notification"), {
    protocol: 1,
    type: "notification",
    level: "warning",
    message: "此 Pi 自定义组件仅支持 sakura --tui pi。",
  });
});

test("cancels pending dialogs and disposes the runtime during shutdown", async () => {
  const harness = createHostHarness();
  await harness.host.start();
  await harness.frontend.emit({ protocol: 1, type: "frontend_ready", uiVersion: "0.1.0", terminalCapabilities: {} });

  const pending = harness.host.ui.input("Key");
  await harness.host.shutdown("test");

  assert.equal(await pending, undefined);
  assert.equal(harness.runtime.disposeCalls, 1);
  assert.equal(harness.frontend.sent.some((event) => (event as { type: string }).type === "ui_cancelled"), true);
  assert.equal(harness.frontend.takeEvent("shutdown_complete")?.type, "shutdown_complete");
});

test("forwards mapped session events after binding the runtime session", async () => {
  const harness = createHostHarness();
  await harness.host.start();
  await harness.frontend.emit({ protocol: 1, type: "frontend_ready", uiVersion: "0.1.0", terminalCapabilities: {} });

  harness.runtime.emitSessionEvent({
    protocol: 1,
    type: "assistant_delta",
    eventId: 1,
    messageId: "assistant-1",
    delta: "你好",
  });

  assert.deepEqual(harness.frontend.takeEvent("assistant_delta"), {
    protocol: 1,
    type: "assistant_delta",
    eventId: 1,
    messageId: "assistant-1",
    delta: "你好",
  });
});

test("dispatches prompt, follow-up, abort, and dequeue commands to the runtime", async () => {
  const harness = createHostHarness();
  await harness.host.start();
  await harness.frontend.emit({ protocol: 1, type: "frontend_ready", uiVersion: "0.1.0", terminalCapabilities: {} });

  await harness.frontend.emit({ protocol: 1, type: "prompt", requestId: "input-1", text: "实现登录" });
  await harness.frontend.emit({ protocol: 1, type: "follow_up", requestId: "input-2", text: "补充测试" });
  await harness.frontend.emit({ protocol: 1, type: "abort", requestId: "input-3" });
  await harness.frontend.emit({ protocol: 1, type: "dequeue", requestId: "input-4" });

  assert.deepEqual(harness.runtime.promptCalls, ["实现登录"]);
  assert.deepEqual(harness.runtime.followUpCalls, ["补充测试"]);
  assert.equal(harness.runtime.abortCalls, 1);
  assert.equal(harness.runtime.dequeueCalls, 1);
});

test("forwards image references to the runtime and clears them only after prompt acceptance", async () => {
  const harness = createHostHarness();
  await harness.host.start();
  await harness.frontend.emit({ protocol: 1, type: "frontend_ready", uiVersion: "0.1.0", terminalCapabilities: {} });

  const images = [{ path: "attachments/login.png", mimeType: "image/png" }];
  await harness.frontend.emit({
    protocol: 1,
    type: "prompt",
    requestId: "input-image-1",
    text: "检查这张截图",
    images,
  } as FrontendCommand);

  assert.deepEqual(harness.runtime.imagePromptCalls, [{ text: "检查这张截图", images }]);
  assert.deepEqual(harness.frontend.takeEvent("image_attachments_cleared"), {
    protocol: 1,
    type: "image_attachments_cleared",
    requestId: "input-image-1",
  });
});

test("maps clipboard image and text results to protocol events without image bytes", async () => {
  const harness = createHostHarness();
  await harness.host.start();
  await harness.frontend.emit({ protocol: 1, type: "frontend_ready", uiVersion: "0.1.0", terminalCapabilities: {} });

  await harness.frontend.emit({ protocol: 1, type: "clipboard_paste", requestId: "clipboard-image" } as FrontendCommand);
  assert.deepEqual(harness.frontend.takeEvent("clipboard_pasted"), {
    protocol: 1,
    type: "clipboard_pasted",
    requestId: "clipboard-image",
    attachment: { path: "attachments/login.png", mimeType: "image/png" },
  });

  harness.runtime.clipboardResult = { text: "保留剪贴板文本" };
  await harness.frontend.emit({ protocol: 1, type: "clipboard_paste", requestId: "clipboard-text" } as FrontendCommand);
  assert.deepEqual(harness.frontend.takeEvent("clipboard_pasted"), {
    protocol: 1,
    type: "clipboard_pasted",
    requestId: "clipboard-text",
    text: "保留剪贴板文本",
  });
});

test("routes a built-in command through the Host command port", async () => {
  const harness = createHostHarness();
  await harness.host.start();
  await harness.frontend.emit({ protocol: 1, type: "frontend_ready", uiVersion: "0.1.0", terminalCapabilities: {} });

  await harness.frontend.emit({
    protocol: 1,
    type: "command",
    requestId: "command-1",
    text: "/new",
  });

  assert.equal(harness.runtime.newSessionCalls, 1);
});

test("forwards a non-Pi slash command to the session so Sakura extensions remain usable", async () => {
  const harness = createHostHarness();
  await harness.host.start();
  await harness.frontend.emit({ protocol: 1, type: "frontend_ready", uiVersion: "0.1.0", terminalCapabilities: {} });

  await harness.frontend.emit({
    protocol: 1,
    type: "command",
    requestId: "command-1",
    text: "/sakura-status",
  });

  assert.deepEqual(harness.runtime.promptCalls, ["/sakura-status"]);
});

test("publishes a model update after the Host handles a model command", async () => {
  const harness = createHostHarness();
  await harness.host.start();
  await harness.frontend.emit({ protocol: 1, type: "frontend_ready", uiVersion: "0.1.0", terminalCapabilities: {} });

  await harness.frontend.emit({
    protocol: 1,
    type: "command",
    requestId: "command-1",
    text: "/model provider/model-2",
  });

  assert.deepEqual(harness.frontend.takeEvent("model_changed"), {
    protocol: 1,
    type: "model_changed",
    model: { provider: "provider", id: "model-2", name: "Model 2" },
  });
});

test("routes shortcut actions through the same Host command port without replaying a prompt", async () => {
  const harness = createHostHarness();
  await harness.host.start();
  await harness.frontend.emit({ protocol: 1, type: "frontend_ready", uiVersion: "0.1.0", terminalCapabilities: {} });

  await harness.frontend.emit({ protocol: 1, type: "shortcut", requestId: "shortcut-1", action: "cycle_model_forward" });
  await harness.frontend.emit({ protocol: 1, type: "shortcut", requestId: "shortcut-2", action: "cycle_thinking" });
  await harness.frontend.emit({ protocol: 1, type: "shortcut", requestId: "shortcut-3", action: "copy_last_message" });

  assert.equal(harness.runtime.cycleModelCalls, 1);
  assert.equal(harness.runtime.cycleThinkingCalls, 1);
  assert.equal(harness.runtime.copyLastMessageCalls, 1);
  assert.deepEqual(harness.runtime.promptCalls, []);
  assert.deepEqual(harness.frontend.takeEvent("model_changed"), {
    protocol: 1,
    type: "model_changed",
    model: { provider: "provider", id: "model-3", name: "Model 3" },
  });
});

test("publishes display-only task snapshots only when they change", async () => {
  const harness = createHostHarness();
  await harness.host.start();
  await harness.frontend.emit({ protocol: 1, type: "frontend_ready", uiVersion: "0.1.0", terminalCapabilities: {} });

  assert.deepEqual(harness.frontend.takeEvent("task_snapshot"), {
    protocol: 1,
    type: "task_snapshot",
    task: { stage: "implementing", activeStep: "实现登录修复", review: "not_started", changedFileCount: 0 },
  });

  await harness.frontend.emit({ protocol: 1, type: "prompt", requestId: "input-1", text: "继续" });
  assert.equal(harness.frontend.takeEvent("task_snapshot"), undefined);

  harness.setTaskSnapshot({ stage: "implementing", activeStep: "补充测试", review: "not_started", changedFileCount: 2 });
  await harness.frontend.emit({ protocol: 1, type: "prompt", requestId: "input-2", text: "继续" });
  assert.deepEqual(harness.frontend.takeEvent("task_snapshot"), {
    protocol: 1,
    type: "task_snapshot",
    task: { stage: "implementing", activeStep: "补充测试", review: "not_started", changedFileCount: 2 },
  });
});

test("publishes a serializable session tree after the runtime is ready", async () => {
  const harness = createHostHarness();
  await harness.host.start();
  await harness.frontend.emit({ protocol: 1, type: "frontend_ready", uiVersion: "0.1.0", terminalCapabilities: {} });

  assert.deepEqual(harness.frontend.takeEvent("session_tree"), {
    protocol: 1,
    type: "session_tree",
    nodes: [{ id: "entry-1", type: "message", depth: 0, label: "实现登录", selected: true }],
  });
});

test("returns a read-only workspace diff only after an explicit frontend request", async () => {
  const harness = createHostHarness();
  await harness.host.start();
  await harness.frontend.emit({ protocol: 1, type: "frontend_ready", uiVersion: "0.1.0", terminalCapabilities: {} });

  await harness.frontend.emit({
    protocol: 1,
    type: "show_diff",
    requestId: "diff-1",
  } as unknown as FrontendCommand);

  assert.deepEqual(harness.frontend.takeEvent("workspace_diff"), {
    protocol: 1,
    type: "workspace_diff",
    snapshot: {
      status: "ready",
      changedFiles: ["src/login.ts"],
      diff: "diff --git a/src/login.ts b/src/login.ts",
      truncated: false,
      warnings: [],
    },
  });
});

function createHostHarness() {
  const frontend = new InMemoryTransport();
  let createRuntimeCalls = 0;
  let beforeInvalidate: (() => void) | undefined;
  let sessionEventListener: ((event: HostEvent) => void) | undefined;
  let taskSnapshot = { stage: "implementing", activeStep: "实现登录修复", review: "not_started", changedFileCount: 0 };
  const runtime: SakuraTuiRuntimePort & {
    disposeCalls: number;
    promptCalls: string[];
    imagePromptCalls: Array<{ text: string; images: unknown }>;
    clipboardResult: { attachment?: { path: string; mimeType: string }; text?: string };
    followUpCalls: string[];
    abortCalls: number;
    dequeueCalls: number;
    newSessionCalls: number;
    cycleModelCalls: number;
    cycleThinkingCalls: number;
    copyLastMessageCalls: number;
    model?: { provider: string; id: string; name: string };
    prompt(text: string, images?: unknown): Promise<void>;
    followUp(text: string): Promise<void>;
    abort(): Promise<void>;
    dequeue(): Promise<void>;
    pasteClipboard(): Promise<{ attachment?: { path: string; mimeType: string }; text?: string }>;
    getBuiltinCommandPort(): {
      newSession(): Promise<void>;
      selectModel(reference?: string): Promise<void>;
      cycleModel(direction: "forward" | "backward"): Promise<{ value: string; label: string } | undefined>;
      cycleThinkingLevel(): string | undefined;
      copyLastMessage(): Promise<boolean>;
      notify(): void;
      shutdown(): Promise<void>;
    };
    getSessionTree(): Array<{ id: string; type: string; depth: number; label: string; selected: boolean }>;
    getWorkspaceDiff(): Promise<{ status: "ready"; changedFiles: string[]; diff: string; truncated: boolean; warnings: string[] }>;
    emitSessionEvent(event: HostEvent): void;
  } = {
    session: { id: "session-1", title: "Sakura" },
    disposeCalls: 0,
    promptCalls: [],
    imagePromptCalls: [],
    clipboardResult: { attachment: { path: "attachments/login.png", mimeType: "image/png" } },
    followUpCalls: [],
    abortCalls: 0,
    dequeueCalls: 0,
    newSessionCalls: 0,
    cycleModelCalls: 0,
    cycleThinkingCalls: 0,
    copyLastMessageCalls: 0,
    model: { provider: "provider", id: "model-1", name: "Model 1" },
    dispose: async () => { runtime.disposeCalls += 1; },
    prompt: async (text, images) => {
      runtime.promptCalls.push(text);
      if (images !== undefined) runtime.imagePromptCalls.push({ text, images });
    },
    followUp: async (text) => { runtime.followUpCalls.push(text); },
    abort: async () => { runtime.abortCalls += 1; },
    dequeue: async () => { runtime.dequeueCalls += 1; },
    pasteClipboard: async () => runtime.clipboardResult,
    getBuiltinCommandPort: () => ({
      newSession: async () => { runtime.newSessionCalls += 1; },
      selectModel: async () => { runtime.model = { provider: "provider", id: "model-2", name: "Model 2" }; },
      cycleModel: async () => {
        runtime.cycleModelCalls += 1;
        runtime.model = { provider: "provider", id: "model-3", name: "Model 3" };
        return { value: "provider/model-3", label: "Model 3" };
      },
      cycleThinkingLevel: () => {
        runtime.cycleThinkingCalls += 1;
        return "medium";
      },
      copyLastMessage: async () => {
        runtime.copyLastMessageCalls += 1;
        return true;
      },
      notify: () => undefined,
      shutdown: async () => undefined,
    }),
    getSessionTree: () => [{ id: "entry-1", type: "message", depth: 0, label: "实现登录", selected: true }],
    getWorkspaceDiff: async () => ({
      status: "ready",
      changedFiles: ["src/login.ts"],
      diff: "diff --git a/src/login.ts b/src/login.ts",
      truncated: false,
      warnings: [],
    }),
    setBeforeSessionInvalidate: (callback: (() => void) | undefined) => { beforeInvalidate = callback; },
    setRebindSession: (_callback) => undefined,
    bindSession: async () => undefined,
    subscribeEvents: (listener) => {
      sessionEventListener = listener;
      return () => { sessionEventListener = undefined; };
    },
    emitSessionEvent: (event) => sessionEventListener?.(event),
  };
  const host = createSakuraTuiHost({
    transport: frontend,
    createRuntime: async () => {
      createRuntimeCalls += 1;
      return runtime;
    },
    getTaskSnapshot: () => taskSnapshot,
    hostVersion: "0.1.0-test",
  });

  return {
    host,
    frontend,
    runtime,
    beforeInvalidate,
    setTaskSnapshot: (next: typeof taskSnapshot) => { taskSnapshot = next; },
    get createRuntimeCalls() { return createRuntimeCalls; },
  };
}

class InMemoryTransport implements SakuraTuiHostTransport {
  #handler: ((command: FrontendCommand) => void | Promise<void>) | undefined;
  readonly sent: HostEvent[] = [];

  send(event: HostEvent): void {
    this.sent.push(event);
  }

  onCommand(handler: (command: FrontendCommand) => void | Promise<void>): () => void {
    this.#handler = handler;
    return () => { this.#handler = undefined; };
  }

  async emit(command: FrontendCommand): Promise<void> {
    await this.#handler?.(command);
  }

  takeEvent<Type extends HostEvent["type"]>(type: Type): Extract<HostEvent, { type: Type }> | undefined {
    const index = this.sent.findIndex((event) => event.type === type);
    if (index < 0) return undefined;
    return this.sent.splice(index, 1)[0] as Extract<HostEvent, { type: Type }>;
  }

  eventsOf<Type extends HostEvent["type"]>(type: Type): Array<Extract<HostEvent, { type: Type }>> {
    return this.sent.filter((event) => event.type === type) as Array<Extract<HostEvent, { type: Type }>>;
  }
}
