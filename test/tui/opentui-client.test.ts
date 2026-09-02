import assert from "node:assert/strict";
import test from "node:test";

import { encodeFrame } from "../../src/sakura/tui/protocol/jsonl.js";
import type { FrontendCommand, HostEvent } from "../../src/sakura/tui/protocol/schema.js";
import {
  SakuraRuntimeClient,
  type SakuraRuntimeHostProcess,
  type SakuraRuntimeHostSpawnOptions,
} from "../../src/sakura/tui/opentui/client.js";

test("starts the Node Host with pipes and delivers validated Host events", async () => {
  const host = new FakeHostProcess();
  const calls: Array<{ command: string[]; options: SakuraRuntimeHostSpawnOptions }> = [];
  const client = await SakuraRuntimeClient.spawn({
    nodePath: "/node",
    hostEntry: "/host/main.js",
    args: ["--continue"],
    spawn: (command, options) => {
      calls.push({ command, options });
      return host;
    },
  });
  const events: HostEvent[] = [];
  client.onEvent((event) => events.push(event));

  host.writeStdout(encodeFrame({
    protocol: 1,
    type: "runtime_ready",
    session: { id: "session-1", title: "Sakura" },
  }));
  await waitFor(() => events.length === 1);

  assert.deepEqual(calls, [{
    command: ["/node", "/host/main.js", "--continue"],
    options: {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: process.env,
    },
  }]);
  assert.equal(events[0]?.type, "runtime_ready");

  host.exit(0);
  await client.shutdown();
});

test("sends shutdown exactly once when exit is requested repeatedly", async () => {
  const host = new FakeHostProcess();
  const client = await SakuraRuntimeClient.spawn({
    nodePath: "/node",
    hostEntry: "/host/main.js",
    spawn: () => host,
    wait: async () => undefined,
  });

  const first = client.shutdown();
  const second = client.shutdown();
  const shutdowns = host.stdin.frames().filter((frame): frame is Extract<FrontendCommand, { type: "shutdown" }> => frame.type === "shutdown");
  assert.equal(shutdowns.length, 1);

  host.writeStdout(encodeFrame({
    protocol: 1,
    type: "shutdown_complete",
    requestId: shutdowns[0]!.requestId,
  }));
  host.exit(0);
  await Promise.all([first, second]);

  assert.equal(host.killCalls, 0);
  assert.equal(host.stdin.endCalls, 1);
});

test("notifies an exit listener registered after the Host has already exited", async () => {
  const host = new FakeHostProcess();
  const client = await SakuraRuntimeClient.spawn({
    nodePath: "/node",
    hostEntry: "/host/main.js",
    spawn: () => host,
  });

  host.exit(1);
  await host.exited;
  let observedExitCode: number | undefined;
  client.onExit((exitCode) => { observedExitCode = exitCode; });

  assert.equal(observedExitCode, 1);
  await client.shutdown();
});

test("does not replay commands after invalid Host output or an unexpected Host exit", async () => {
  const host = new FakeHostProcess();
  const client = await SakuraRuntimeClient.spawn({
    nodePath: "/node",
    hostEntry: "/host/main.js",
    spawn: () => host,
  });
  const events: HostEvent[] = [];
  client.onEvent((event) => events.push(event));

  client.send({ protocol: 1, type: "prompt", requestId: "prompt-1", text: "只执行一次" });
  host.writeStdout("not-json\n");
  await waitFor(() => events.some((event) => event.type === "diagnostic"));
  host.exit(1);
  await waitFor(() => events.filter((event) => event.type === "diagnostic").length >= 2);

  client.send({ protocol: 1, type: "prompt", requestId: "prompt-2", text: "不能重放" });
  assert.deepEqual(
    host.stdin.frames().filter((frame): frame is Extract<FrontendCommand, { type: "prompt" }> => frame.type === "prompt"),
    [{ protocol: 1, type: "prompt", requestId: "prompt-1", text: "只执行一次" }],
  );
  await client.shutdown();
});

class FakeHostProcess implements SakuraRuntimeHostProcess {
  readonly stdin = new FakeInput();
  readonly #stdout = new ControlledReadableStream();
  readonly #stderr = new ControlledReadableStream();
  readonly stdout = this.#stdout.stream;
  readonly stderr = this.#stderr.stream;
  readonly #exited = Promise.withResolvers<number>();
  readonly exited = this.#exited.promise;
  exitCode: number | null = null;
  killCalls = 0;

  kill(): void {
    this.killCalls += 1;
  }

  writeStdout(value: string): void {
    this.#stdout.write(value);
  }

  exit(code: number): void {
    this.exitCode = code;
    this.#stdout.close();
    this.#stderr.close();
    this.#exited.resolve(code);
  }
}

class FakeInput {
  readonly #writes: string[] = [];
  endCalls = 0;

  write(value: string): number {
    this.#writes.push(value);
    return value.length;
  }

  end(): number {
    this.endCalls += 1;
    return 0;
  }

  frames(): FrontendCommand[] {
    return this.#writes.map((value) => JSON.parse(value) as FrontendCommand);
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

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.fail("Timed out waiting for expected client event");
}
