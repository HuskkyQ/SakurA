import assert from "node:assert/strict";
import test from "node:test";

import { JsonlDecoder, encodeFrame } from "../src/sakura/tui/protocol/jsonl.js";
import type { FrontendCommand, HostEvent, SessionSnapshot } from "../src/sakura/tui/protocol/schema.js";
import {
  createSakuraTuiHost,
  type SakuraTuiHostTransport,
  type SakuraTuiRuntimePort,
} from "../src/sakura/tui/host/host.js";
import type { SakuraTuiExtensionUi } from "../src/sakura/tui/host/ui-bridge.js";
import {
  SakuraRuntimeClient,
  type SakuraRuntimeHostProcess,
} from "../src/sakura/tui/opentui/client.js";

test("prompt -> assistant stream -> tool -> confirmation -> shutdown uses one ordered JSONL bridge", async () => {
  const bridge = new InMemoryHostProcess();
  const runtime = new ScriptedRuntime();
  const host = createSakuraTuiHost({
    transport: bridge,
    hostVersion: "0.1.0-test",
    createRuntime: async () => runtime,
  });
  await host.start();

  const client = await SakuraRuntimeClient.spawn({
    nodePath: "/node",
    hostEntry: "/host/main.js",
    spawn: () => bridge,
    wait: async () => undefined,
  });
  const events: HostEvent[] = [];
  client.onEvent((event) => events.push(event));

  client.send({ protocol: 1, type: "frontend_ready", uiVersion: "0.1.0-test", terminalCapabilities: {} });
  await waitFor(() => events.some((event) => event.type === "runtime_ready"));

  client.send({ protocol: 1, type: "prompt", requestId: "input-1", text: "实现登录修复" });
  await waitFor(() => events.some((event) => event.type === "ui_request"));
  const request = events.find((event): event is Extract<HostEvent, { type: "ui_request" }> => event.type === "ui_request");
  assert.ok(request);
  client.send({ protocol: 1, type: "ui_response", requestId: request.requestId, status: "ok", value: true });

  await waitFor(() => events.some((event) => event.type === "message_final"));
  assert.deepEqual(
    events.filter((event) => ["message_started", "assistant_delta", "tool_start", "tool_end", "message_final"].includes(event.type)).map((event) => event.type),
    ["message_started", "assistant_delta", "tool_start", "tool_end", "message_final"],
  );

  await client.shutdown();
  assert.equal(runtime.disposeCalls, 1);
});

class ScriptedRuntime implements SakuraTuiRuntimePort {
  readonly session: SessionSnapshot = { id: "session-1", title: "Sakura" };
  disposeCalls = 0;
  #listener: ((event: HostEvent) => void) | undefined;
  #ui: SakuraTuiExtensionUi | undefined;

  async dispose(): Promise<void> {
    this.disposeCalls += 1;
  }

  async prompt(_text: string): Promise<void> {
    this.#listener?.({
      protocol: 1,
      type: "message_started",
      eventId: 1,
      messageId: "assistant-1",
      role: "assistant",
      text: "",
      streaming: true,
    });
    this.#listener?.({ protocol: 1, type: "assistant_delta", eventId: 2, messageId: "assistant-1", delta: "准备修复。" });
    this.#listener?.({
      protocol: 1,
      type: "tool_start",
      eventId: 3,
      toolCallId: "tool-1",
      name: "edit",
      args: { path: "src/login.ts" },
    });
    await this.#ui?.confirm("确认修改", "继续写入吗？");
    this.#listener?.({
      protocol: 1,
      type: "tool_end",
      eventId: 4,
      toolCallId: "tool-1",
      result: "已完成",
      isError: false,
    });
    this.#listener?.({ protocol: 1, type: "message_final", eventId: 5, messageId: "assistant-1" });
  }

  async followUp(_text: string): Promise<void> {}

  async abort(): Promise<void> {}

  async dequeue(): Promise<void> {}

  setBeforeSessionInvalidate(_callback: (() => void) | undefined): void {}

  setRebindSession(_callback: ((session: unknown) => Promise<void>) | undefined): void {}

  async bindSession(ui: SakuraTuiExtensionUi): Promise<void> {
    this.#ui = ui;
  }

  subscribeEvents(listener: (event: HostEvent) => void): () => void {
    this.#listener = listener;
    return () => { this.#listener = undefined; };
  }
}

class InMemoryHostProcess implements SakuraRuntimeHostProcess, SakuraTuiHostTransport {
  readonly #inputDecoder = new JsonlDecoder();
  readonly #stdout = new ControlledReadableStream();
  readonly #stderr = new ControlledReadableStream();
  readonly stdout = this.#stdout.stream;
  readonly stderr = this.#stderr.stream;
  readonly #exited = deferred<number>();
  readonly exited = this.#exited.promise;
  readonly stdin = {
    write: (value: string): number => {
      for (const message of this.#inputDecoder.push(value)) {
        if (isFrontendCommand(message)) {
          void Promise.resolve(this.#commandHandler?.(message)).catch(() => undefined);
        }
      }
      return value.length;
    },
    end: (): number => 0,
  };
  exitCode: number | null = null;
  #commandHandler: ((command: FrontendCommand) => void | Promise<void>) | undefined;

  kill(): void {
    this.exit(1);
  }

  send(event: HostEvent): void {
    this.#stdout.write(encodeFrame(event));
    if (event.type === "shutdown_complete") this.exit(0);
  }

  onCommand(handler: (command: FrontendCommand) => void | Promise<void>): () => void {
    this.#commandHandler = handler;
    return () => { this.#commandHandler = undefined; };
  }

  private exit(code: number): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.#stdout.close();
    this.#stderr.close();
    this.#exited.resolve(code);
  }
}

class ControlledReadableStream {
  readonly stream: ReadableStream<Uint8Array>;
  readonly #encoder = new TextEncoder();
  #controller: ReadableStreamDefaultController<Uint8Array> | undefined;

  constructor() {
    this.stream = new ReadableStream<Uint8Array>({
      start: (controller) => { this.#controller = controller; },
    });
  }

  write(value: string): void {
    this.#controller?.enqueue(this.#encoder.encode(value));
  }

  close(): void {
    this.#controller?.close();
  }
}

function isFrontendCommand(message: unknown): message is FrontendCommand {
  return typeof message === "object" && message !== null && "type" in message && [
    "frontend_ready", "prompt", "ui_response", "shutdown", "abort", "follow_up", "dequeue",
  ].includes((message as { type: string }).type);
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 100; index += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.fail("Timed out waiting for expected protocol event");
}
