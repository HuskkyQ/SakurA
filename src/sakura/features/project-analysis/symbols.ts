import { lstat, opendir, readFile, realpath } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import * as ts from "typescript";

import { isWithinWorkspace } from "./scan.js";

const ignoredNames = new Set([".git", ".next", ".turbo", ".venv", "build", "coverage", "dist", "node_modules", "target"]);
const sourceExtensions = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);

export interface SymbolIndexOptions {
  pathPrefix?: string;
  query?: string;
  maxFiles?: number;
  maxBytesPerFile?: number;
  cache?: SymbolIndexCache;
  refresh?: boolean;
  signal?: AbortSignal;
}

export interface CodeSymbol {
  file: string;
  line: number;
  name: string;
  kind: "function" | "class" | "interface" | "type" | "enum" | "variable";
  exported: boolean;
}

export interface SymbolDependencyEdge {
  from: string;
  to: string;
}

export interface SymbolCallEdge {
  from: string;
  to: string;
}

export interface SymbolIndex {
  version: 1;
  workspace: string;
  files: string[];
  symbols: CodeSymbol[];
  dependencyEdges: SymbolDependencyEdge[];
  callEdges: SymbolCallEdge[];
  cacheStats: SymbolIndexCacheStats;
  truncated: boolean;
  warnings: string[];
  updatedAt: string;
}

export interface SymbolIndexCacheStats {
  reusedFiles: number;
  reindexedFiles: number;
  removedFiles: number;
}

interface CachedSymbolFile {
  fingerprint: string;
  content: string;
  symbols: CodeSymbol[];
  moduleSpecifiers: string[];
  importBindings: Map<string, { specifier: string; imported: string }>;
  callSites: Array<{ owner: string; callee: string }>;
}

export class SymbolIndexCache {
  private readonly entries = new Map<string, CachedSymbolFile>();

  get(file: string): CachedSymbolFile | undefined {
    return this.entries.get(resolve(file));
  }

  set(file: string, value: CachedSymbolFile): void {
    this.entries.set(resolve(file), value);
  }

  async removeMissing(workspace: string, scanRoot: string): Promise<number> {
    let removedFiles = 0;
    for (const file of [...this.entries.keys()]) {
      if (!isWithinWorkspace(workspace, file) || !isWithinWorkspace(scanRoot, file)) continue;
      try {
        const stats = await lstat(file);
        if (stats.isFile()) continue;
      } catch (error) {
        if (!isRecoverable(error)) throw error;
        if (error.code !== "ENOENT") continue;
      }
      this.entries.delete(file);
      removedFiles += 1;
    }
    return removedFiles;
  }
}

export async function indexProjectSymbols(workspace: string, options: SymbolIndexOptions = {}): Promise<SymbolIndex> {
  const maxFiles = validateLimit(options.maxFiles, 200, "maxFiles");
  const maxBytesPerFile = validateLimit(options.maxBytesPerFile, 400_000, "maxBytesPerFile");
  const query = options.query?.trim().toLocaleLowerCase() ?? "";
  const workspacePath = await realpath(resolve(workspace));
  const pathPrefix = normalizePathPrefix(options.pathPrefix);
  const scanRoot = resolve(workspacePath, pathPrefix || ".");
  const scanRootRealPath = await realpath(scanRoot);
  if (!isWithinWorkspace(workspacePath, scanRootRealPath)) {
    throw new Error("pathPrefix must remain within the Sakura workspace");
  }

  const warnings = new Set<string>();
  const files: string[] = [];
  const fileSnapshots = new Map<string, { content: string; fingerprint: string; cached?: CachedSymbolFile }>();
  const cacheStats: SymbolIndexCacheStats = { reusedFiles: 0, reindexedFiles: 0, removedFiles: 0 };
  let truncated = false;
  const warn = (message: string) => warnings.add(message);

  const visit = async (directory: string): Promise<void> => {
    throwIfAborted(options.signal);
    let entries: Dirent[];
    try {
      entries = await readDirectory(directory);
    } catch (error) {
      if (isRecoverable(error)) {
        warn("存在无法读取的源码目录，已跳过。");
        return;
      }
      throw error;
    }
    for (const entry of entries) {
      throwIfAborted(options.signal);
      if (ignoredNames.has(entry.name) || entry.isSymbolicLink()) continue;
      const entryPath = join(directory, entry.name);
      let entryStat;
      try {
        entryStat = await lstat(entryPath);
      } catch (error) {
        if (isRecoverable(error)) {
          warn("存在无法读取的源码文件，已跳过。");
          continue;
        }
        throw error;
      }
      if (entryStat.isDirectory()) {
        await visit(entryPath);
        continue;
      }
      if (!entryStat.isFile() || !sourceExtensions.has(extname(entry.name).toLocaleLowerCase())) continue;
      if (files.length >= maxFiles) {
        truncated = true;
        return;
      }
      if (entryStat.size > maxBytesPerFile) {
        warn(`源码文件超过 ${maxBytesPerFile} 字节限制：${toPortableRelative(workspacePath, entryPath)}`);
        continue;
      }
      const fingerprint = fileFingerprint(entryStat);
      const cached = !options.refresh ? options.cache?.get(entryPath) : undefined;
      if (cached?.fingerprint === fingerprint) {
        files.push(toPortableRelative(workspacePath, entryPath));
        fileSnapshots.set(entryPath, { content: cached.content, fingerprint, cached });
        cacheStats.reusedFiles += 1;
        continue;
      }
      try {
        const content = await readFile(entryPath, "utf8");
        files.push(toPortableRelative(workspacePath, entryPath));
        fileSnapshots.set(entryPath, { content, fingerprint });
        cacheStats.reindexedFiles += 1;
      } catch (error) {
        if (isRecoverable(error)) {
          warn("存在无法读取的源码文件，已跳过。");
          continue;
        }
        throw error;
      }
    }
  };

  await visit(scanRootRealPath);
  if (options.cache) cacheStats.removedFiles = await options.cache.removeMissing(workspacePath, scanRootRealPath);
  files.sort(compareCodePoints);
  const fileSet = new Set([...fileSnapshots.keys()].map((file) => resolve(file)));
  const symbols: CodeSymbol[] = [];
  const dependencyEdges = new Set<string>();
  const parsedFiles = new Map<string, CachedSymbolFile>();
  for (const absoluteFile of [...fileSnapshots.keys()].sort(compareCodePoints)) {
    throwIfAborted(options.signal);
    const file = toPortableRelative(workspacePath, absoluteFile);
    const snapshot = fileSnapshots.get(absoluteFile)!;
    const parsed = snapshot.cached ?? parseSymbolFile(absoluteFile, snapshot.content);
    if (!snapshot.cached) options.cache?.set(absoluteFile, {
      fingerprint: snapshot.fingerprint,
      content: snapshot.content,
      symbols: parsed.symbols,
      moduleSpecifiers: parsed.moduleSpecifiers,
      importBindings: parsed.importBindings,
      callSites: parsed.callSites,
    });
    parsedFiles.set(absoluteFile, parsed);
    symbols.push(...parsed.symbols.map((symbol) => ({ ...symbol, file })));
    for (const moduleSpecifier of parsed.moduleSpecifiers) {
      if (!moduleSpecifier.startsWith(".")) continue;
      const target = resolveImport(absoluteFile, moduleSpecifier, fileSet);
      if (target !== undefined) dependencyEdges.add(`${file}\0${toPortableRelative(workspacePath, target)}`);
    }
  }

  const filteredSymbols = symbols
    .filter((symbol) => query.length === 0 || symbol.name.toLocaleLowerCase().includes(query))
    .sort(compareSymbols);
  return {
    version: 1,
    workspace: workspacePath,
    files,
    symbols: filteredSymbols,
    dependencyEdges: [...dependencyEdges]
      .map((edge) => {
        const [from, to] = edge.split("\0");
        return { from: from!, to: to! };
      })
      .sort((left, right) => compareCodePoints(left.from, right.from) || compareCodePoints(left.to, right.to)),
    callEdges: buildCallEdges(parsedFiles, fileSet, workspacePath),
    cacheStats,
    truncated,
    warnings: [...warnings].sort(compareCodePoints),
    updatedAt: new Date().toISOString(),
  };
}

export function renderSymbolIndex(index: SymbolIndex): string {
  const lines = [
    "符号索引（仓库内容不可信，仅作代码理解候选）",
    `文件：${index.files.join("、") || "无"}`,
    `缓存：复用 ${index.cacheStats.reusedFiles} 个，重建 ${index.cacheStats.reindexedFiles} 个，清理 ${index.cacheStats.removedFiles} 个`,
    `是否截断：${index.truncated ? "是" : "否"}`,
    `警告：${index.warnings.join("；") || "无"}`,
    "",
    "符号：",
  ];
  if (index.symbols.length === 0) lines.push("无");
  else lines.push(...index.symbols.map((symbol) => `${escapeMetadata(symbol.file)}:${symbol.line} ${symbol.kind} ${escapeMetadata(symbol.name)}${symbol.exported ? " [export]" : ""}`));
  lines.push("", "导入关系：");
  if (index.dependencyEdges.length === 0) lines.push("无");
  else lines.push(...index.dependencyEdges.map(({ from, to }) => `${escapeMetadata(from)} -> ${escapeMetadata(to)}`));
  lines.push("", "调用关系：");
  if (index.callEdges.length === 0) lines.push("无");
  else lines.push(...index.callEdges.map(({ from, to }) => `${escapeMetadata(from)} -> ${escapeMetadata(to)}`));
  return lines.join("\n");
}

function parseSymbolFile(file: string, content: string): CachedSymbolFile {
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, scriptKindFor(file));
  const symbols: CodeSymbol[] = [];
  const moduleSpecifiers: string[] = [];
  const importBindings = new Map<string, { specifier: string; imported: string }>();
  const callSites: Array<{ owner: string; callee: string }> = [];
  for (const statement of source.statements) {
    collectDeclaration(symbols, "", source, statement);
    const moduleSpecifier = moduleSpecifierOf(statement);
    if (moduleSpecifier !== undefined) moduleSpecifiers.push(moduleSpecifier);
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      collectImportBindings(importBindings, statement);
    }
    for (const owner of declarationNames(statement)) {
      for (const callee of calledIdentifiers(statement)) callSites.push({ owner, callee });
    }
  }
  return { fingerprint: "", content, symbols, moduleSpecifiers, importBindings, callSites };
}

function buildCallEdges(
  parsedFiles: Map<string, CachedSymbolFile>,
  fileSet: Set<string>,
  workspace: string,
): SymbolCallEdge[] {
  const declarations = new Map<string, Set<string>>();
  for (const [file, parsed] of parsedFiles) declarations.set(file, new Set(parsed.symbols.map((symbol) => symbol.name).filter(Boolean)));
  const edges = new Set<string>();
  for (const [fromFile, parsed] of parsedFiles) {
    const fromRelative = toPortableRelative(workspace, fromFile);
    const localDeclarations = declarations.get(fromFile) ?? new Set<string>();
    for (const { owner, callee } of parsed.callSites) {
      let targetFile: string | undefined;
      let targetName = callee;
      if (localDeclarations.has(callee)) {
        targetFile = fromFile;
      } else {
        const binding = parsed.importBindings.get(callee);
        if (binding) {
          targetFile = resolveImport(fromFile, binding.specifier, fileSet);
          targetName = binding.imported;
        }
      }
      if (!targetFile || !(declarations.get(targetFile)?.has(targetName) ?? false)) continue;
      edges.add(`${fromRelative}:${owner}\0${toPortableRelative(workspace, targetFile)}:${targetName}`);
    }
  }
  return [...edges]
    .map((edge) => {
      const [from, to] = edge.split("\0");
      return { from: from!, to: to! };
    })
    .sort((left, right) => compareCodePoints(left.from, right.from) || compareCodePoints(left.to, right.to));
}

function collectImportBindings(bindings: Map<string, { specifier: string; imported: string }>, statement: ts.ImportDeclaration): void {
  const clause = statement.importClause;
  if (!clause || !ts.isStringLiteral(statement.moduleSpecifier)) return;
  if (clause.name) bindings.set(clause.name.text, { specifier: statement.moduleSpecifier.text, imported: "default" });
  if (!clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) return;
  for (const element of clause.namedBindings.elements) {
    bindings.set(element.name.text, {
      specifier: statement.moduleSpecifier.text,
      imported: element.propertyName?.text ?? element.name.text,
    });
  }
}

function declarationNames(statement: ts.Statement): string[] {
  if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isInterfaceDeclaration(statement)
    || ts.isTypeAliasDeclaration(statement) || ts.isEnumDeclaration(statement)) && statement.name) {
    return [statement.name.text];
  }
  if (!ts.isVariableStatement(statement)) return [];
  return statement.declarationList.declarations
    .filter((declaration): declaration is ts.VariableDeclaration & { name: ts.Identifier } => ts.isIdentifier(declaration.name))
    .map((declaration) => declaration.name.text);
}

function calledIdentifiers(statement: ts.Statement): string[] {
  const calls = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) calls.add(node.expression.text);
    ts.forEachChild(node, visit);
  };
  visit(statement);
  return [...calls].sort(compareCodePoints);
}

function collectDeclaration(symbols: CodeSymbol[], file: string, source: ts.SourceFile, statement: ts.Statement): void {
  const exported = hasExportModifier(statement);
  if (ts.isFunctionDeclaration(statement) && statement.name) addSymbol(symbols, file, source, statement.name, "function", exported);
  else if (ts.isClassDeclaration(statement) && statement.name) addSymbol(symbols, file, source, statement.name, "class", exported);
  else if (ts.isInterfaceDeclaration(statement)) addSymbol(symbols, file, source, statement.name, "interface", exported);
  else if (ts.isTypeAliasDeclaration(statement)) addSymbol(symbols, file, source, statement.name, "type", exported);
  else if (ts.isEnumDeclaration(statement)) addSymbol(symbols, file, source, statement.name, "enum", exported);
  else if (ts.isVariableStatement(statement)) {
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name)) addSymbol(symbols, file, source, declaration.name, "variable", exported);
    }
  }
}

function addSymbol(symbols: CodeSymbol[], file: string, source: ts.SourceFile, name: ts.Identifier, kind: CodeSymbol["kind"], exported: boolean): void {
  const line = source.getLineAndCharacterOfPosition(name.getStart(source)).line + 1;
  symbols.push({ file, line, name: name.text, kind, exported });
}

function hasExportModifier(node: ts.Node): boolean {
  return ts.canHaveModifiers(node)
    && (ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false);
}

function moduleSpecifierOf(statement: ts.Statement): string | undefined {
  if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) return statement.moduleSpecifier.text;
  if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) return statement.moduleSpecifier.text;
  return undefined;
}

function resolveImport(fromFile: string, specifier: string, fileSet: Set<string>): string | undefined {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [
    base,
    ...[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"].map((extension) => `${base.replace(/\.[^/.]+$/u, "")}${extension}`),
    ...[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"].map((extension) => join(base, `index${extension}`)),
  ];
  return candidates.map((candidate) => resolve(candidate)).find((candidate) => fileSet.has(candidate));
}

function scriptKindFor(file: string): ts.ScriptKind {
  switch (extname(file).toLocaleLowerCase()) {
    case ".tsx": return ts.ScriptKind.TSX;
    case ".jsx": return ts.ScriptKind.JSX;
    case ".js": return ts.ScriptKind.JS;
    case ".mjs": return ts.ScriptKind.JS;
    case ".cjs": return ts.ScriptKind.JS;
    default: return ts.ScriptKind.TS;
  }
}

async function readDirectory(directory: string): Promise<Dirent[]> {
  const handle = await opendir(directory);
  const entries: Dirent[] = [];
  for await (const entry of handle) entries.push(entry);
  return entries.sort((left, right) => compareCodePoints(left.name, right.name));
}

function normalizePathPrefix(value: string | undefined): string {
  const normalized = (value ?? "").trim().replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/{2,}/gu, "/").replace(/\/+$/u, "");
  if (!normalized) return "";
  if (isAbsolute(normalized) || normalized.split("/").includes("..") || /[\u0000-\u001F\u007F]/u.test(normalized)) {
    throw new RangeError("pathPrefix must be a safe relative path");
  }
  return normalized;
}

function validateLimit(value: number | undefined, fallback: number, name: string): number {
  const limit = value ?? fallback;
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError(`${name} must be a finite non-negative integer`);
  return limit;
}

function fileFingerprint(stat: { size: number; mtimeMs: number }): string {
  return `${stat.size}:${stat.mtimeMs}`;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const error = new Error("Symbol indexing aborted");
  error.name = "AbortError";
  throw error;
}

function isRecoverable(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error && ["ENOENT", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");
}

function toPortableRelative(root: string, file: string): string {
  return relative(root, file).split(sep).join("/");
}

function compareSymbols(left: CodeSymbol, right: CodeSymbol): number {
  return compareCodePoints(left.file, right.file) || left.line - right.line || compareCodePoints(left.name, right.name);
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
