import { encodeFrame, JsonlDecoder } from "../protocol/jsonl.js";
import {
  isHostEvent,
  type FrontendCommand,
  type HostEvent,
} from "../protocol/schema.js";
import type { SakuraRuntimeClientPort } from "./app.js";

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;

export interface SakuraRuntimeHostInput {
  write(value: string): number | Promise<number>;
  end(error?: Error): number | Promise<number>;
}

export interface SakuraRuntimeHostProcess {
  readonly stdin: SakuraRuntimeHostInput;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  readonly exitCode: number | null;
  kill(signal?: NodeJS.Signals | number): void;
}

export interface SakuraRuntimeHostSpawnOptions {
  stdin: "pipe";
  stdout: "pipe";
  stderr: "pipe";
  env: NodeJS.ProcessEnv;
}

export type SakuraRuntimeHostSpawner = (
  command: string[],
  options: SakuraRuntimeHostSpawnOptions,
) => SakuraRuntimeHostProcess;

export interface SakuraRuntimeClientOptions {
  nodePath: string;
  hostEntry: string;
  args?: string[];
  spawn?: SakuraRuntimeHostSpawner;
  wait?: (milliseconds: number) => Promise<void>;
  shutdownTimeoutMs?: number;
}

export class SakuraRuntimeClient implements SakuraRuntimeClientPort {
  readonly #listeners = new Set<(event: HostEvent) => void>();
  readonly #exitListeners = new Set<(exitCode: number) => void>();
  readonly #decoder = new JsonlDecoder();
  readonly #wait: (milliseconds: number) => Promise<void>;
  readonly #shutdownTimeoutMs: number;
  #inputEnded = false;
  #hostExited = false;
  #exitCode: number | undefined;
  #shutdownPromise: Promise<void> | undefined;
  #shutdownRequestId: string | undefined;
  #resolveShutdownComplete: (() => void) | undefined;

  private constructor(
    private readonly host: SakuraRuntimeHostProcess,
    options: SakuraRuntimeClientOptions,
  ) {
    this.#wait = options.wait ?? ((milliseconds) => Bun.sleep(milliseconds));
    this.#shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    void this.consumeHostOutput();
    void this.consumeHostDiagnostics();
    void this.watchHostExit();
  }

  static async spawn(options: SakuraRuntimeClientOptions): Promise<SakuraRuntimeClient> {
    const spawn = options.spawn ?? spawnNodeHost;
    const host = spawn([options.nodePath, options.hostEntry, ...(options.args ?? [])], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: process.env,
    });
    return new SakuraRuntimeClient(host, options);
  }

  send(command: FrontendCommand): void {
    if (this.#inputEnded) return;
    try {
      const pending = this.host.stdin.write(encodeFrame(command));
      void Promise.resolve(pending).catch(() => this.diagnostic("无法向 Sakura Runtime Host 发送命令。"));
    } catch {
      this.diagnostic("无法向 Sakura Runtime Host 发送命令。");
    }
  }

  onEvent(listener: (event: HostEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  onExit(listener: (exitCode: number) => void): () => void {
    const knownExitCode = this.#exitCode ?? (this.host.exitCode === null ? undefined : this.host.exitCode);
    if (knownExitCode !== undefined) {
      listener(knownExitCode);
      return () => undefined;
    }
    this.#exitListeners.add(listener);
    return () => this.#exitListeners.delete(listener);
  }

  shutdown(): Promise<void> {
    if (this.#shutdownPromise) return this.#shutdownPromise;
    this.#shutdownPromise = this.shutdownHost();
    return this.#shutdownPromise;
  }

  private async shutdownHost(): Promise<void> {
    if (this.#hostExited || this.host.exitCode !== null) {
      await this.endInput();
      return;
    }

    const requestId = "frontend-shutdown-1";
    this.#shutdownRequestId = requestId;
    const shutdownComplete = new Promise<void>((resolve) => { this.#resolveShutdownComplete = resolve; });
    this.send({ protocol: 1, type: "shutdown", requestId });
    const outcome = await Promise.race([
      shutdownComplete.then(() => "complete" as const),
      this.host.exited.then(() => "exited" as const),
      this.#wait(this.#shutdownTimeoutMs).then(() => "timeout" as const),
    ]);

    await this.endInput();
    if (outcome === "timeout" && this.host.exitCode === null) {
      this.host.kill("SIGTERM");
      await this.host.exited;
      return;
    }

    if (outcome === "complete" && this.host.exitCode === null) {
      const exitOutcome = await Promise.race([
        this.host.exited.then(() => "exited" as const),
        this.#wait(this.#shutdownTimeoutMs).then(() => "timeout" as const),
      ]);
      if (exitOutcome === "timeout" && this.host.exitCode === null) {
        this.host.kill("SIGTERM");
        await this.host.exited;
      }
    }
  }

  private async consumeHostOutput(): Promise<void> {
    await this.consumeText(this.host.stdout, (text) => {
      try {
        for (const message of this.#decoder.push(text)) {
          if (!isHostEvent(message)) {
            this.diagnostic("Sakura Runtime Host 返回了方向错误的协议帧。");
            continue;
          }
          if (message.type === "shutdown_complete" && message.requestId === this.#shutdownRequestId) {
            this.#resolveShutdownComplete?.();
          }
          this.emit(message);
        }
      } catch {
        this.diagnostic("Sakura Runtime Host 返回了无效协议数据。");
      }
    }, "Sakura Runtime Host 输出流发生错误。");
  }

  private async consumeHostDiagnostics(): Promise<void> {
    await this.consumeText(this.host.stderr, () => {
      this.diagnostic("Sakura Runtime Host 输出了诊断信息。");
    }, "Sakura Runtime Host 诊断流发生错误。");
  }

  private async consumeText(
    stream: ReadableStream<Uint8Array>,
    handleText: (text: string) => void,
    errorMessage: string,
  ): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        handleText(decoder.decode(value, { stream: true }));
      }
      const remaining = decoder.decode();
      if (remaining) handleText(remaining);
    } catch {
      this.diagnostic(errorMessage);
    } finally {
      reader.releaseLock();
    }
  }

  private async watchHostExit(): Promise<void> {
    const exitCode = await this.host.exited;
    this.#hostExited = true;
    this.#exitCode = exitCode;
    if (this.#shutdownPromise === undefined) {
      this.#inputEnded = true;
      this.diagnostic("Sakura Runtime Host 已退出。");
    }
    for (const listener of this.#exitListeners) listener(exitCode);
  }

  private async endInput(): Promise<void> {
    if (this.#inputEnded) return;
    this.#inputEnded = true;
    try {
      await this.host.stdin.end();
    } catch {
      this.diagnostic("无法关闭 Sakura Runtime Host 输入流。");
    }
  }

  private emit(event: HostEvent): void {
    for (const listener of this.#listeners) listener(event);
  }

  private diagnostic(message: string): void {
    this.emit({ protocol: 1, type: "diagnostic", level: "error", message });
  }
}

function spawnNodeHost(command: string[], options: SakuraRuntimeHostSpawnOptions): SakuraRuntimeHostProcess {
  return Bun.spawn(command, options);
}
