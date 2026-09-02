import { lstat, readdir, readFile } from "node:fs/promises";
import { dirname, extname, relative, resolve, sep } from "node:path";

import * as ts from "typescript";

import type {
  ChangeImpactConfidence,
  ChangeImpactReport,
  ChangeImpactRisk,
  ChangeImpactStatus,
  DependencyEdge,
} from "../../workflow/types.js";

const SOURCE_EXTENSIONS = new Set([".cjs", ".cts", ".js", ".jsx", ".mjs", ".mts", ".ts", ".tsx"]);
const IGNORED_DIRECTORIES = new Set([".git", ".next", ".sakura", ".turbo", "build", "coverage", "dist", "node_modules", "out"]);
const GLOBAL_CHANGE_FILES = /^(?:\.env(?:\..*)?|Dockerfile|Makefile|package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lockb|tsconfig(?:\..*)?\.json|vite\.config\..*|webpack\.config\..*|rollup\.config\..*|\.eslintrc(?:\..*)?|\.prettierrc(?:\..*)?)$/u;
const MAX_SOURCE_FILES = 1_000;
const MAX_SOURCE_FILE_BYTES = 512 * 1024;

export interface AnalyzeChangeImpactOptions {
  changedFiles?: string[];
  signal?: AbortSignal;
  maxSourceFiles?: number;
}

interface SourceFile {
  relativePath: string;
  absolutePath: string;
  content: string;
}

interface SourceScan {
  files: SourceFile[];
  warnings: string[];
  truncated: boolean;
}

export async function analyzeChangeImpact(
  workspace: string,
  options: AnalyzeChangeImpactOptions = {},
): Promise<ChangeImpactReport> {
  const root = resolve(workspace);
  const changedFiles = [...new Set((options.changedFiles ?? []).map((file) => normalizeChangedFile(root, file)).filter((file): file is string => file !== undefined))].sort();
  const updatedAt = new Date().toISOString();

  let scan: SourceScan;
  try {
    scan = await scanSourceFiles(root, options);
  } catch (error) {
    return {
      version: 1,
      status: "not_available",
      changedFiles,
      affectedFiles: [],
      affectedTests: [],
      dependencyEdges: [],
      risk: "high",
      confidence: "low",
      fullCheckRequired: true,
      warnings: [`无法读取项目源码，已要求执行完整检查：${errorMessage(error)}`],
      updatedAt,
    };
  }

  const sourceByPath = new Map(scan.files.map((file) => [file.relativePath, file]));
  const absoluteToPath = new Map(scan.files.map((file) => [file.absolutePath, file.relativePath]));
  const reverseDependencies = new Map<string, Set<string>>();
  const dependencyEdges: DependencyEdge[] = [];
  const edgeKeys = new Set<string>();

  for (const file of scan.files) {
    for (const specifier of collectImportSpecifiers(file)) {
      const target = resolveLocalModule(root, file, specifier, absoluteToPath);
      if (!target) continue;
      const key = `${file.relativePath}\0${target}`;
      if (edgeKeys.has(key)) continue;
      edgeKeys.add(key);
      dependencyEdges.push({ from: file.relativePath, to: target });
      const dependents = reverseDependencies.get(target) ?? new Set<string>();
      dependents.add(file.relativePath);
      reverseDependencies.set(target, dependents);
    }
  }

  const normalizedChangedFiles = changedFiles.map((file) => resolveGraphPath(file, sourceByPath)).filter((file): file is string => file !== undefined);
  const affected = new Set<string>();
  const queue = [...new Set(normalizedChangedFiles)];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const dependent of reverseDependencies.get(current) ?? []) {
      if (affected.has(dependent) || normalizedChangedFiles.includes(dependent)) continue;
      affected.add(dependent);
      queue.push(dependent);
    }
  }

  const affectedTests = [...affected].filter(isTestPath).sort();
  const affectedFiles = [...affected].filter((file) => !isTestPath(file)).sort();
  const globalChanges = changedFiles.filter((file) => GLOBAL_CHANGE_FILES.test(file.split("/").pop() ?? ""));
  const unsupportedChanges = changedFiles.filter((file) => !SOURCE_EXTENSIONS.has(extname(file).toLowerCase()) && !GLOBAL_CHANGE_FILES.test(file.split("/").pop() ?? ""));
  const missingSourceChanges = changedFiles.filter((file) => SOURCE_EXTENSIONS.has(extname(file).toLowerCase()) && !sourceByPath.has(file) && resolveGraphPath(file, sourceByPath) === undefined);
  const fullCheckRequired = globalChanges.length > 0 || unsupportedChanges.length > 0 || missingSourceChanges.length > 0 || scan.truncated || scan.warnings.length > 0 || changedFiles.length === 0;
  const warnings = [...scan.warnings];
  if (globalChanges.length > 0) warnings.push(`检测到配置或依赖变更（${globalChanges.join(", ")}），需要执行完整检查。`);
  if (unsupportedChanges.length > 0) warnings.push(`无法建立 AST 影响图（${unsupportedChanges.join(", ")}），需要执行完整检查。`);
  if (missingSourceChanges.length > 0) warnings.push(`变更源码未能读取（${missingSourceChanges.join(", ")}），需要执行完整检查。`);
  if (scan.truncated) warnings.push("源码文件数量超过影响分析上限，需要执行完整检查。");
  if (changedFiles.length === 0) warnings.push("没有提供变更文件，默认执行完整测试。");

  const status: ChangeImpactStatus = scan.truncated ? "incomplete" : "ready";
  const confidence: ChangeImpactConfidence = unsupportedChanges.length > 0 || missingSourceChanges.length > 0 || scan.truncated || scan.warnings.length > 0 ? "low" : "high";
  const risk: ChangeImpactRisk = fullCheckRequired ? "high" : affectedFiles.length > 0 || affectedTests.length > 0 ? "medium" : "low";
  const impactedPaths = new Set([...normalizedChangedFiles, ...affected]);
  const relevantEdges = dependencyEdges.filter((edge) => impactedPaths.has(edge.from) && impactedPaths.has(edge.to));

  return {
    version: 1,
    status,
    changedFiles,
    affectedFiles,
    affectedTests,
    dependencyEdges: relevantEdges.sort((left, right) => left.from.localeCompare(right.from) || left.to.localeCompare(right.to)),
    risk,
    confidence,
    fullCheckRequired,
    warnings,
    updatedAt,
  };
}

async function scanSourceFiles(root: string, options: AnalyzeChangeImpactOptions): Promise<SourceScan> {
  const files: SourceFile[] = [];
  const warnings: string[] = [];
  const maxSourceFiles = options.maxSourceFiles ?? MAX_SOURCE_FILES;
  let truncated = false;

  async function visit(directory: string): Promise<void> {
    options.signal?.throwIfAborted();
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      options.signal?.throwIfAborted();
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) await visit(resolve(directory, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const absolutePath = resolve(directory, entry.name);
      const relativePath = normalizeRelativePath(root, absolutePath);
      if (!relativePath || !SOURCE_EXTENSIONS.has(extname(relativePath).toLowerCase())) continue;
      if (files.length >= maxSourceFiles) {
        truncated = true;
        return;
      }
      try {
        const metadata = await lstat(absolutePath);
        if (metadata.size > MAX_SOURCE_FILE_BYTES) {
          warnings.push(`跳过过大的源码文件：${relativePath}`);
          continue;
        }
        files.push({ relativePath, absolutePath, content: await readFile(absolutePath, "utf8") });
      } catch (error) {
        warnings.push(`无法读取源码文件 ${relativePath}：${errorMessage(error)}`);
      }
    }
  }

  await visit(root);
  return { files, warnings, truncated };
}

function collectImportSpecifiers(file: SourceFile): string[] {
  const source = ts.createSourceFile(file.relativePath, file.content, ts.ScriptTarget.Latest, true, scriptKind(file.relativePath));
  const specifiers: string[] = [];
  const add = (value: ts.Node | undefined): void => {
    if (value && ts.isStringLiteralLike(value)) specifiers.push(value.text);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier);
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) add(node.moduleReference.expression);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal);
    const firstArgument = ts.isCallExpression(node) && node.arguments.length === 1 ? node.arguments[0] : undefined;
    if (ts.isCallExpression(node)
      && firstArgument !== undefined
      && ts.isStringLiteralLike(firstArgument)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      add(firstArgument);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...new Set(specifiers)];
}

function resolveLocalModule(
  root: string,
  importer: SourceFile,
  specifier: string,
  absoluteToPath: Map<string, string>,
): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = resolve(dirname(importer.absolutePath), specifier);
  const extension = extname(base).toLowerCase();
  const candidates: string[] = [];
  const withoutRuntimeExtension = [".js", ".jsx", ".mjs", ".cjs"].includes(extension) ? base.slice(0, -extension.length) : base;
  if (withoutRuntimeExtension !== base) candidates.push(withoutRuntimeExtension);
  candidates.push(base);
  for (const candidate of [...candidates]) {
    for (const sourceExtension of SOURCE_EXTENSIONS) candidates.push(`${candidate}${sourceExtension}`);
    for (const sourceExtension of SOURCE_EXTENSIONS) candidates.push(`${candidate}/index${sourceExtension}`);
  }
  for (const candidate of candidates) {
    const normalized = normalizeRelativePath(root, candidate);
    if (!normalized) continue;
    const absolute = resolve(root, normalized);
    const sourcePath = absoluteToPath.get(absolute);
    if (sourcePath) return sourcePath;
  }
  return undefined;
}

function resolveGraphPath(path: string, sourceByPath: Map<string, SourceFile>): string | undefined {
  if (sourceByPath.has(path)) return path;
  const extension = extname(path).toLowerCase();
  if (![".js", ".jsx", ".mjs", ".cjs"].includes(extension)) return undefined;
  const stem = path.slice(0, -extension.length);
  return [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].map((suffix) => `${stem}${suffix}`).find((candidate) => sourceByPath.has(candidate));
}

function scriptKind(path: string): ts.ScriptKind {
  switch (extname(path).toLowerCase()) {
    case ".js": return ts.ScriptKind.JS;
    case ".jsx": return ts.ScriptKind.JSX;
    case ".mjs": return ts.ScriptKind.JS;
    case ".cjs": return ts.ScriptKind.JS;
    case ".mts": return ts.ScriptKind.TS;
    case ".cts": return ts.ScriptKind.TS;
    case ".tsx": return ts.ScriptKind.TSX;
    default: return ts.ScriptKind.TS;
  }
}

function isTestPath(path: string): boolean {
  return /(?:^|\/)(?:__tests__|test|tests)(?:\/|$)/u.test(path)
    || /(?:\.test|\.spec)\.[^.]+$/u.test(path);
}

function normalizeRelativePath(root: string, path: string): string | undefined {
  const absolute = resolve(root, path);
  const relativePath = relative(root, absolute);
  if (relativePath === "" || relativePath.startsWith(`..${sep}`) || relativePath === ".." || relativePath.includes(`..${sep}`)) return undefined;
  return relativePath.split(sep).join("/");
}

function normalizeChangedFile(root: string, path: string): string | undefined {
  if (path.trim().length === 0 || path.split(/[\\/]/u).includes("..")) return undefined;
  return normalizeRelativePath(root, path);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
