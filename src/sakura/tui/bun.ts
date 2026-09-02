import { execFile as executeFile, spawn as spawnProcess } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

export const SUPPORTED_BUN_RANGE = ">=1.3.14 <2";

export interface SakuraTuiChild {
  once(event: "error", listener: (error: Error) => void): this;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

type SakuraTuiSpawn = (
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    shell: false;
    stdio: "inherit";
  },
) => SakuraTuiChild;

export interface SakuraTuiBunOptions {
  executable?: string;
  platform?: NodeJS.Platform;
  getVersion?: (executable: string) => Promise<string>;
}

export interface SakuraOpenTuiLaunchOptions extends SakuraTuiBunOptions {
  nodePath?: string;
  frontendEntry?: string;
  agentDir?: string;
  env?: NodeJS.ProcessEnv;
  spawn?: SakuraTuiSpawn;
}

const DEFAULT_BUN_EXECUTABLE = "bun";
const getVersion = promisify(executeFile);

export function isSupportedBunVersion(value: string): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/u.exec(value.trim());
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major === 1 && (minor! > 3 || (minor === 3 && patch! >= 14));
}

export async function ensureSupportedBun(options: SakuraTuiBunOptions = {}): Promise<string> {
  if ((options.platform ?? process.platform) === "win32") {
    throw new Error("Sakura TUI 目前仅支持 macOS 和 Linux；请运行 sakura --tui pi 使用 Pi TUI。");
  }

  const executable = options.executable ?? DEFAULT_BUN_EXECUTABLE;
  let version: string;
  try {
    version = await (options.getVersion ?? readBunVersion)(executable);
  } catch {
    throw new Error(`Sakura TUI 需要 Bun ${SUPPORTED_BUN_RANGE}；请安装或升级 Bun，或运行 sakura --tui pi 使用 Pi TUI。`);
  }

  if (!isSupportedBunVersion(version)) {
    throw new Error(`Sakura TUI 需要 Bun ${SUPPORTED_BUN_RANGE}；当前版本为 ${version.trim() || "未知"}。请升级 Bun，或运行 sakura --tui pi 使用 Pi TUI。`);
  }
  return executable;
}

export async function launchSakuraOpenTui(
  args: string[],
  options: SakuraOpenTuiLaunchOptions = {},
): Promise<number> {
  const bunPath = await ensureSupportedBun(options);
  const frontendEntry = options.frontendEntry ?? fileURLToPath(new URL("./opentui/main.js", import.meta.url));
  const spawn = options.spawn ?? defaultSpawn;
  const child = spawn(bunPath, [frontendEntry, ...args], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      ...options.env,
      ...(options.agentDir === undefined ? {} : { PI_CODING_AGENT_DIR: options.agentDir }),
      SAKURA_NODE_EXECUTABLE: options.nodePath ?? process.execPath,
    },
    shell: false,
    stdio: "inherit",
  });
  return waitForExit(child);
}

async function readBunVersion(executable: string): Promise<string> {
  const result = await getVersion(executable, ["--version"], { encoding: "utf8" });
  return String(result.stdout);
}

function defaultSpawn(
  command: string,
  args: string[],
  options: Parameters<SakuraTuiSpawn>[2],
): SakuraTuiChild {
  return spawnProcess(command, args, options);
}

function waitForExit(child: SakuraTuiChild): Promise<number> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
  });
}
