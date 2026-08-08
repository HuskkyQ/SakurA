import { lstat, opendir, readFile, realpath } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { extname, relative, resolve, sep } from "node:path";

import { sanitizeText } from "../../workflow/state/index.js";

const DEFAULT_MAX_RESULTS = 20;
const DEFAULT_MAX_SESSIONS = 100;
const DEFAULT_MAX_BYTES_PER_SESSION = 2 * 1024 * 1024;
const DEFAULT_MAX_MESSAGES = 100;

export interface SakuraSessionHistoryOptions {
  query?: string;
  maxResults?: number;
  maxSessions?: number;
  maxBytesPerSession?: number;
  signal?: AbortSignal;
}

export interface SakuraSessionHistoryResult {
  status: "ready" | "not_available" | "incomplete";
  workspace: string;
  sessionDirectory: string;
  results: SakuraSessionSearchResult[];
  sessionsScanned: number;
  warnings: string[];
}

export interface SakuraSessionSearchResult {
  sessionId: string;
  file: string;
  name?: string;
  createdAt: string;
  modifiedAt: string;
  messageCount: number;
  excerpt: string;
}

export interface SakuraSessionTimelineMessage {
  role: "user" | "assistant";
  timestamp: string;
  text: string;
}

export interface SakuraSessionTimelineResult {
  status: "ready" | "not_available" | "incomplete";
  workspace: string;
  sessionDirectory: string;
  sessionId: string;
  file?: string;
  name?: string;
  createdAt?: string;
  modifiedAt?: string;
  messageCount: number;
  messages: SakuraSessionTimelineMessage[];
  warnings: string[];
}

export interface SakuraSessionHistoryController {
  search(query?: string, maxResults?: number): Promise<SakuraSessionHistoryResult>;
  read?(sessionId: string, maxMessages?: number): Promise<SakuraSessionTimelineResult>;
}

export interface SakuraSessionTimelineOptions {
  maxMessages?: number;
  maxSessions?: number;
  maxBytesPerSession?: number;
  signal?: AbortSignal;
}

export async function indexSakuraSessionHistory(
  workspace: string,
  sessionDirectory: string,
  options: SakuraSessionHistoryOptions = {},
): Promise<SakuraSessionHistoryResult> {
  const maxResults = validateLimit(options.maxResults, DEFAULT_MAX_RESULTS, "maxResults");
  const maxSessions = validateLimit(options.maxSessions, DEFAULT_MAX_SESSIONS, "maxSessions");
  const maxBytesPerSession = validateLimit(options.maxBytesPerSession, DEFAULT_MAX_BYTES_PER_SESSION, "maxBytesPerSession");
  const query = options.query?.trim().toLocaleLowerCase() ?? "";
  if (!sessionDirectory.trim()) {
    return {
      status: "not_available",
      workspace: resolve(workspace),
      sessionDirectory: "",
      results: [],
      sessionsScanned: 0,
      warnings: ["Sakura 会话目录未配置，当前会话不可查询。"],
    };
  }
  let workspacePath: string;
  try {
    workspacePath = await canonicalPath(workspace);
  } catch (error) {
    return {
      status: "not_available",
      workspace: resolve(workspace),
      sessionDirectory: resolve(sessionDirectory),
      results: [],
      sessionsScanned: 0,
      warnings: [`Sakura 工作区不可用：${errorMessage(error)}`],
    };
  }
  let sessionRoot: string;
  try {
    sessionRoot = await realpath(resolve(sessionDirectory));
  } catch (error) {
    return {
      status: "not_available",
      workspace: workspacePath,
      sessionDirectory: resolve(sessionDirectory),
      results: [],
      sessionsScanned: 0,
      warnings: [`Sakura 会话目录不可用：${errorMessage(error)}`],
    };
  }

  const warnings = new Set<string>();
  let entries: Dirent[];
  try {
    entries = await readSessionEntries(sessionRoot, options.signal);
  } catch (error) {
    return {
      status: "not_available",
      workspace: workspacePath,
      sessionDirectory: sessionRoot,
      results: [],
      sessionsScanned: 0,
      warnings: [`Sakura 会话目录读取失败：${errorMessage(error)}`],
    };
  }
  const sessionFiles = entries.filter((entry) => entry.isFile() && extname(entry.name) === ".jsonl");
  if (sessionFiles.length > maxSessions) warnings.add(`会话文件最多扫描 ${maxSessions} 个，已跳过其余文件。`);
  const results: SakuraSessionSearchResult[] = [];
  let sessionsScanned = 0;
  for (const entry of sessionFiles.slice(0, maxSessions)) {
    throwIfAborted(options.signal);
    const filePath = resolve(sessionRoot, entry.name);
    let stats;
    try {
      stats = await lstat(filePath);
    } catch (error) {
      warnings.add(`会话文件不可读取：${entry.name}`);
      continue;
    }
    if (!stats.isFile() || stats.size > maxBytesPerSession) {
      warnings.add(`已跳过受限会话文件：${entry.name}`);
      continue;
    }
    let content: string;
    try {
      content = await readFile(filePath, "utf8");
    } catch {
      warnings.add(`会话文件读取失败：${entry.name}`);
      continue;
    }
    const parsed = parseSessionFile(content, entry.name, warnings);
    if (!parsed) continue;
    let sessionCwd: string;
    try {
      sessionCwd = await realpath(resolve(parsed.cwd));
    } catch {
      continue;
    }
    if (sessionCwd !== workspacePath) continue;
    sessionsScanned += 1;
    const searchable = parsed.messages.join("\n");
    if (query && !searchable.toLocaleLowerCase().includes(query)) continue;
    const matchText = query ? findMatchingText(parsed.messages, query) : parsed.messages[0] ?? "(无文本消息)";
    results.push({
      sessionId: parsed.id,
      file: relative(sessionRoot, filePath).split(sep).join("/"),
      ...(parsed.name ? { name: sanitizeText(parsed.name) } : {}),
      createdAt: parsed.createdAt,
      modifiedAt: parsed.modifiedAt,
      messageCount: parsed.messageCount,
      excerpt: sanitizeExcerpt(matchText, query),
    });
    if (results.length >= maxResults) break;
  }
  results.sort((left, right) => right.modifiedAt.localeCompare(left.modifiedAt) || left.file.localeCompare(right.file));
  return {
    status: warnings.size > 0 ? "incomplete" : "ready",
    workspace: workspacePath,
    sessionDirectory: sessionRoot,
    results,
    sessionsScanned,
    warnings: [...warnings].sort(compareCodePoints),
  };
}

export async function readSakuraSessionHistory(
  workspace: string,
  sessionDirectory: string,
  sessionId: string,
  options: SakuraSessionTimelineOptions = {},
): Promise<SakuraSessionTimelineResult> {
  const maxMessages = validateLimit(options.maxMessages, DEFAULT_MAX_MESSAGES, "maxMessages");
  const maxSessions = validateLimit(options.maxSessions, DEFAULT_MAX_SESSIONS, "maxSessions");
  const maxBytesPerSession = validateLimit(options.maxBytesPerSession, DEFAULT_MAX_BYTES_PER_SESSION, "maxBytesPerSession");
  const normalizedSessionId = normalizeSessionId(sessionId);
  if (!sessionDirectory.trim()) {
    return unavailableTimeline(workspace, "", normalizedSessionId, "Sakura 会话目录未配置，当前会话不可读取。");
  }

  let workspacePath: string;
  try {
    workspacePath = await canonicalPath(workspace);
  } catch (error) {
    return unavailableTimeline(workspace, resolve(sessionDirectory), normalizedSessionId, `Sakura 工作区不可用：${errorMessage(error)}`);
  }
  let sessionRoot: string;
  try {
    sessionRoot = await realpath(resolve(sessionDirectory));
  } catch (error) {
    return unavailableTimeline(workspacePath, resolve(sessionDirectory), normalizedSessionId, `Sakura 会话目录不可用：${errorMessage(error)}`);
  }

  const warnings = new Set<string>();
  let entries: Dirent[];
  try {
    entries = await readSessionEntries(sessionRoot, options.signal);
  } catch (error) {
    return unavailableTimeline(workspacePath, sessionRoot, normalizedSessionId, `Sakura 会话目录读取失败：${errorMessage(error)}`);
  }
  const sessionFiles = entries.filter((entry) => entry.isFile() && extname(entry.name) === ".jsonl");
  for (const entry of sessionFiles.slice(0, maxSessions)) {
    throwIfAborted(options.signal);
    const filePath = resolve(sessionRoot, entry.name);
    let stats;
    try {
      stats = await lstat(filePath);
    } catch {
      warnings.add(`会话文件不可读取：${entry.name}`);
      continue;
    }
    if (!stats.isFile() || stats.size > maxBytesPerSession) {
      warnings.add(`已跳过受限会话文件：${entry.name}`);
      continue;
    }
    let content: string;
    try {
      content = await readFile(filePath, "utf8");
    } catch {
      warnings.add(`会话文件读取失败：${entry.name}`);
      continue;
    }
    const parsed = parseSessionFile(content, entry.name, warnings);
    if (!parsed) continue;
    let sessionCwd: string;
    try {
      sessionCwd = await realpath(resolve(parsed.cwd));
    } catch {
      continue;
    }
    if (sessionCwd !== workspacePath || parsed.id !== normalizedSessionId) continue;
    return {
      status: warnings.size > 0 ? "incomplete" : "ready",
      workspace: workspacePath,
      sessionDirectory: sessionRoot,
      sessionId: parsed.id,
      file: relative(sessionRoot, filePath).split(sep).join("/"),
      ...(parsed.name ? { name: sanitizeText(parsed.name) } : {}),
      createdAt: parsed.createdAt,
      modifiedAt: parsed.modifiedAt,
      messageCount: parsed.messageCount,
      messages: parsed.timeline.slice(0, maxMessages).map((message) => ({
        ...message,
        text: sanitizeTimelineText(message.text),
      })),
      warnings: [...warnings].sort(compareCodePoints),
    };
  }
  if (sessionFiles.length > maxSessions) warnings.add(`会话文件最多扫描 ${maxSessions} 个，未必包含目标会话。`);
  warnings.add(`未找到当前工作区会话：${normalizedSessionId}`);
  return {
    status: warnings.size > 1 ? "incomplete" : "not_available",
    workspace: workspacePath,
    sessionDirectory: sessionRoot,
    sessionId: normalizedSessionId,
    messageCount: 0,
    messages: [],
    warnings: [...warnings].sort(compareCodePoints),
  };
}

export function renderSakuraSessionHistory(result: SakuraSessionHistoryResult): string {
  const lines = [
    "Sakura 持久化会话查询",
    `状态：${result.status}`,
    "当前工作区会话：<workspace>",
    `扫描会话：${result.sessionsScanned}`,
    `警告：${result.warnings.map(sanitizeText).join("；") || "无"}`,
    "结果：",
  ];
  if (result.results.length === 0) lines.push("无匹配会话");
  else {
    for (const session of result.results) {
      lines.push(`- ${session.sessionId}｜${session.name ?? "未命名"}｜消息 ${session.messageCount}｜${session.file}`);
      lines.push(`  ${session.excerpt}`);
    }
  }
  return lines.join("\n");
}

export function renderSakuraSessionTimeline(result: SakuraSessionTimelineResult): string {
  const lines = [
    "Sakura 持久化会话时间线",
    `状态：${result.status}`,
    "当前工作区：<workspace>",
    `会话：${result.sessionId}${result.file ? `｜${result.file}` : ""}`,
    `消息：${result.messageCount}（已返回 ${result.messages.length} 条）`,
    `警告：${result.warnings.map(sanitizeText).join("；") || "无"}`,
  ];
  if (result.messages.length === 0) lines.push("无可展示的文本消息");
  else {
    lines.push("时间线：");
    for (const message of result.messages) {
      lines.push(`- [${message.timestamp}] ${message.role === "user" ? "用户" : "助手"}：${message.text}`);
    }
  }
  return lines.join("\n");
}

interface ParsedSession {
  id: string;
  cwd: string;
  name?: string;
  createdAt: string;
  modifiedAt: string;
  messageCount: number;
  messages: string[];
  timeline: SakuraSessionTimelineMessage[];
}

async function readSessionEntries(directory: string, signal?: AbortSignal): Promise<Dirent[]> {
  const handle = await opendir(directory);
  const entries: Dirent[] = [];
  for await (const entry of handle) {
    throwIfAborted(signal);
    if (entry.isSymbolicLink()) continue;
    entries.push(entry);
  }
  return entries.sort((left, right) => right.name.localeCompare(left.name));
}

function parseSessionFile(content: string, fileName: string, warnings: Set<string>): ParsedSession | undefined {
  let header: Record<string, unknown> | undefined;
  let name: string | undefined;
  let messageCount = 0;
  const messages: string[] = [];
  const timeline: SakuraSessionTimelineMessage[] = [];
  let modifiedAt = "";
  for (const [index, line] of content.split(/\r?\n/u).entries()) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line) as unknown;
    } catch {
      warnings.add(`会话文件包含无法解析的记录：${fileName}:${index + 1}`);
      continue;
    }
    if (!isRecord(value)) continue;
    if (!header) {
      if (value.type !== "session" || typeof value.id !== "string" || typeof value.cwd !== "string" || typeof value.timestamp !== "string") {
        warnings.add(`会话文件缺少有效头部：${fileName}`);
        return undefined;
      }
      header = value;
      modifiedAt = value.timestamp;
      continue;
    }
    if (typeof value.timestamp === "string" && value.timestamp > modifiedAt) modifiedAt = value.timestamp;
    if (value.type === "session_info" && typeof value.name === "string") name = value.name;
    if (value.type !== "message" || !isRecord(value.message)) continue;
    const role = value.message.role;
    if (role !== "user" && role !== "assistant") continue;
    messageCount += 1;
    const text = messageText(value.message.content);
    if (text) {
      messages.push(text);
      timeline.push({
        role,
        timestamp: typeof value.timestamp === "string" ? value.timestamp : header.timestamp as string,
        text,
      });
    }
  }
  if (!header) {
    warnings.add(`会话文件为空：${fileName}`);
    return undefined;
  }
  return {
    id: header.id as string,
    cwd: header.cwd as string,
    ...(name ? { name } : {}),
    createdAt: header.timestamp as string,
    modifiedAt: modifiedAt || header.timestamp as string,
    messageCount,
    messages,
    timeline,
  };
}

function messageText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.filter(isRecord).filter((block) => block.type === "text" && typeof block.text === "string").map((block) => block.text as string).join(" ");
}

function findMatchingText(messages: string[], query: string): string {
  return messages.find((message) => message.toLocaleLowerCase().includes(query)) ?? messages[0] ?? "(无文本消息)";
}

function sanitizeExcerpt(value: string, query: string): string {
  const sanitized = sanitizeText(value).replace(/[\r\n\t]+/gu, " ").replace(/\s{2,}/gu, " ").trim();
  if (!query) return sanitized.slice(0, 320);
  const index = sanitized.toLocaleLowerCase().indexOf(query);
  if (index < 0) return sanitized.slice(0, 320);
  const start = Math.max(0, index - 100);
  return `${start > 0 ? "…" : ""}${sanitized.slice(start, start + 320)}${start + 320 < sanitized.length ? "…" : ""}`;
}

function sanitizeTimelineText(value: string): string {
  const sanitized = sanitizeText(value).replace(/\r/gu, "").trim();
  return sanitized.length > 4_000 ? `${sanitized.slice(0, 4_000)}…` : sanitized;
}

function normalizeSessionId(value: unknown): string {
  if (typeof value !== "string") throw new Error("会话 ID 必须是字符串");
  const sessionId = value.trim();
  if (!sessionId || sessionId.length > 200 || /[\\/\u0000-\u001f\u007f]/u.test(sessionId) || sessionId === "." || sessionId === "..") {
    throw new Error("会话 ID 无效或超出安全范围");
  }
  return sessionId;
}

function unavailableTimeline(workspace: string, sessionDirectory: string, sessionId: string, warning: string): SakuraSessionTimelineResult {
  return {
    status: "not_available",
    workspace: resolve(workspace),
    sessionDirectory,
    sessionId,
    messageCount: 0,
    messages: [],
    warnings: [warning],
  };
}

async function canonicalPath(path: string): Promise<string> {
  return realpath(resolve(path));
}

function validateLimit(value: number | undefined, fallback: number, name: string): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 0) throw new RangeError(`${name} must be a finite non-negative integer`);
  return result;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const error = new Error("Session history search aborted");
  error.name = "AbortError";
  throw error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
