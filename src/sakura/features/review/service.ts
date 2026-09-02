import { createHash } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { lstat, readFile, realpath } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { promisify } from "node:util";

import type { ChangeImpactReport, CheckDiagnostic, ReviewTestGap, SemanticReviewReport } from "../../workflow/types.js";
import { analyzeChangeImpact } from "./impact.js";
import { analyzeSemanticReview } from "./semantic.js";

export { analyzeChangeImpact } from "./impact.js";
export type { AnalyzeChangeImpactOptions } from "./impact.js";
export { analyzeSemanticReview } from "./semantic.js";
export type { AnalyzeSemanticReviewOptions } from "./semantic.js";

const execFile = promisify(execFileCallback);

const DEFAULT_DIFF_BYTES = 512 * 1024;
const DEFAULT_COMMAND_OUTPUT_BYTES = 96 * 1024;
const DEFAULT_CHECK_TIMEOUT_MS = 120_000;
const MAX_UNTRACKED_FILES = 100;
const MAX_UNTRACKED_FILE_BYTES = 128 * 1024;
const MAX_HEURISTIC_FINDINGS = 100;
const SUPPORTED_CHECKS = ["check", "test", "build"] as const;

export type ReviewSnapshotStatus = "ready" | "not_available" | "incomplete";

export interface ReviewSnapshot {
  status: ReviewSnapshotStatus;
  workspace: string;
  changedFiles: string[];
  diff: string;
  truncated: boolean;
  fingerprint: string;
  heuristicFindings: ReviewHeuristicFinding[];
  warnings: string[];
}

export interface ReviewHeuristicFinding {
  ruleId: "secret-literal" | "eval" | "explicit-any" | "console-log";
  severity: "high" | "medium" | "low";
  confidence: "high" | "medium";
  file: string;
  line: number;
  title: string;
  reason: string;
  suggestion: string;
}

export interface ReviewSnapshotOptions {
  maxDiffBytes?: number;
  signal?: AbortSignal;
}

export function createReviewFingerprint(changedFiles: string[], diff: string, truncated = false): string {
  return createHash("sha256")
    .update(JSON.stringify({
      changedFiles: [...new Set(changedFiles)].sort(),
      diff,
      truncated,
    }))
    .digest("hex");
}

export type CheckStatus = "passed" | "failed" | "skipped";
export type CheckRunStatus = "passed" | "failed" | "not_configured" | "incomplete";

export interface CheckResult {
  name: string;
  command: string;
  status: CheckStatus;
  exitCode?: number;
  output: string;
  truncated: boolean;
  diagnostic?: CheckDiagnostic;
}

export interface CheckRunResult {
  status: CheckRunStatus;
  packageManager?: "pnpm" | "npm" | "yarn";
  impact?: ChangeImpactReport;
  selectedChecks: string[];
  skippedChecks: string[];
  checks: CheckResult[];
  diagnostics: CheckDiagnostic[];
  testGaps: ReviewTestGap[];
  semantic?: SemanticReviewReport;
  warnings: string[];
}

export interface RunProjectChecksOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxOutputBytes?: number;
  changedFiles?: string[];
}

export async function collectReviewSnapshot(
  workspace: string,
  options: ReviewSnapshotOptions = {},
): Promise<ReviewSnapshot> {
  const root = resolve(workspace);
  const warnings: string[] = [];
  const maxDiffBytes = options.maxDiffBytes ?? DEFAULT_DIFF_BYTES;

  try {
    const isWorktree = (await runGit(root, ["rev-parse", "--is-inside-work-tree"], options.signal)).trim();
    if (isWorktree !== "true") throw new Error("not a Git worktree");
  } catch (error) {
    return {
      status: "not_available",
      workspace: root,
      changedFiles: [],
      diff: "",
      truncated: false,
      fingerprint: createReviewFingerprint([], ""),
      heuristicFindings: [],
      warnings: [`Git repository unavailable: ${errorMessage(error)}`],
    };
  }

  let trackedDiff = "";
  let trackedFiles: string[] = [];
  try {
    const hasHead = await hasGitHead(root, options.signal);
    trackedDiff = await runGit(
      root,
      hasHead ? ["diff", "--no-ext-diff", "--unified=40", "HEAD", "--"] : ["diff", "--no-ext-diff", "--unified=40", "--"],
      options.signal,
    );
    const names = await runGit(
      root,
      hasHead ? ["diff", "--name-only", "HEAD", "--"] : ["diff", "--name-only", "--"],
      options.signal,
    );
    trackedFiles = names.split(/\r?\n/).map((name) => name.trim()).filter(Boolean);
  } catch (error) {
    warnings.push(`Tracked diff unavailable: ${errorMessage(error)}`);
  }

  let untrackedFiles: string[] = [];
  try {
    const output = await runGit(root, ["ls-files", "--others", "--exclude-standard", "-z"], options.signal);
    const allUntrackedFiles = output.split("\0").filter(Boolean);
    untrackedFiles = allUntrackedFiles.slice(0, MAX_UNTRACKED_FILES);
    if (allUntrackedFiles.length > MAX_UNTRACKED_FILES) {
      warnings.push(`Untracked file list truncated at ${MAX_UNTRACKED_FILES} files`);
    }
  } catch (error) {
    warnings.push(`Untracked file list unavailable: ${errorMessage(error)}`);
  }

  const changedFiles = [...new Set([...trackedFiles, ...untrackedFiles])].sort();
  const diffParts = trackedDiff.trim() ? [trackedDiff.trimEnd()] : [];
  for (const file of untrackedFiles) {
    try {
      const content = await readUntrackedFile(root, file);
      diffParts.push(formatUntrackedDiff(file, content));
    } catch (error) {
      warnings.push(`Cannot include ${file}: ${errorMessage(error)}`);
    }
  }

  const bounded = boundUtf8(diffParts.join("\n\n"), maxDiffBytes);
  return {
    status: warnings.length > 0 && changedFiles.length === 0 ? "incomplete" : "ready",
    workspace: root,
    changedFiles,
    diff: bounded.text,
    truncated: bounded.truncated,
    fingerprint: createReviewFingerprint(changedFiles, bounded.text, bounded.truncated),
    heuristicFindings: analyzeReviewHeuristics(bounded.text),
    warnings,
  };
}

export async function runProjectChecks(
  workspace: string,
  options: RunProjectChecksOptions = {},
): Promise<CheckRunResult> {
  const root = resolve(workspace);
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_COMMAND_OUTPUT_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const impact = await analyzeChangeImpact(root, {
    ...(options.changedFiles === undefined ? {} : { changedFiles: options.changedFiles }),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const semantic = await analyzeSemanticReview(root, {
    ...(options.changedFiles === undefined ? {} : { changedFiles: options.changedFiles }),
    dependencyEdges: impact.dependencyEdges,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const effectiveImpact = requireFullCheckForSemanticChanges(impact, semantic);
  const selectionFiles = [...new Set([...(options.changedFiles ?? []), ...impact.affectedFiles, ...impact.affectedTests])];
  const testGaps = detectTestGaps(options.changedFiles ?? impact.changedFiles, impact);
  let packageJson: { scripts?: Record<string, unknown> };
  try {
    packageJson = JSON.parse(await readFile(resolve(root, "package.json"), "utf8")) as { scripts?: Record<string, unknown> };
  } catch (error) {
    if (isMissingFile(error)) {
      return {
        status: "not_configured",
        impact: effectiveImpact,
        selectedChecks: [],
        skippedChecks: [],
        checks: [],
        diagnostics: [],
        testGaps,
        semantic,
        warnings: [...effectiveImpact.warnings, ...semantic.warnings, "package.json not found"],
      };
    }
    return {
      status: "incomplete",
      impact: effectiveImpact,
      selectedChecks: [],
      skippedChecks: [],
      checks: [],
      diagnostics: [],
      testGaps,
      semantic,
      warnings: [...effectiveImpact.warnings, ...semantic.warnings, `Cannot read package.json: ${errorMessage(error)}`],
    };
  }

  const scripts = packageJson.scripts ?? {};
  const selection = selectCheckScripts(scripts, selectionFiles, effectiveImpact.fullCheckRequired);
  if (selection.selected.length === 0) {
    return {
      status: "not_configured",
      impact: effectiveImpact,
      selectedChecks: [],
      skippedChecks: selection.candidates,
      checks: [],
      diagnostics: [],
      testGaps,
      semantic,
      warnings: [...effectiveImpact.warnings, ...semantic.warnings, "No supported check scripts found (check, test, build, or scoped test scripts)"],
    };
  }

  const packageManager = await detectPackageManager(root);
  const checks: CheckResult[] = [];
  const diagnostics: CheckDiagnostic[] = [];
  for (const name of selection.selected) {
    const args = packageManager === "npm" ? ["run", name] : [name];
    const command = `${packageManager} ${args.join(" ")}`;
    try {
      const result = await execFile(packageManager, args, {
        cwd: root,
        env: process.env,
        maxBuffer: maxOutputBytes,
        timeout: timeoutMs,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const bounded = boundUtf8(joinOutput(result.stdout, result.stderr), maxOutputBytes);
      checks.push({ name, command, status: "passed", exitCode: 0, output: bounded.text, truncated: bounded.truncated });
    } catch (error) {
      const maybe = error as { code?: unknown; stdout?: unknown; stderr?: unknown; killed?: boolean; signal?: unknown };
      const output = joinOutput(typeof maybe.stdout === "string" ? maybe.stdout : "", typeof maybe.stderr === "string" ? maybe.stderr : "");
      const bounded = boundUtf8(output || errorMessage(error), maxOutputBytes);
      const exitCode = typeof maybe.code === "number" ? maybe.code : undefined;
      const diagnostic = diagnoseCheckFailure(name, bounded.text, maybe);
      diagnostics.push(diagnostic);
      checks.push({ name, command, status: "failed", ...(exitCode === undefined ? {} : { exitCode }), output: bounded.text, truncated: bounded.truncated, diagnostic });
    }
  }

  return {
    status: checks.some((check) => check.status === "failed") ? "failed" : "passed",
    packageManager,
    impact: effectiveImpact,
    selectedChecks: selection.selected,
    skippedChecks: selection.candidates.filter((name) => !selection.selected.includes(name)),
    checks,
    diagnostics,
    testGaps,
    semantic,
    warnings: [...effectiveImpact.warnings, ...semantic.warnings],
  };
}

function requireFullCheckForSemanticChanges(impact: ChangeImpactReport, semantic: SemanticReviewReport): ChangeImpactReport {
  const highRiskChange = semantic.changes.some((change) => change.kind === "signature_changed" || change.kind === "export_removed");
  const uncertainAnalysis = semantic.status === "incomplete" && semantic.changes.length > 0;
  if (!highRiskChange && !uncertainAnalysis) return impact;
  const warnings = [...impact.warnings];
  if (highRiskChange) warnings.push("检测到导出 API 或符号签名变化，需要执行完整检查。");
  if (uncertainAnalysis) warnings.push("语义影响分析不完整，需要执行完整检查并人工确认动态或解析不确定项。");
  return {
    ...impact,
    risk: "high",
    fullCheckRequired: true,
    warnings: [...new Set(warnings)],
  };
}

function detectTestGaps(changedFiles: string[], impact: ChangeImpactReport): ReviewTestGap[] {
  const testFiles = [...new Set([
    ...impact.affectedTests,
    ...changedFiles.filter(isTestFile),
  ])];
  return changedFiles
    .filter(isTestCandidate)
    .filter((file) => !testFiles.some((testFile) => isRelatedTest(file, testFile)))
    .map((file) => ({
      file,
      reason: "未发现与该变更文件直接对应的测试，当前自动检查不能证明其回归行为已覆盖。",
      suggestedTests: [suggestTestPath(file)],
    }));
}

function isTestCandidate(file: string): boolean {
  return /\.(?:[cm]?[jt]sx?)$/u.test(file)
    && !/\.d\.[cm]?ts$/u.test(file)
    && !isTestFile(file);
}

function isTestFile(file: string): boolean {
  return /(?:^|[/\\])(?:test|tests|__tests__)(?:[/\\]|$)/u.test(file)
    || /\.(?:test|spec)\.[^.]+$/u.test(file);
}

function isRelatedTest(sourceFile: string, testFile: string): boolean {
  const sourceName = sourceFile.split(/[\\/]/u).pop()?.split(".")[0]?.toLowerCase();
  if (!sourceName || sourceName.length < 2) return false;
  const testName = testFile.split(/[\\/]/u).pop()?.toLowerCase() ?? "";
  return testName.split(".").includes(sourceName) || testName.includes(`${sourceName}.`);
}

function suggestTestPath(file: string): string {
  const segments = file.split(/[\\/]/u);
  const name = segments.pop() ?? file;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  return [...segments, `${stem}.test${dot > 0 ? name.slice(dot) : ".ts"}`].join("/");
}

function selectCheckScripts(scripts: Record<string, unknown>, changedFiles: string[], fullCheckRequired = false): { selected: string[]; candidates: string[] } {
  const candidates = Object.keys(scripts)
    .filter((name) => (SUPPORTED_CHECKS as readonly string[]).includes(name) || /^test:[^\s:]+(?:[:/._-][^\s:]+)*$/u.test(name))
    .filter((name) => typeof scripts[name] === "string")
    .sort((left, right) => checkOrder(left) - checkOrder(right) || left.localeCompare(right));
  const selected: string[] = [];
  if (candidates.includes("check")) selected.push("check");

  const testCandidates = candidates.filter((name) => name === "test" || name.startsWith("test:"));
  const scopedMatches = fullCheckRequired ? [] : testCandidates.filter((name) => name !== "test" && matchesChangedFiles(name.slice("test:".length), changedFiles));
  if (fullCheckRequired && testCandidates.includes("test")) {
    selected.push("test");
  } else if (scopedMatches.length > 0) {
    selected.push(...scopedMatches);
  } else if (testCandidates.includes("test")) {
    selected.push("test");
  } else {
    selected.push(...testCandidates);
  }
  if (candidates.includes("build")) selected.push("build");
  return { selected: [...new Set(selected)], candidates };
}

function checkOrder(name: string): number {
  if (name === "check") return 0;
  if (name === "test" || name.startsWith("test:")) return 1;
  if (name === "build") return 2;
  return 3;
}

function matchesChangedFiles(scope: string, changedFiles: string[]): boolean {
  const scopeTokens = scope.toLowerCase().split(/[:/._-]+/u).filter((token) => token.length > 1);
  if (scopeTokens.length === 0) return false;
  return changedFiles.some((file) => {
    const normalized = file.toLowerCase();
    const fileTokens = normalized.split(/[/\\._-]+/u).filter((token) => token.length > 1);
    return scopeTokens.every((token) => fileTokens.includes(token) || normalized.includes(`/${token}/`));
  });
}

function diagnoseCheckFailure(
  check: string,
  output: string,
  error: { code?: unknown; killed?: boolean; signal?: unknown },
): CheckDiagnostic {
  const location = extractLocation(output);
  const lower = output.toLowerCase();
  let category: CheckDiagnostic["category"] = "unknown";
  let likelyCause = "检查命令返回了失败结果，具体原因需要结合输出进一步确认。";
  let nextStep = "先查看失败输出和变更范围，再重新运行该检查。";

  if (error.killed || error.signal === "SIGTERM" || lower.includes("timed out") || lower.includes("timeout")) {
    category = "timeout";
    likelyCause = "检查超过了允许的执行时间，可能是测试过慢或进程未能退出。";
    nextStep = "缩小测试范围或检查是否存在未结束的异步任务，再重新运行。";
  } else if (/error\s+TS\d+|TS\d{4}/u.test(output)) {
    category = "type_error";
    likelyCause = "TypeScript 编译或类型检查发现类型不匹配。";
    nextStep = "根据文件和行号修正类型、接口或类型缩小逻辑。";
  } else if (/eslint|stylelint|prettier|lint/u.test(lower)) {
    category = "lint";
    likelyCause = "代码风格或静态规则检查未通过。";
    nextStep = "按 lint 输出修复对应文件，再重新运行检查。";
  } else if (/assertionerror|expected .*received|test failed|test suite failed|\bfail(?:ed|ure)?\b/u.test(lower)) {
    category = "test_failure";
    likelyCause = "测试断言与当前实现结果不一致。";
    nextStep = "先确认是实现回归还是测试预期过期，再修复实现或更新已确认的测试需求。";
  } else if (error.code === "ENOENT" || /command not found|not recognized as an internal/u.test(lower)) {
    category = "command";
    likelyCause = "检查所需的命令或运行环境不可用。";
    nextStep = "确认包管理器、依赖安装和运行环境后再执行检查。";
  } else if (check.startsWith("test")) {
    category = "runtime";
    likelyCause = "测试进程运行时抛出异常或提前退出。";
    nextStep = "根据输出定位异常堆栈，先复现单个失败测试。";
  }

  return {
    check,
    category,
    summary: firstOutputLine(output) || `${check} 执行失败`,
    likelyCause,
    nextStep,
    ...(location ? location : {}),
  };
}

function extractLocation(output: string): { file: string; line: number; column?: number } | undefined {
  const match = output.match(/(?:^|\s|\()([^\s():]+):(\d+)(?::(\d+))?/m);
  if (!match) return undefined;
  const line = Number(match[2]);
  if (!Number.isSafeInteger(line) || line < 1) return undefined;
  const column = match[3] === undefined ? undefined : Number(match[3]);
  const file = match[1]!.replace(/^[`'"]+|[`'"]+$/gu, "");
  return { file, line, ...(column && column > 0 ? { column } : {}) };
}

function firstOutputLine(output: string): string {
  return output.split(/\r?\n/u).map((line) => line.trim()).find(Boolean)?.slice(0, 300) ?? "";
}

function analyzeReviewHeuristics(diff: string): ReviewHeuristicFinding[] {
  const findings: ReviewHeuristicFinding[] = [];
  let file = "";
  let lineNumber = 1;
  const seen = new Set<string>();
  for (const line of diff.split(/\r?\n/u)) {
    const fileHeader = line.match(/^\+\+\+ b\/(.+)$/u);
    if (fileHeader) {
      file = fileHeader[1]!.replace(/[\u0000-\u001F\u007F\r\n]/gu, "?");
      lineNumber = 1;
      continue;
    }
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)/u);
    if (hunk) {
      lineNumber = Number(hunk[1]);
      continue;
    }
    if (!line.startsWith("+") || line.startsWith("+++")) {
      if (!line.startsWith("-") && !line.startsWith("diff ") && !line.startsWith("index ") && file) lineNumber += 1;
      continue;
    }
    const added = line.slice(1);
    addHeuristicFinding(findings, seen, file, lineNumber, added, /(?:api[_-]?key|password|secret|token)\s*[:=]\s*["'][^"'\r\n]{8,}["']/iu, {
      ruleId: "secret-literal",
      severity: "high",
      confidence: "high",
      title: "新增代码疑似包含硬编码凭据",
      reason: "新增行匹配了常见凭据字段和值的形态，可能把密钥或 Token 写入源码。",
      suggestion: "移除字面量，改用 Sakura 独立 auth.json、环境变量或受控凭据来源，并确认该行不是测试占位符。",
    });
    addHeuristicFinding(findings, seen, file, lineNumber, added, /\beval\s*\(/u, {
      ruleId: "eval",
      severity: "high",
      confidence: "high",
      title: "新增代码使用 eval",
      reason: "eval 会执行动态文本，增加代码注入和不可审计行为风险。",
      suggestion: "改用显式解析、白名单映射或安全的结构化 API。",
    });
    addHeuristicFinding(findings, seen, file, lineNumber, added, /:\s*any\b/u, {
      ruleId: "explicit-any",
      severity: "medium",
      confidence: "medium",
      title: "新增代码显式使用 any",
      reason: "any 会绕过部分 TypeScript 类型检查，可能隐藏接口不一致。",
      suggestion: "优先补充具体类型、unknown 加类型收窄，或说明受控边界。",
    });
    addHeuristicFinding(findings, seen, file, lineNumber, added, /\bconsole\.(?:log|debug|trace)\s*\(/u, {
      ruleId: "console-log",
      severity: "low",
      confidence: "medium",
      title: "新增代码包含调试输出",
      reason: "console 输出可能泄露上下文或污染生产日志。",
      suggestion: "确认是否为必要日志；若是，请使用项目既有日志接口并避免输出敏感数据。",
    });
    lineNumber += 1;
  }
  return findings;
}

function addHeuristicFinding(
  findings: ReviewHeuristicFinding[],
  seen: Set<string>,
  file: string,
  line: number,
  source: string,
  pattern: RegExp,
  finding: Omit<ReviewHeuristicFinding, "file" | "line">,
): void {
  if (findings.length >= MAX_HEURISTIC_FINDINGS || !file || !pattern.test(source)) return;
  const key = `${finding.ruleId}\0${file}\0${line}`;
  if (seen.has(key)) return;
  seen.add(key);
  findings.push({ ...finding, file, line });
}

async function hasGitHead(workspace: string, signal?: AbortSignal): Promise<boolean> {
  try {
    await runGit(workspace, ["rev-parse", "--verify", "HEAD"], signal);
    return true;
  } catch {
    return false;
  }
}

async function runGit(workspace: string, args: string[], signal?: AbortSignal): Promise<string> {
  const result = await execFile("git", args, {
    cwd: workspace,
    maxBuffer: DEFAULT_COMMAND_OUTPUT_BYTES * 8,
    ...(signal ? { signal } : {}),
  });
  return result.stdout;
}

async function readUntrackedFile(workspace: string, relativePath: string): Promise<string> {
  const root = await realpath(workspace);
  const candidate = resolve(root, relativePath);
  if (!isWithin(root, candidate)) throw new Error("path escapes workspace");
  const stat = await lstat(candidate);
  if (stat.isSymbolicLink()) throw new Error("symbolic links are not reviewed");
  if (!stat.isFile()) throw new Error("not a regular file");
  if (stat.size > MAX_UNTRACKED_FILE_BYTES) return `[file omitted: exceeds ${MAX_UNTRACKED_FILE_BYTES} byte review limit]`;
  const content = await readFile(candidate);
  if (content.includes(0)) return "[binary file omitted]";
  return content.toString("utf8");
}

function formatUntrackedDiff(relativePath: string, content: string): string {
  const safePath = relativePath.replace(/[\u0000-\u001f\u007f\r\n]/g, "?");
  const body = content.split("\n").map((line) => `+${line}`).join("\n");
  return [`diff --git a/${safePath} b/${safePath}`, "new file mode 100644", "--- /dev/null", `+++ b/${safePath}`, body].join("\n");
}

async function detectPackageManager(workspace: string): Promise<"pnpm" | "npm" | "yarn"> {
  for (const [file, manager] of [["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["package-lock.json", "npm"]] as const) {
    try {
      await lstat(resolve(workspace, file));
      return manager;
    } catch {
      // Try the next lockfile.
    }
  }
  return "npm";
}

function boundUtf8(value: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return { text: value, truncated: false };
  const marker = "\n[output truncated by Sakura]";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(marker, "utf8"));
  let text = value.slice(0, budget);
  while (Buffer.byteLength(text, "utf8") > budget) text = text.slice(0, -1);
  return { text: `${text}${marker}`, truncated: true };
}

function joinOutput(stdout: string, stderr: string): string {
  return [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n");
}

function isWithin(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${sep}`);
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
