import { lstat, opendir, realpath } from "node:fs/promises";
import type { Dirent, Stats } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

const ignoredNames = new Set([".git", ".next", ".turbo", ".venv", "build", "coverage", "dist", "node_modules", "target"]);
const annotations: Record<string, string> = {
  "AGENTS.md": "Agent 项目规则",
  "README.md": "项目说明",
  "package.json": "Node 包配置",
  "pyproject.toml": "Python 项目配置",
  "Cargo.toml": "Rust 项目配置",
  "go.mod": "Go 模块配置",
};
const manifestNames = new Set(["package.json", "pyproject.toml", "Cargo.toml", "go.mod"]);

export interface ProjectScan {
  workspace: string;
  tree: string;
  manifests: string[];
  entryCount: number;
  truncated: boolean;
  warnings: string[];
  incomplete: boolean;
  rawTruncated: boolean;
}

export interface ProjectScanOptions {
  maxDepth?: number;
  maxEntries?: number;
  signal?: AbortSignal;
}

export async function scanProject(workspace: string, options: ProjectScanOptions = {}): Promise<ProjectScan> {
  const maxDepth = validateLimit(options.maxDepth, 4, "maxDepth");
  const maxEntries = validateLimit(options.maxEntries, 400, "maxEntries");
  throwIfAborted(options.signal);
  const workspacePath = await realpath(resolve(workspace));
  const lines = [`${escapeMetadata(basename(workspacePath))}/`];
  const manifests: string[] = [];
  const warnings = new Set<string>();
  let entryCount = 0;
  let truncated = false;
  let incomplete = false;
  let rawTruncated = false;

  const warn = (message: string) => {
    warnings.add(message);
    incomplete = true;
  };

  const visit = async (directory: string, depth: number, prefix: string, isRoot = false): Promise<void> => {
    if (depth >= maxDepth) return;

    let loaded: { entries: Dirent[]; capped: boolean };
    try {
      loaded = await readEntries(directory, maxEntries - entryCount, options.signal);
    } catch (error) {
      if (!isRoot && isRecoverable(error)) {
        warn(warningFor(error));
        return;
      }
      throw error;
    }

    const entries: Array<{ name: string; path: string; stat: Stats }> = [];
    for (const entry of loaded.entries) {
      throwIfAborted(options.signal);
      if (ignoredNames.has(entry.name)) continue;
      const entryPath = join(directory, entry.name);
      let entryStat: Stats;
      try {
        entryStat = await lstat(entryPath);
      } catch (error) {
        if (isRecoverable(error)) {
          warn(warningFor(error));
          continue;
        }
        throw error;
      }
      if (entryStat.isFile() || entryStat.isDirectory()) {
        entries.push({ name: entry.name, path: entryPath, stat: entryStat });
      }
    }

    for (let index = 0; index < entries.length; index += 1) {
      throwIfAborted(options.signal);
      if (entryCount >= maxEntries) {
        truncated = true;
        lines.push(`${prefix}… # 已达到 ${maxEntries} 项限制`);
        return;
      }

      const entry = entries[index]!;
      const isDirectory = entry.stat.isDirectory();
      const connector = index === entries.length - 1 ? "└── " : "├── ";
      const annotation = !isDirectory ? annotations[entry.name] : undefined;
      lines.push(`${prefix}${connector}${escapeMetadata(entry.name)}${isDirectory ? "/" : ""}${annotation ? ` # ${annotation}` : ""}`);
      entryCount += 1;

      if (!isDirectory && manifestNames.has(entry.name)) {
        manifests.push(toPortableRelative(workspacePath, entry.path));
      }
      if (!isDirectory) continue;

      let childWorkspacePath: string;
      try {
        childWorkspacePath = await realpath(entry.path);
      } catch (error) {
        if (isRecoverable(error)) {
          warn(warningFor(error));
          continue;
        }
        throw error;
      }
      if (!isWithinWorkspace(workspacePath, childWorkspacePath)) {
        warn("Skipped a directory outside the workspace.");
        continue;
      }
      await visit(childWorkspacePath, depth + 1, `${prefix}${index === entries.length - 1 ? "    " : "│   "}`);
      if (truncated) return;
    }

    if (loaded.capped && !truncated) {
      rawTruncated = true;
      warn("Directory enumeration reached its safe bound.");
    }
  };

  await visit(workspacePath, 0, "", true);
  return {
    workspace: workspacePath,
    tree: lines.join("\n"),
    manifests: manifests.sort(compareCodePoints),
    entryCount,
    truncated,
    warnings: [...warnings].sort(compareCodePoints),
    incomplete,
    rawTruncated,
  };
}

async function readEntries(directory: string, remainingEntries: number, signal: AbortSignal | undefined) {
  const handle = await opendir(directory);
  const entries = [];
  const rawBudget = Math.max(remainingEntries + 1, 1);
  try {
    while (entries.length < rawBudget) {
      throwIfAborted(signal);
      const entry = await handle.read();
      if (entry === null) break;
      entries.push(entry);
    }
    if (entries.length === rawBudget) {
      throwIfAborted(signal);
      const sentinel = await handle.read();
      return {
        entries: entries.sort((left, right) => compareCodePoints(left.name, right.name)),
        capped: sentinel !== null,
      };
    }
  } finally {
    await handle.close();
  }
  return { entries: entries.sort((left, right) => compareCodePoints(left.name, right.name)), capped: false };
}

function validateLimit(value: number | undefined, fallback: number, name: string): number {
  const limit = value ?? fallback;
  if (!Number.isFinite(limit) || !Number.isInteger(limit) || limit < 0) {
    throw new RangeError(`${name} must be a finite non-negative integer.`);
  }
  return limit;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const error = new Error("Project scan aborted.");
  error.name = "AbortError";
  throw error;
}

function isRecoverable(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null
    && "code" in error
    && (["ENOENT", "EACCES", "EPERM"] as const).includes((error as NodeJS.ErrnoException).code as "ENOENT" | "EACCES" | "EPERM");
}

function warningFor(error: NodeJS.ErrnoException): string {
  return error.code === "EACCES" || error.code === "EPERM"
    ? "Skipped an inaccessible entry."
    : "Skipped an unavailable entry.";
}

export function isWithinWorkspace(root: string, candidate: string): boolean {
  const pathFromRoot = relative(root, candidate);
  return pathFromRoot === "" || (!isAbsolute(pathFromRoot) && pathFromRoot !== ".." && !pathFromRoot.startsWith(`..${sep}`));
}

function toPortableRelative(root: string, entry: string): string {
  return relative(root, entry).split(sep).join("/");
}

function compareCodePoints(left: string, right: string): number {
  const leftPoints = [...left];
  const rightPoints = [...right];
  for (let index = 0; index < Math.min(leftPoints.length, rightPoints.length); index += 1) {
    const difference = leftPoints[index]!.codePointAt(0)! - rightPoints[index]!.codePointAt(0)!;
    if (difference !== 0) return difference;
  }
  return leftPoints.length - rightPoints.length;
}

function escapeMetadata(value: string): string {
  return value.replace(/\\|\r|\n|[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g, (character) => {
    if (character === "\\") return "\\\\";
    if (character === "\r") return "\\r";
    if (character === "\n") return "\\n";
    return `\\u${character.codePointAt(0)!.toString(16).padStart(4, "0")}`;
  });
}
