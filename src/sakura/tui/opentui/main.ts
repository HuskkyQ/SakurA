import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createCliRenderer, type CliRenderer } from "@opentui/core";

import {
  createSakuraTuiApp,
  type SakuraRuntimeClientPort,
  type SakuraTuiApp,
} from "./app.js";
import { SakuraRuntimeClient } from "./client.js";

export interface SakuraOpenTuiRendererPort {
  destroy(): void;
}

export interface SakuraOpenTuiAppPort {
  dispose(): void;
  requestExit(): void;
  waitForExit(): Promise<void>;
}

export interface SakuraOpenTuiClientPort extends SakuraRuntimeClientPort {
  onExit(listener: (exitCode: number) => void): () => void;
  shutdown(): Promise<void>;
}

export interface SakuraSignalProcess {
  once(signal: NodeJS.Signals, listener: () => void): void;
  off(signal: NodeJS.Signals, listener: () => void): void;
}

export interface RunOpenTuiRuntimeOptions {
  createRenderer(): Promise<SakuraOpenTuiRendererPort>;
  createClient(): Promise<SakuraOpenTuiClientPort>;
  createApp(options: { renderer: SakuraOpenTuiRendererPort; client: SakuraRuntimeClientPort }): SakuraOpenTuiAppPort;
  onAppCreated?(app: SakuraOpenTuiAppPort): () => void;
  onRuntimeReady?(sessionId: string): void;
}

export async function runOpenTuiWithRuntime(options: RunOpenTuiRuntimeOptions): Promise<number> {
  let renderer: SakuraOpenTuiRendererPort | undefined;
  let client: SakuraOpenTuiClientPort | undefined;
  let app: SakuraOpenTuiAppPort | undefined;
  let removeSignals: (() => void) | undefined;
  let unsubscribeHostExit: (() => void) | undefined;
  let unsubscribeRuntimeReady: (() => void) | undefined;
  let hostExitCode: number | undefined;

  try {
    renderer = await options.createRenderer();
    client = await options.createClient();
    unsubscribeRuntimeReady = options.onRuntimeReady === undefined
      ? undefined
      : client.onEvent((event) => {
        if (event.type === "runtime_ready") options.onRuntimeReady?.(event.session.id);
      });
    app = options.createApp({ renderer, client });
    unsubscribeHostExit = client.onExit((exitCode) => {
      hostExitCode = exitCode;
      app?.requestExit();
    });
    removeSignals = options.onAppCreated?.(app);
    await app.waitForExit();
    return hostExitCode !== undefined && hostExitCode !== 0 ? hostExitCode : 0;
  } finally {
    removeSignals?.();
    unsubscribeHostExit?.();
    unsubscribeRuntimeReady?.();
    app?.dispose();
    await client?.shutdown();
    renderer?.destroy();
  }
}

export async function runOpenTui(args = Bun.argv.slice(2)): Promise<number> {
  const nodePath = process.env.SAKURA_NODE_EXECUTABLE;
  if (!nodePath) throw new Error("Sakura TUI 缺少 Node Runtime Host 配置。");

  let sessionId: string | undefined;
  const exitCode = await runOpenTuiWithRuntime({
    createRenderer: async () => createCliRenderer({
      exitOnCtrlC: false,
      screenMode: "alternate-screen",
    }),
    createClient: () => SakuraRuntimeClient.spawn({
      nodePath,
      hostEntry: fileURLToPath(new URL("../../../pi/tui-host.js", import.meta.url)),
      args,
    }),
    createApp: ({ renderer, client }) => createSakuraTuiApp({
      renderer: renderer as CliRenderer,
      client,
      uiVersion: "0.1.0",
    }) as SakuraTuiApp,
    onAppCreated: installSakuraSignalHandlers,
    onRuntimeReady: (id) => { sessionId = id; },
  });
  const hint = sessionId === undefined ? undefined : formatSakuraResumeHint(sessionId);
  if (hint !== undefined) process.stdout.write(hint);
  return exitCode;
}

export function formatSakuraResumeHint(sessionId: string): string | undefined {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/u.test(sessionId)) return undefined;
  return `To resume this session: sakura --session ${sessionId}\n`;
}

export async function main(): Promise<number> {
  try {
    return await runOpenTui();
  } catch {
    process.stderr.write("Sakura TUI 启动失败。请运行 sakura --tui pi 恢复。\n");
    return 1;
  }
}

export function installSakuraSignalHandlers(
  app: SakuraOpenTuiAppPort,
  signalProcess: SakuraSignalProcess = process,
): () => void {
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  const handler = () => app.requestExit();
  for (const signal of signals) signalProcess.once(signal, handler);
  return () => {
    for (const signal of signals) signalProcess.off(signal, handler);
  };
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && fileURLToPath(import.meta.url) === resolve(entry);
}

if (isMainModule()) {
  void main().then((exitCode) => {
    process.exitCode = exitCode;
  });
}
