import { basename, isAbsolute, relative, resolve, sep } from "node:path";

import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";

import { sanitizeText } from "../sakura/workflow/state/index.js";

const TOOL_LABELS: Record<string, string> = {
  read: "读取",
  grep: "搜索",
  find: "查找",
  ls: "查看",
  inspect_project: "分析项目结构",
  inspect_symbols: "分析符号",
};

export function describeSubagentActivity(event: AgentSessionEvent, workspace: string): string | undefined {
  if (event.type === "message_update" && event.message.role === "assistant") return "正在分析…";
  if (event.type === "message_end" && event.message.role === "assistant") return "正在整理结果…";
  if (event.type === "auto_retry_start") return `正在重试 ${event.attempt}/${event.maxAttempts}`;
  if (event.type === "tool_execution_end") return `已完成${TOOL_LABELS[event.toolName] ?? bounded(event.toolName, 32)}`;
  if (event.type !== "tool_execution_start") return undefined;

  const args = isRecord(event.args) ? event.args : {};
  if (event.toolName === "read") return `正在读取 ${safePath(args.path, workspace)}`;
  if (event.toolName === "grep") return `正在搜索 ${bounded(args.pattern, 60)}`;
  if (event.toolName === "find") return `正在查找 ${bounded(args.pattern, 60)}`;
  if (event.toolName === "ls") return `正在查看 ${safePath(args.path ?? ".", workspace)}`;
  if (event.toolName === "inspect_project") return "正在分析项目结构";
  if (event.toolName === "inspect_symbols") return "正在分析符号";
  return `正在使用 ${bounded(event.toolName, 32)}`;
}

function safePath(value: unknown, workspace: string): string {
  if (typeof value !== "string" || value.trim().length === 0) return ".";
  const absolute = isAbsolute(value) ? resolve(value) : resolve(workspace, value);
  const candidate = relative(resolve(workspace), absolute);
  if (candidate === "" || candidate === ".") return ".";
  if (candidate === ".." || candidate.startsWith(`..${sep}`) || isAbsolute(candidate)) return bounded(basename(absolute), 80);
  return bounded(candidate, 120);
}

function bounded(value: unknown, maximum: number): string {
  const sanitized = sanitizeText(typeof value === "string" ? value : "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "")
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const fallback = sanitized || "未知目标";
  return fallback.length <= maximum ? fallback : `${fallback.slice(0, maximum - 1)}…`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
