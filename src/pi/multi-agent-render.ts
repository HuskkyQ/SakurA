import type { MessageRenderer, Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";

import type { MultiAgentTaskView, MultiAgentView } from "./multi-agent-progress.js";

export function createMultiAgentRenderer(): Pick<ToolDefinition<any, MultiAgentView>, "renderCall" | "renderResult"> {
  return {
    renderCall(args, theme) {
      const input = args as { tasks?: unknown };
      const tasks = Array.isArray(input.tasks) ? input.tasks : [];
      const rows = tasks.slice(0, 6).map((task: any) => `  ${roleLabel(task.role)} · ${preview(String(task.id ?? "task"), 24)}  ${preview(String(task.task ?? ""), 58)}`);
      return new Text(`${theme.fg("toolTitle", theme.bold(`Subagents ${tasks.length}`))}${rows.length ? `\n${rows.join("\n")}` : ""}`, 0, 0);
    },
    renderResult(result, { expanded }, theme) {
      if (!result.details) return new Text(textContent(result.content) || "(no subagent result)", 0, 0);
      return createMultiAgentComponent(result.details, expanded, theme);
    },
  };
}

export function createMultiAgentMessageRenderer(): MessageRenderer<MultiAgentView> {
  return (message, { expanded }, theme) => message.details
    ? createMultiAgentComponent(message.details, expanded, theme)
    : undefined;
}

export function createMultiAgentComponent(details: MultiAgentView, expanded: boolean, theme: Theme): Component {
  return new MultiAgentCard(details, expanded, theme);
}

export function renderMultiAgentLines(details: MultiAgentView, expanded: boolean, width: number, theme: Theme): string[] {
  const availableWidth = Math.max(1, width);
  const completed = details.tasks.filter((task) => !["queued", "running"].includes(task.status)).length;
  const elapsed = formatClock(Math.max(0, details.updatedAt - details.startedAt));
  const lines: Array<{ text: string; tone?: "error" | "warning" | "muted" | "toolTitle" }> = [{
    text: `${batchIcon(details.status)} Subagents  ${completed}/${details.tasks.length}  ${elapsed}`,
    tone: "toolTitle",
  }];

  for (const task of details.tasks) {
    const action = task.status === "queued" ? task.activity ?? "等待启动"
      : task.status === "running" ? task.activity ?? "正在运行…"
      : task.status === "completed" ? task.summary ?? "已完成"
      : task.reason ?? task.summary ?? statusLabel(task.status);
    const duration = taskDuration(task, details.updatedAt);
    const tone = task.status === "failed" || task.status === "timeout" ? "error"
      : task.status === "blocked" ? "warning"
        : task.status === "cancelled" ? "muted"
          : undefined;
    lines.push({
      text: `  ${taskIcon(task.status)} ${roleLabel(task.role)} · ${task.taskId}  ${action}${duration ? `  ${duration}` : ""}`,
      ...(tone === undefined ? {} : { tone }),
    });
    if (!expanded) continue;
    lines.push({ text: `      task: ${task.task}` });
    if (task.selection) {
      lines.push({ text: `      model: ${task.selection.tier} · ${task.selection.model} · ${task.selection.thinking}` });
      lines.push({ text: `      reason: ${task.selection.reason}`, tone: "muted" });
    }
    if (task.usage) lines.push({ text: `      usage: ${task.usage.turns} turns · ${formatTokens(task.usage.tokens)} tokens · ${formatClock(task.usage.elapsedMs)}`, tone: "muted" });
    if (task.summary) lines.push({ text: `      summary: ${task.summary}` });
    for (const evidence of task.evidence ?? []) {
      lines.push({ text: `      evidence: ${evidence.file}${evidence.symbol ? ` · ${evidence.symbol}` : ""} — ${evidence.reason}` });
    }
  }
  if (details.truncated) lines.push({ text: "  output truncated", tone: "warning" });

  return lines.map(({ text, tone }) => {
    const truncated = truncateToWidth(text, availableWidth);
    return tone ? theme.fg(tone, tone === "toolTitle" ? theme.bold(truncated) : truncated) : truncated;
  });
}

class MultiAgentCard implements Component {
  constructor(
    private readonly details: MultiAgentView,
    private readonly expanded: boolean,
    private readonly theme: Theme,
  ) {}

  render(width: number): string[] {
    return renderMultiAgentLines(this.details, this.expanded, Math.max(1, width), this.theme);
  }

  invalidate(): void {}
}

function batchIcon(status: MultiAgentView["status"]): string {
  return status === "running" ? "●" : status === "completed" ? "✓" : status === "cancelled" ? "⊘" : status === "partial" ? "!" : "✗";
}

function taskIcon(status: MultiAgentTaskView["status"]): string {
  return status === "running" ? "●" : status === "queued" ? "○" : status === "completed" ? "✓" : status === "cancelled" || status === "blocked" ? "⊘" : "✗";
}

function roleLabel(role: unknown): string {
  return role === "planner" ? "Planner" : role === "reviewer" ? "Reviewer" : "Scout";
}

function statusLabel(status: MultiAgentTaskView["status"]): string {
  return status === "blocked" ? "依赖阻塞" : status === "cancelled" ? "已取消" : status === "timeout" ? "已超时" : status === "failed" ? "执行失败" : status === "completed" ? "已完成" : status === "queued" ? "等待启动" : "正在运行…";
}

function formatClock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

function taskDuration(task: MultiAgentTaskView, updatedAt: number): string {
  if (task.usage) return formatClock(task.usage.elapsedMs);
  if (task.startedAt === undefined) return "";
  return formatClock(Math.max(0, (task.finishedAt ?? updatedAt) - task.startedAt));
}

function formatTokens(tokens: number): string {
  return tokens >= 1_000 ? `${(tokens / 1_000).toFixed(tokens >= 10_000 ? 0 : 1)}k` : String(tokens);
}

function preview(value: string, size: number): string {
  const line = value.replace(/\s+/gu, " ").trim();
  return line.length <= size ? line : `${line.slice(0, size - 1)}…`;
}

function textContent(content: readonly any[]): string {
  return content.find((entry) => entry?.type === "text")?.text ?? "";
}
