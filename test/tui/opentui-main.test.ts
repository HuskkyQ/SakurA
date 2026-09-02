import assert from "node:assert/strict";
import test from "node:test";

import type { FrontendCommand, HostEvent } from "../../src/sakura/tui/protocol/schema.js";
import {
  formatSakuraResumeHint,
  installSakuraSignalHandlers,
  runOpenTuiWithRuntime,
  type SakuraOpenTuiAppPort,
  type SakuraOpenTuiClientPort,
  type SakuraOpenTuiRendererPort,
  type SakuraSignalProcess,
} from "../../src/sakura/tui/opentui/main.js";

test("shuts down the Host and destroys the renderer when the UI exits", async () => {
  const renderer = new FakeRenderer();
  const client = new FakeClient();
  const app = new FakeApp();

  const exitCode = await runOpenTuiWithRuntime({
    createRenderer: async () => renderer,
    createClient: async () => client,
    createApp: () => app,
  });

  assert.equal(exitCode, 0);
  assert.equal(client.shutdownCalls, 1);
  assert.equal(app.disposeCalls, 1);
  assert.equal(renderer.destroyCalls, 1);
});

test("requests frontend exit when the Node Host exits", async () => {
  const renderer = new FakeRenderer();
  const client = new FakeClient();
  const app = new FakeApp({ waitForExit: "manual" });
  const running = runOpenTuiWithRuntime({
    createRenderer: async () => renderer,
    createClient: async () => client,
    createApp: () => app,
  });

  client.exit(1);
  const exitCode = await running;

  assert.equal(app.requestExitCalls, 1);
  assert.equal(client.shutdownCalls, 1);
  assert.equal(renderer.destroyCalls, 1);
  assert.equal(exitCode, 1);
});

test("handles SIGTERM and SIGHUP without leaving process listeners behind", () => {
  const app = new FakeApp({ waitForExit: "manual" });
  const signals = new FakeSignalProcess();
  const remove = installSakuraSignalHandlers(app, signals);

  signals.emit("SIGTERM");
  signals.emit("SIGHUP");
  assert.equal(app.requestExitCalls, 2);

  remove();
  assert.equal(signals.listenerCount, 0);
});

test("cleans up the Host and renderer when the frontend throws", async () => {
  const renderer = new FakeRenderer();
  const client = new FakeClient();
  const app = new FakeApp({ waitForExit: "error" });

  await assert.rejects(
    runOpenTuiWithRuntime({
      createRenderer: async () => renderer,
      createClient: async () => client,
      createApp: () => app,
    }),
    /frontend failed/u,
  );

  assert.equal(client.shutdownCalls, 1);
  assert.equal(app.disposeCalls, 1);
  assert.equal(renderer.destroyCalls, 1);
});

test("formats a Sakura-only recovery hint without local session paths", () => {
  assert.equal(
    formatSakuraResumeHint("019fe236-f3ad-76e7-9f73-3fba41c3ee53"),
    "To resume this session: sakura --session 019fe236-f3ad-76e7-9f73-3fba41c3ee53\n",
  );
  assert.equal(formatSakuraResumeHint("/private/session"), undefined);
});

class FakeRenderer implements SakuraOpenTuiRendererPort {
  destroyCalls = 0;

  destroy(): void {
    this.destroyCalls += 1;
  }
}

class FakeClient implements SakuraOpenTuiClientPort {
  shutdownCalls = 0;
  readonly #listeners = new Set<(event: HostEvent) => void>();
  readonly #exitListeners = new Set<(exitCode: number) => void>();
  #exitCode: number | undefined;

  send(_command: FrontendCommand): void {}

  onEvent(listener: (event: HostEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  onExit(listener: (exitCode: number) => void): () => void {
    if (this.#exitCode !== undefined) {
      listener(this.#exitCode);
      return () => undefined;
    }
    this.#exitListeners.add(listener);
    return () => this.#exitListeners.delete(listener);
  }

  async shutdown(): Promise<void> {
    this.shutdownCalls += 1;
  }

  exit(exitCode: number): void {
    this.#exitCode = exitCode;
    for (const listener of this.#exitListeners) listener(exitCode);
  }
}

class FakeApp implements SakuraOpenTuiAppPort {
  disposeCalls = 0;
  requestExitCalls = 0;
  readonly #exit = deferred<void>();

  constructor(options: { waitForExit?: "manual" | "error" } = {}) {
    if (options.waitForExit === "error") this.#exit.reject(new Error("frontend failed"));
    else if (options.waitForExit !== "manual") this.#exit.resolve();
  }

  requestExit(): void {
    this.requestExitCalls += 1;
    this.#exit.resolve();
  }

  waitForExit(): Promise<void> {
    return this.#exit.promise;
  }

  dispose(): void {
    this.disposeCalls += 1;
  }
}

class FakeSignalProcess implements SakuraSignalProcess {
  readonly #listeners = new Map<NodeJS.Signals, () => void>();

  get listenerCount(): number {
    return this.#listeners.size;
  }

  once(signal: NodeJS.Signals, listener: () => void): void {
    this.#listeners.set(signal, listener);
  }

  off(signal: NodeJS.Signals, listener: () => void): void {
    if (this.#listeners.get(signal) === listener) this.#listeners.delete(signal);
  }

  emit(signal: NodeJS.Signals): void {
    this.#listeners.get(signal)?.();
  }
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void; reject(error: Error): void } {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}
