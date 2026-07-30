import { lstat, readdir } from "node:fs/promises";
import { basename, relative, resolve } from "node:path";

const ignoredDirectories = new Set([
  ".git",
  ".next",
  ".turbo",
  ".venv",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "target",
]);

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
}

export interface ProjectScanOptions {
  maxDepth?: number;
  maxEntries?: number;
}

export async function scanProject(workspace: string, options: ProjectScanOptions = {}): Promise<ProjectScan> {
  const resolvedWorkspace = resolve(workspace);
  const maxDepth = options.maxDepth ?? 4;
  const maxEntries = options.maxEntries ?? 400;
  const lines = [`${basename(resolvedWorkspace)}/`];
  const manifests: string[] = [];
  let entryCount = 0;
  let truncated = false;

  const visit = async (directory: string, depth: number, prefix: string): Promise<void> => {
    if (depth >= maxDepth) return;

    const entries = (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => !ignoredDirectories.has(entry.name))
      .sort((left, right) => left.name.localeCompare(right.name));

    for (let index = 0; index < entries.length; index += 1) {
      if (entryCount >= maxEntries) {
        truncated = true;
        lines.push(`${prefix}… # 已达到 ${maxEntries} 项限制`);
        return;
      }

      const entry = entries[index]!;
      const entryPath = resolve(directory, entry.name);
      const entryStat = await lstat(entryPath);
      const isDirectory = entryStat.isDirectory();
      const relativePath = relative(resolvedWorkspace, entryPath);
      const connector = index === entries.length - 1 ? "└── " : "├── ";
      const annotation = annotations[entry.name];
      lines.push(`${prefix}${connector}${entry.name}${isDirectory ? "/" : ""}${annotation ? ` # ${annotation}` : ""}`);
      entryCount += 1;

      if (!isDirectory && manifestNames.has(entry.name)) manifests.push(relativePath);
      if (entryCount >= maxEntries) {
        truncated = true;
        lines.push(`${prefix}… # 已达到 ${maxEntries} 项限制`);
        return;
      }
      if (isDirectory && depth < maxDepth) {
        await visit(entryPath, depth + 1, `${prefix}${index === entries.length - 1 ? "    " : "│   "}`);
        if (truncated) return;
      }
    }
  };

  await visit(resolvedWorkspace, 0, "");
  return {
    workspace: resolvedWorkspace,
    tree: lines.join("\n"),
    manifests: manifests.sort((left, right) => left.localeCompare(right)),
    entryCount,
    truncated,
  };
}
