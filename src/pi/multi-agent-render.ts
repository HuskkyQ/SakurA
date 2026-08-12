import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import type { SubagentBatchStatus, SubagentResult, SubagentRole, SubagentStatus, SubagentUsage, ModelSelection } from "../sakura/features/multi-agent/types.js";

export interface MultiAgentTaskView {
  taskId: string;
  role: SubagentRole;
  task: string;
  status: SubagentStatus;
  usage?: SubagentUsage;
  selection?: ModelSelection;
  summary?: string;
}

export interface MultiAgentToolDetails {
  batchId?: string;
  status: "running" | SubagentBatchStatus;
  tasks: MultiAgentTaskView[];
  results?: SubagentResult[];
  truncated?: boolean;
}

export function createMultiAgentRenderer(): Pick<ToolDefinition<any, MultiAgentToolDetails>, "renderCall" | "renderResult"> {
  return {
    renderCall(args, theme) {
      const input = args as { tasks?: unknown };
      const tasks = Array.isArray(input.tasks) ? input.tasks : [];
      const rows = tasks.slice(0, 6).map((task: any) => `  ${roleLabel(task.role)}  ${preview(String(task.task ?? ""), 58)}`);
      return new Text(`${theme.fg("toolTitle", theme.bold(`subagents ${tasks.length}`))}${rows.length ? `\n${rows.join("\n")}` : ""}`, 0, 0);
    },
    renderResult(result, { expanded, isPartial }, theme) {
      const details = result.details;
      if (!details) return new Text(textContent(result.content) || "(no subagent result)", 0, 0);
      const completed = details.tasks.filter((task) => terminal(task.status)).length;
      const header = `${isPartial ? "●" : statusIcon(details.status)} subagents  ${completed}/${details.tasks.length} completed`;
      const rows = details.tasks.map((task) => renderTask(task, expanded, theme));
      const truncation = details.truncated ? `\n${theme.fg("warning", "  output truncated")}` : "";
      return new Text(`${theme.fg("toolTitle", theme.bold(header))}\n${rows.join("\n")}${truncation}`, 0, 0);
    },
  };
}

function renderTask(task: MultiAgentTaskView, expanded: boolean, theme: any): string {
  const selection = task.selection
    ? `${task.selection.tier} · ${task.selection.model} · ${task.selection.thinking}`
    : "selecting model";
  const usage = task.usage ? `${formatDuration(task.usage.elapsedMs)}  ${formatTokens(task.usage.tokens)}` : "";
  let row = `  ${taskIcon(task.status)} ${roleLabel(task.role).padEnd(8)} ${preview(task.task, 42)}  ${usage}  ${selection}`.trimEnd();
  if (expanded && task.selection) row += `\n      reason: ${task.selection.reason}`;
  if (expanded && task.summary) row += `\n      ${task.summary}`;
  return task.status === "failed" || task.status === "timeout" ? theme.fg("error", row) : row;
}

function terminal(status: SubagentStatus): boolean { return !["queued", "running"].includes(status); }
function roleLabel(role: unknown): string { return role === "planner" ? "Planner" : role === "reviewer" ? "Reviewer" : "Scout"; }
function taskIcon(status: SubagentStatus): string { return status === "completed" ? "✓" : status === "running" ? "●" : status === "queued" ? "○" : status === "blocked" ? "⊘" : "✗"; }
function statusIcon(status: MultiAgentToolDetails["status"]): string { return status === "completed" ? "✓" : status === "cancelled" ? "⊘" : status === "running" ? "●" : "✗"; }
function preview(value: string, size: number): string { const line = value.replace(/\s+/gu, " ").trim(); return line.length <= size ? line : `${line.slice(0, size - 1)}…`; }
function formatDuration(ms: number): string { return `${Math.max(0, Math.round(ms / 1_000))}s`; }
function formatTokens(tokens: number): string { return tokens >= 1_000 ? `${(tokens / 1_000).toFixed(tokens >= 10_000 ? 0 : 1)}k` : String(tokens); }
function textContent(content: readonly any[]): string { return content.find((entry) => entry?.type === "text")?.text ?? ""; }
