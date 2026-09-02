import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { JsonlDecoder, encodeFrame } from "../src/sakura/tui/protocol/jsonl.js";
import {
  isFrontendCommand,
  type FrontendCommand,
  type HostEvent,
  type SessionSnapshot,
} from "../src/sakura/tui/protocol/schema.js";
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

test("Sakura frontend reaches runtime_ready through JSONL without Pi InteractiveMode", async () => {
  const bridge = new InMemoryHostProcess();
  const runtime = new FakeRuntime();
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
  assert.equal(runtime.bindCalls, 1);
  assert.equal(events.find((event) => event.type === "runtime_ready")?.type, "runtime_ready");
  const hostSource = await readFile(fileURLToPath(new URL("../src/pi/tui-host.ts", import.meta.url)), "utf8");
  assert.doesNotMatch(hostSource, /\bInteractiveMode\b/u);

  await client.shutdown();
  assert.equal(runtime.disposeCalls, 1);
});

class FakeRuntime implements SakuraTuiRuntimePort {
  readonly session: SessionSnapshot = { id: "session-1", title: "Sakura" };
  bindCalls = 0;
  disposeCalls = 0;

  async dispose(): Promise<void> {
    this.disposeCalls += 1;
  }

  async prompt(_text: string): Promise<void> {}

  async followUp(_text: string): Promise<void> {}

  async abort(): Promise<void> {}

  async dequeue(): Promise<void> {}

  setBeforeSessionInvalidate(_callback: (() => void) | undefined): void {}

  setRebindSession(_callback: ((session: unknown) => Promise<void>) | undefined): void {}

  async bindSession(_ui: SakuraTuiExtensionUi): Promise<void> {
    this.bindCalls += 1;
  }

  subscribeEvents(_listener: (event: HostEvent) => void): () => void {
    return () => undefined;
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
      this.#pending = this.#pending.then(async () => {
        for (const message of this.#inputDecoder.push(value)) {
          if (isFrontendCommand(message)) await this.#commandHandler?.(message);
        }
      });
      return value.length;
    },
    end: (): number => 0,
  };
  exitCode: number | null = null;
  #commandHandler: ((command: FrontendCommand) => void | Promise<void>) | undefined;
  #pending = Promise.resolve();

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

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.fail("Timed out waiting for the JSONL Host bridge");
}
