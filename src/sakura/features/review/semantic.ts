import { execFile as execFileCallback } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { extname, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

import * as ts from "typescript";

import type {
  ChangeImpactConfidence,
  DependencyEdge,
  SemanticReviewChange,
  SemanticReviewReport,
} from "../../workflow/types.js";

const execFile = promisify(execFileCallback);
const SOURCE_EXTENSIONS = new Set([".cjs", ".cts", ".js", ".jsx", ".mjs", ".mts", ".ts", ".tsx"]);
const MAX_SIGNATURE_TEXT = 2_000;

export interface AnalyzeSemanticReviewOptions {
  changedFiles?: string[];
  dependencyEdges?: DependencyEdge[];
  signal?: AbortSignal;
}

interface SemanticDeclaration {
  key: string;
  name: string;
  kind: "function" | "class" | "method" | "interface" | "type" | "enum" | "variable";
  exported: boolean;
  line: number;
  signature: string;
}

interface ParsedSemanticFile {
  declarations: Map<string, SemanticDeclaration>;
  hasParseErrors: boolean;
  hasDynamicModuleReferences: boolean;
}

interface SourceSnapshot {
  content?: string;
  available: boolean;
}

export async function analyzeSemanticReview(
  workspace: string,
  options: AnalyzeSemanticReviewOptions = {},
): Promise<SemanticReviewReport> {
  const root = resolve(workspace);
  const changedFiles = [...new Set((options.changedFiles ?? [])
    .map((file) => normalizeChangedFile(root, file))
    .filter((file): file is string => file !== undefined))].sort(compareCodePoints);
  const sourceFiles = changedFiles.filter(isSourceFile);
  if (sourceFiles.length === 0) {
    return {
      version: 1,
      status: "ready",
      confidence: "high",
      changes: [],
      warnings: [],
    };
  }

  if (!(await hasGitHead(root, options.signal))) {
    return {
      version: 1,
      status: "not_available",
      confidence: "low",
      changes: [],
      warnings: [],
    };
  }

  const warnings: string[] = [];
  let incomplete = false;
  let hasDynamicReferences = false;
  const changes: SemanticReviewChange[] = [];

  for (const file of sourceFiles) {
    throwIfAborted(options.signal);
    const [current, baseline] = await Promise.all([
      readCurrentFile(root, file),
      readHeadFile(root, file, options.signal),
    ]);
    if (!current.available && !baseline.available) {
      incomplete = true;
      warnings.push(`无法读取源码或 Git 基线：${file}`);
      continue;
    }
    if (!baseline.available) {
      incomplete = true;
      warnings.push(`无法读取 ${file} 的 Git 基线，新增导出只能以低置信度分析。`);
    }
    if (!current.available) {
      incomplete = true;
      warnings.push(`当前源码文件不可读，无法完成语义分析：${file}`);
    }

    const currentParsed = current.content === undefined ? emptyParsedFile() : parseSemanticFile(file, current.content);
    const baselineParsed = baseline.content === undefined ? emptyParsedFile() : parseSemanticFile(file, baseline.content);
    if (currentParsed.hasParseErrors || baselineParsed.hasParseErrors) {
      incomplete = true;
      warnings.push(`TypeScript AST 解析存在语法错误，语义分析置信度降低：${file}`);
    }
    if (currentParsed.hasDynamicModuleReferences || baselineParsed.hasDynamicModuleReferences) {
      hasDynamicReferences = true;
    }
    changes.push(...compareDeclarations(file, baselineParsed.declarations, currentParsed.declarations));
  }

  if (hasDynamicReferences) {
    incomplete = true;
    warnings.push("检测到动态 import 或 require，静态调用链可能不完整；已建议执行完整检查。合并前需人工确认动态路径。");
  }

  const enrichedChanges = changes
    .map((change) => enrichImpact(change, options.dependencyEdges ?? []))
    .sort(compareChanges);
  const confidence: ChangeImpactConfidence = incomplete ? (hasDynamicReferences ? "medium" : "low") : "high";
  return {
    version: 1,
    status: incomplete ? "incomplete" : "ready",
    confidence,
    changes: enrichedChanges,
    warnings: [...new Set(warnings)].sort(compareCodePoints),
  };
}

function compareDeclarations(
  file: string,
  baseline: Map<string, SemanticDeclaration>,
  current: Map<string, SemanticDeclaration>,
): SemanticReviewChange[] {
  const changes: SemanticReviewChange[] = [];
  const keys = [...new Set([...baseline.keys(), ...current.keys()])].sort(compareCodePoints);
  for (const key of keys) {
    const before = baseline.get(key);
    const after = current.get(key);
    if (before === undefined && after !== undefined && after.exported) {
      changes.push(createChange("export_added", file, after, undefined));
      continue;
    }
    if (before !== undefined && after === undefined && before.exported) {
      changes.push(createChange("export_removed", file, undefined, before));
      continue;
    }
    if (before === undefined || after === undefined) continue;
    if (before.exported && !after.exported) {
      changes.push(createChange("export_removed", file, after, before));
      continue;
    }
    if (!before.exported && after.exported) {
      changes.push(createChange("export_added", file, after, before));
      continue;
    }
    if ((before.exported || after.exported) && before.signature !== after.signature) {
      changes.push(createChange("signature_changed", file, after, before));
    }
  }
  return changes;
}

function createChange(
  kind: SemanticReviewChange["kind"],
  file: string,
  current: SemanticDeclaration | undefined,
  baseline: SemanticDeclaration | undefined,
): SemanticReviewChange {
  const declaration = current ?? baseline;
  if (declaration === undefined) throw new Error("Semantic change requires a declaration");
  const before = baseline?.signature ?? "(不存在)";
  const after = kind === "export_removed" ? "(已移除)" : current?.signature ?? "(不存在)";
  const title = kind === "signature_changed"
    ? "导出符号签名发生变化"
    : kind === "export_removed"
      ? "导出符号被移除"
      : "新增导出符号";
  const summary = `${title}：${declaration.name}`;
  return {
    kind,
    file,
    line: declaration.line,
    name: declaration.name,
    confidence: "high",
    summary,
    evidence: `基线签名：${safeSignature(before)}；当前签名：${safeSignature(after)}`,
    affectedFiles: [],
    affectedTests: [],
  };
}

function enrichImpact(change: SemanticReviewChange, dependencyEdges: DependencyEdge[]): SemanticReviewChange {
  const reverse = new Map<string, Set<string>>();
  for (const edge of dependencyEdges) {
    const dependents = reverse.get(edge.to) ?? new Set<string>();
    dependents.add(edge.from);
    reverse.set(edge.to, dependents);
  }
  const seen = new Set<string>();
  const queue = [change.file];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const dependent of reverse.get(current) ?? []) {
      if (seen.has(dependent) || dependent === change.file) continue;
      seen.add(dependent);
      queue.push(dependent);
    }
  }
  const affected = [...seen].sort(compareCodePoints);
  return {
    ...change,
    affectedFiles: affected.filter((file) => !isTestPath(file)),
    affectedTests: affected.filter(isTestPath),
  };
}

function parseSemanticFile(file: string, content: string): ParsedSemanticFile {
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, scriptKind(file));
  const declarations = new Map<string, SemanticDeclaration>();
  const explicitExports = new Set<string>();
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) explicitExports.add(element.propertyName?.text ?? element.name.text);
    }
    collectDeclaration(declarations, source, statement);
  }
  for (const declaration of declarations.values()) {
    if (explicitExports.has(declaration.name)) declaration.exported = true;
  }
  return {
    declarations,
    hasParseErrors: ((source as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics?.length ?? 0) > 0,
    hasDynamicModuleReferences: containsDynamicModuleReference(source),
  };
}

function collectDeclaration(
  declarations: Map<string, SemanticDeclaration>,
  source: ts.SourceFile,
  statement: ts.Statement,
): void {
  const exported = hasExportModifier(statement);
  if (ts.isFunctionDeclaration(statement) && statement.name) {
    addDeclaration(declarations, source, statement.name.text, {
      key: statement.name.text,
      name: statement.name.text,
      kind: "function",
      exported,
      line: lineOf(source, statement.name),
      signature: functionSignature(statement),
    });
    return;
  }
  if (ts.isClassDeclaration(statement) && statement.name) {
    addDeclaration(declarations, source, statement.name.text, {
      key: statement.name.text,
      name: statement.name.text,
      kind: "class",
      exported,
      line: lineOf(source, statement.name),
      signature: classSignature(statement),
    });
    for (const member of statement.members) {
      if (!ts.isMethodDeclaration(member) || !member.name || !ts.isIdentifier(member.name)) continue;
      const name = `${statement.name.text}.${member.name.text}`;
      addDeclaration(declarations, source, name, {
        key: name,
        name,
        kind: "method",
        exported,
        line: lineOf(source, member.name),
        signature: functionSignature(member),
      });
    }
    return;
  }
  if (ts.isInterfaceDeclaration(statement)) {
    addDeclaration(declarations, source, statement.name.text, {
      key: statement.name.text,
      name: statement.name.text,
      kind: "interface",
      exported,
      line: lineOf(source, statement.name),
      signature: normalizeSignature(statement.members.map((member) => member.getText(source)).join(";")),
    });
    return;
  }
  if (ts.isTypeAliasDeclaration(statement)) {
    addDeclaration(declarations, source, statement.name.text, {
      key: statement.name.text,
      name: statement.name.text,
      kind: "type",
      exported,
      line: lineOf(source, statement.name),
      signature: normalizeSignature(statement.type.getText(source)),
    });
    return;
  }
  if (ts.isEnumDeclaration(statement)) {
    addDeclaration(declarations, source, statement.name.text, {
      key: statement.name.text,
      name: statement.name.text,
      kind: "enum",
      exported,
      line: lineOf(source, statement.name),
      signature: normalizeSignature(statement.members.map((member) => member.getText(source)).join(";")),
    });
    return;
  }
  if (!ts.isVariableStatement(statement)) return;
  for (const declaration of statement.declarationList.declarations) {
    if (!ts.isIdentifier(declaration.name)) continue;
    addDeclaration(declarations, source, declaration.name.text, {
      key: declaration.name.text,
      name: declaration.name.text,
      kind: "variable",
      exported,
      line: lineOf(source, declaration.name),
      signature: variableSignature(declaration),
    });
  }
}

function addDeclaration(
  declarations: Map<string, SemanticDeclaration>,
  _source: ts.SourceFile,
  key: string,
  declaration: SemanticDeclaration,
): void {
  declarations.set(key, declaration);
}

function classSignature(node: ts.ClassDeclaration): string {
  const heritage = node.heritageClauses?.map((clause) => clause.getText()).join(" ") ?? "";
  return normalizeSignature(heritage || "class");
}

function variableSignature(node: ts.VariableDeclaration): string {
  if (node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
    return functionSignature(node.initializer);
  }
  return normalizeSignature(`value:${node.type?.getText() ?? "unknown"}`);
}

function functionSignature(node: ts.FunctionLikeDeclaration): string {
  const parameters = node.parameters.map((parameter) => {
    const rest = parameter.dotDotDotToken ? "..." : "";
    const optional = parameter.questionToken ? "?" : "";
    const name = parameter.name.getText();
    const type = parameter.type?.getText() ?? "unknown";
    return `${rest}${name}${optional}:${normalizeSignature(type)}`;
  }).join(",");
  const typeParameters = node.typeParameters?.map((parameter) => parameter.getText()).join(",") ?? "";
  const returnType = node.type?.getText() ?? "unknown";
  return normalizeSignature(`<${typeParameters}>(${parameters}):${returnType}`);
}

function containsDynamicModuleReference(source: ts.SourceFile): boolean {
  let dynamic = false;
  const visit = (node: ts.Node): void => {
    if (dynamic) return;
    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const first = node.arguments[0];
      if (first === undefined) return;
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isDynamicRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if ((isDynamicImport || isDynamicRequire) && !ts.isStringLiteralLike(first)) {
        dynamic = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return dynamic;
}

function emptyParsedFile(): ParsedSemanticFile {
  return { declarations: new Map(), hasParseErrors: false, hasDynamicModuleReferences: false };
}

async function readCurrentFile(root: string, file: string): Promise<SourceSnapshot> {
  try {
    const absolute = resolve(root, file);
    const stats = await lstat(absolute);
    if (!stats.isFile() || stats.isSymbolicLink()) return { available: false };
    return { available: true, content: await readFile(absolute, "utf8") };
  } catch {
    return { available: false };
  }
}

async function readHeadFile(root: string, file: string, signal?: AbortSignal): Promise<SourceSnapshot> {
  try {
    const result = await execFile("git", ["show", `HEAD:${file}`], {
      cwd: root,
      maxBuffer: 512 * 1024,
      ...(signal ? { signal } : {}),
    });
    return { available: true, content: result.stdout };
  } catch {
    return { available: false };
  }
}

async function hasGitHead(root: string, signal?: AbortSignal): Promise<boolean> {
  try {
    await execFile("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: root,
      maxBuffer: 16 * 1024,
      ...(signal ? { signal } : {}),
    });
    return true;
  } catch {
    return false;
  }
}

function isSourceFile(file: string): boolean {
  return SOURCE_EXTENSIONS.has(extname(file).toLowerCase());
}

function isTestPath(path: string): boolean {
  return /(?:^|\/)(?:__tests__|test|tests)(?:\/|$)/u.test(path)
    || /(?:\.test|\.spec)\.[^.]+$/u.test(path);
}

function normalizeChangedFile(root: string, path: string): string | undefined {
  if (path.trim().length === 0 || path.split(/[\\/]/u).includes("..")) return undefined;
  const absolute = resolve(root, path);
  const relativePath = relative(root, absolute);
  if (relativePath === "" || relativePath === ".." || relativePath.startsWith(`..${sep}`)) return undefined;
  return relativePath.split(sep).join("/");
}

function lineOf(source: ts.SourceFile, node: ts.Node): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

function hasExportModifier(node: ts.Node): boolean {
  return ts.canHaveModifiers(node)
    && (ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false);
}

function scriptKind(file: string): ts.ScriptKind {
  switch (extname(file).toLowerCase()) {
    case ".js":
    case ".mjs":
    case ".cjs": return ts.ScriptKind.JS;
    case ".jsx": return ts.ScriptKind.JSX;
    case ".tsx": return ts.ScriptKind.TSX;
    default: return ts.ScriptKind.TS;
  }
}

function normalizeSignature(value: string): string {
  return value.replace(/[\u0000-\u001F\u007F]/gu, "?").replace(/\s+/gu, " ").trim().slice(0, MAX_SIGNATURE_TEXT);
}

function safeSignature(value: string): string {
  return normalizeSignature(value).replace(/[;\r\n]/gu, " ");
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const error = new Error("Semantic Review aborted");
  error.name = "AbortError";
  throw error;
}

function compareChanges(left: SemanticReviewChange, right: SemanticReviewChange): number {
  return compareCodePoints(left.file, right.file)
    || (left.line ?? 0) - (right.line ?? 0)
    || compareCodePoints(left.name, right.name)
    || compareCodePoints(left.kind, right.kind);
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
