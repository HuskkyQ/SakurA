import { execFile as execFileCallback } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { sanitizeText } from "../sakura/workflow/state/index.js";

const execFile = promisify(execFileCallback);
const SAKURA_PACKAGE_NAME = "@huskky/sakurai";

export const SAKURA_PI_PACKAGES = [
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-tui",
] as const;

export interface PiUpdateIo {
  stdout: { write(chunk: string): void };
  stderr: { write(chunk: string): void };
}

export interface PiUpdateCommandResult {
  stdout: string;
  stderr: string;
}

export type PiUpdateCommandRunner = (
  command: string,
  args: readonly string[],
  cwd: string,
) => Promise<PiUpdateCommandResult>;

export interface UpdateSakuraPiPackagesOptions {
  packageRoot?: string;
  runCommand?: PiUpdateCommandRunner;
}

export type EnsureSakuraPiPackagesOptions = UpdateSakuraPiPackagesOptions;

/**
 * Check the Sakura source tree for newer Pi packages and run the existing
 * update-and-verify flow only when an update is available. Published npm
 * installations do not have a lockfile to update, so they are left alone.
 */
export async function ensureSakuraPiPackages(
  io: PiUpdateIo,
  options: EnsureSakuraPiPackagesOptions = {},
): Promise<number> {
  const packageRoot = options.packageRoot === undefined
    ? await resolveSakuraPackageRoot(process.cwd()) ?? await resolveSakuraPackageRoot()
    : await validateSakuraPackageRoot(options.packageRoot);
  if (packageRoot === undefined) return 0;

  const runCommand = options.runCommand ?? runPnpmCommand;
  const checkArgs = ["outdated", "--json", "--reporter=append-only", ...SAKURA_PI_PACKAGES] as const;
  io.stdout.write("正在检查 Sakura 使用的 Pi 依赖版本。\n");
  let checkOutput: PiUpdateCommandResult;
  try {
    checkOutput = await runCommand("pnpm", checkArgs, packageRoot);
  } catch (error: unknown) {
    const failure = commandFailureOutput(error);
    if (parseOutdatedPackages(failure.stdout).length === 0) {
      writeCommandOutput(io, failure);
      io.stderr.write("Pi 版本检查失败，继续使用当前版本。\n");
      return 0;
    }
    checkOutput = failure;
  }

  const outdated = parseOutdatedPackages(checkOutput.stdout);
  if (outdated.length === 0) return 0;

  io.stdout.write(`发现 Pi 依赖更新：${outdated.map(formatOutdatedPackage).join("、")}。正在自动更新。\n`);
  return updateSakuraPiPackages(io, { packageRoot, runCommand });
}

export async function updateSakuraPiPackages(
  io: PiUpdateIo,
  options: UpdateSakuraPiPackagesOptions = {},
): Promise<number> {
  const packageRoot = options.packageRoot === undefined
    ? await resolveSakuraPackageRoot(process.cwd()) ?? await resolveSakuraPackageRoot()
    : await validateSakuraPackageRoot(options.packageRoot);
  if (packageRoot === undefined) {
    io.stderr.write("无法更新 Pi 包：当前 Sakura 安装不是带 pnpm-lock.yaml 的源码工作副本，请使用源码工作副本执行 updatepi。\n");
    return 1;
  }

  const runCommand = options.runCommand ?? runPnpmCommand;
  io.stdout.write("正在将 Sakura 使用的 Pi 包更新到最新稳定版本。\n");
  const steps: Array<{ label: string; args: string[] }> = [
    {
      label: "更新 Pi 依赖",
      args: ["update", "--latest", "--reporter=append-only", ...SAKURA_PI_PACKAGES],
    },
    { label: "运行类型检查", args: ["check"] },
    { label: "运行构建", args: ["build"] },
    { label: "运行完整测试", args: ["test"] },
  ];

  for (const step of steps) {
    io.stdout.write(`\n${step.label}: pnpm ${step.args.join(" ")}\n`);
    try {
      const result = await runCommand("pnpm", step.args, packageRoot);
      writeCommandOutput(io, result);
    } catch (error: unknown) {
      writeCommandOutput(io, commandFailureOutput(error));
      io.stderr.write(`${step.label}失败，已停止后续操作。\n`);
      return 1;
    }
  }

  io.stdout.write("\nPi 包更新和验证完成。\n");
  return 0;
}

export async function resolveSakuraPackageRoot(
  startDirectory = dirname(fileURLToPath(import.meta.url)),
): Promise<string | undefined> {
  let current = resolve(startDirectory);
  while (true) {
    const candidate = await validateSakuraPackageRoot(current);
    if (candidate !== undefined) return candidate;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

async function validateSakuraPackageRoot(directory: string): Promise<string | undefined> {
  const packageRoot = resolve(directory);
  try {
    const packageJson = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as { name?: unknown };
    const lockInfo = await stat(join(packageRoot, "pnpm-lock.yaml"));
    if (packageJson.name !== SAKURA_PACKAGE_NAME || !lockInfo.isFile()) return undefined;
    return packageRoot;
  } catch {
    return undefined;
  }
}

async function runPnpmCommand(
  _command: string,
  args: readonly string[],
  cwd: string,
): Promise<PiUpdateCommandResult> {
  const executable = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  const result = await execFile(executable, [...args], { cwd, maxBuffer: 20_000_000 });
  return {
    stdout: typeof result.stdout === "string" ? result.stdout : String(result.stdout ?? ""),
    stderr: typeof result.stderr === "string" ? result.stderr : String(result.stderr ?? ""),
  };
}

function writeCommandOutput(io: PiUpdateIo, output: PiUpdateCommandResult): void {
  if (output.stdout.length > 0) io.stdout.write(sanitizeText(output.stdout));
  if (output.stderr.length > 0) io.stderr.write(sanitizeText(output.stderr));
}

function commandFailureOutput(error: unknown): PiUpdateCommandResult {
  if (typeof error !== "object" || error === null) {
    return { stdout: "", stderr: sanitizeText(String(error)) };
  }
  const candidate = error as { stdout?: unknown; stderr?: unknown; message?: unknown };
  return {
    stdout: typeof candidate.stdout === "string" ? candidate.stdout : "",
    stderr: typeof candidate.stderr === "string"
      ? candidate.stderr
      : typeof candidate.message === "string" ? candidate.message : String(error),
  };
}

interface OutdatedPackageInfo {
  name: string;
  current: string;
  latest: string;
}

function parseOutdatedPackages(output: string): OutdatedPackageInfo[] {
  const json = parseJsonObject(output);
  if (json === undefined) return [];
  const outdated: OutdatedPackageInfo[] = [];
  for (const packageName of SAKURA_PI_PACKAGES) {
    const info = json[packageName];
    if (!isRecord(info)) continue;
    if (typeof info.current !== "string" || typeof info.latest !== "string" || info.current === info.latest) continue;
    outdated.push({ name: packageName, current: info.current, latest: info.latest });
  }
  return outdated;
}

function formatOutdatedPackage(info: OutdatedPackageInfo): string {
  return `${info.name} ${info.current} → ${info.latest}`;
}

function parseJsonObject(value: string): Record<string, unknown> | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  for (const candidate of [trimmed, trimmed.slice(trimmed.indexOf("{"), trimmed.lastIndexOf("}") + 1)]) {
    if (!candidate.startsWith("{") || !candidate.endsWith("}")) continue;
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isRecord(parsed)) return parsed;
    } catch {
      // pnpm may prefix the JSON with a warning; keep looking for a clean object.
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
