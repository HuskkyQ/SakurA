import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { getAgentDir, InteractiveMode } from "@earendil-works/pi-coding-agent";

import { initializeSakuraAgentDir, initializeSakuraSkills, resolveSakuraAgentDir } from "../sakura/runtime/config.js";
import { launchSakuraOpenTui } from "../sakura/tui/bun.js";
import { readSakuraFrontendPreference, type SakuraFrontend } from "../sakura/tui/preference.js";
import { ensureSakuraPiPackages, updateSakuraPiPackages } from "./pi-update.js";
import { createSakuraRuntime, createSakuraSessionManager, type SakuraSessionSelection } from "./runtime.js";
import { VERSION } from "../version.js";
import { TaskCoordinator } from "../sakura/workflow/coordinator.js";
import { sanitizeText } from "../sakura/workflow/state/index.js";

export interface CliIo {
  stdout: { write(chunk: string): void };
  stderr: { write(chunk: string): void };
}

export interface CliHooks {
  updatePi?: (io: CliIo) => Promise<number>;
  autoUpdatePi?: (io: CliIo) => Promise<number>;
}

const SILENT_PI_UPDATE_IO: CliIo = {
  stdout: { write: () => undefined },
  stderr: { write: () => undefined },
};

export interface SakuraCliSelection {
  frontend: SakuraFrontend | undefined;
  session: SakuraSessionSelection;
}

export interface SakuraFrontendDispatchOptions {
  selection: SakuraCliSelection;
  agentDir: string;
  sessionArgs: string[];
  readPreference(agentDir: string): Promise<SakuraFrontend>;
  launchPiTui(): Promise<number>;
  launchSakuraTui(args: string[]): Promise<number>;
}

export function parseSakuraCliArgs(args: string[]): SakuraCliSelection | undefined {
  let frontend: SakuraFrontend | undefined;
  let session: SakuraSessionSelection | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--tui" && frontend === undefined) {
      const value = args[index + 1];
      if (value !== "pi" && value !== "sakura") return undefined;
      frontend = value;
      index += 1;
      continue;
    }
    if (arg === "--continue" && session === undefined) {
      session = { mode: "continue" };
      continue;
    }
    if (arg === "--session" && session === undefined && isSessionId(args[index + 1])) {
      session = { mode: "session", id: args[index + 1]! };
      index += 1;
      continue;
    }
    return undefined;
  }

  return { frontend, session: session ?? { mode: "new" } };
}

export function parseSakuraSessionArgs(args: string[]): SakuraSessionSelection | undefined {
  return parseSakuraCliArgs(args)?.session;
}

export async function dispatchSakuraFrontend(options: SakuraFrontendDispatchOptions): Promise<number> {
  const frontend = options.selection.frontend ?? await options.readPreference(options.agentDir);
  return frontend === "pi"
    ? options.launchPiTui()
    : options.launchSakuraTui(options.sessionArgs);
}

export function rewriteSakuraResumeHint(value: string): string {
  return value.replace(
    /(To resume this session:(?:\u001B\[[0-9;]*m)*\s*)pi(?:\s+--session-dir\s+(?:"[^"\n]*"|'[^'\n]*'|\S+))?\s+--session(?=\s)/u,
    "$1sakura --session",
  );
}

export async function main(args: string[], io: CliIo = process, hooks: CliHooks = {}): Promise<number> {
  if (args.length === 1 && args[0] === "--version") {
    io.stdout.write(`${VERSION}\n`);
    return 0;
  }

  if (args.length === 1 && args[0] === "updatepi") {
    return hooks.updatePi === undefined ? updateSakuraPiPackages(io) : hooks.updatePi(io);
  }

  const selection = parseSakuraCliArgs(args);
  if (!selection) {
    io.stderr.write(`Unknown option: ${sanitizeText(args[0] ?? "")}\n`);
    return 2;
  }

  const piUpdateCode = await (hooks.autoUpdatePi ?? ensureSakuraPiPackages)(SILENT_PI_UPDATE_IO);
  if (piUpdateCode !== 0) {
    io.stderr.write("Sakura 启动时 Pi 依赖更新失败，已停止启动。\n");
    return piUpdateCode;
  }

  const workspace = await realpath(process.cwd());
  const coordinator = await TaskCoordinator.load(workspace);
  const piAgentDir = getAgentDir();
  const sakuraAgentDir = resolveSakuraAgentDir();
  await initializeSakuraAgentDir(sakuraAgentDir, piAgentDir);
  await initializeSakuraSkills(sakuraAgentDir, [
    join(piAgentDir, "skills"),
    join(homedir(), ".agents", "skills"),
  ]);

  return dispatchSakuraFrontend({
    selection,
    agentDir: sakuraAgentDir,
    sessionArgs: sessionArgsWithoutFrontend(args),
    readPreference: readSakuraFrontendPreference,
    launchSakuraTui: (sessionArgs) => launchSakuraOpenTui(sessionArgs, { agentDir: sakuraAgentDir }),
    launchPiTui: () => launchPiInteractiveMode(workspace, coordinator, sakuraAgentDir, selection.session),
  });
}

async function launchPiInteractiveMode(
  workspace: string,
  coordinator: TaskCoordinator,
  sakuraAgentDir: string,
  sessionSelection: SakuraSessionSelection,
): Promise<number> {
  // Pi's InteractiveMode still reads a few UI paths through getAgentDir().
  // Override that lookup only for this Sakura process, then restore the caller's
  // environment before returning or throwing.
  const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = sakuraAgentDir;
  let runtime: Awaited<ReturnType<typeof createSakuraRuntime>> | undefined;
  const restoreResumeHint = installSakuraResumeHintRewrite();
  try {
    const sessionManager = await createSakuraSessionManager(workspace, sakuraAgentDir, sessionSelection);
    runtime = await createSakuraRuntime(workspace, coordinator, sakuraAgentDir, sessionManager);
    const mode = new InteractiveMode(runtime, {
      migratedProviders: [],
      initialImages: [],
      initialMessages: [],
      ...(runtime.modelFallbackMessage ? { modelFallbackMessage: runtime.modelFallbackMessage } : {}),
    });
    suppressPiStartupUpdateChecks(mode);
    const previousSkipVersionCheck = process.env.PI_SKIP_VERSION_CHECK;
    process.env.PI_SKIP_VERSION_CHECK = "1";
    try {
      await mode.run();
    } finally {
      if (previousSkipVersionCheck === undefined) delete process.env.PI_SKIP_VERSION_CHECK;
      else process.env.PI_SKIP_VERSION_CHECK = previousSkipVersionCheck;
    }
    return 0;
  } catch (error) {
    if (runtime) await runtime.dispose();
    throw error;
  } finally {
    restoreResumeHint();
    if (previousPiAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
    }
  }
}

/** Keep Pi's own release/package notices out of Sakura's startup transcript. */
export function suppressPiStartupUpdateChecks(mode: InteractiveMode): void {
  const internalMode = mode as unknown as {
    checkForPackageUpdates: () => Promise<readonly string[]>;
  };
  internalMode.checkForPackageUpdates = async () => [];
}

function sessionArgsWithoutFrontend(args: string[]): string[] {
  const sessionArgs: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--tui") {
      index += 1;
      continue;
    }
    sessionArgs.push(args[index]!);
  }
  return sessionArgs;
}

function isSessionId(value: string | undefined): value is string {
  return value !== undefined
    && value.length > 0
    && value.length <= 200
    && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/u.test(value);
}

function installSakuraResumeHintRewrite(): () => void {
  const stdout = process.stdout;
  const originalWrite = stdout.write;
  const patchedWrite = ((...args: Parameters<typeof stdout.write>) => {
    const [chunk, ...rest] = args;
    if (typeof chunk !== "string") return Reflect.apply(originalWrite, stdout, args);
    const rewritten = rewriteSakuraResumeHint(chunk);
    return Reflect.apply(originalWrite, stdout, [rewritten, ...rest]);
  }) as typeof stdout.write;
  stdout.write = patchedWrite;
  return () => {
    if (stdout.write === patchedWrite) stdout.write = originalWrite;
  };
}
