import type { MessageRenderer, Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";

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
  const lines: RenderLine[] = [{
    text: `${batchIcon(details.status)} Subagents  ${completed}/${details.tasks.length}  ${elapsed}`,
    tone: "toolTitle",
    compact: true,
  }];

  for (const task of details.tasks) {
    const duration = taskDuration(task, details.updatedAt);
    const terminal = !["queued", "running"].includes(task.status);
    const tone = taskTone(task.status);

    if (!terminal) {
      const activity = task.status === "queued" ? task.activity ?? "等待启动" : task.activity ?? "正在运行…";
      const renderedActivity = task.status === "running" && task.activityPulse && activity.length > 0
        ? theme.fg("accent", theme.bold(activity))
        : activity;
      lines.push({
        text: `  ${taskIcon(task.status)} ${roleLabel(task.role)} · ${task.taskId}  ${renderedActivity}${duration ? `  ${duration}` : ""}`,
        compact: true,
      });
    } else {
      lines.push({
        text: `  ${taskIcon(task.status)} ${roleLabel(task.role)} · ${task.taskId}  ${statusLabel(task.status)}${duration ? `  ${duration}` : ""}`,
        ...(tone === undefined ? {} : { tone }),
        compact: true,
      });
      const value = task.status === "completed"
        ? task.summary ?? "已完成"
        : task.reason ?? task.summary ?? statusLabel(task.status);
      pushWrappedField(lines, task.status === "completed" ? "    结果：" : "    原因：", value, availableWidth, tone);
    }

    if (expanded) {
      pushWrappedField(lines, "      task: ", task.task, availableWidth);
      if (task.selection) {
        pushWrappedField(lines, "      model: ", `${task.selection.tier} · ${task.selection.model} · ${task.selection.thinking}`, availableWidth);
        pushWrappedField(lines, "      reason: ", task.selection.reason, availableWidth, "muted");
      }
      if (task.usage) {
        pushWrappedField(lines, "      usage: ", `${task.usage.turns} turns · ${formatTokens(task.usage.tokens)} tokens · ${formatClock(task.usage.elapsedMs)}`, availableWidth, "muted");
      }
      for (const evidence of task.evidence ?? []) {
        pushWrappedField(lines, "      evidence: ", `${evidence.file}${evidence.symbol ? ` · ${evidence.symbol}` : ""} — ${evidence.reason}`, availableWidth);
      }
    }
  }
  if (details.truncated) lines.push({ text: "  output truncated", tone: "warning", compact: true });

  return lines.map(({ text, tone, compact }) => {
    const visible = compact ? truncateToWidth(text, availableWidth) : text;
    return tone ? theme.fg(tone, tone === "toolTitle" ? theme.bold(visible) : visible) : visible;
  });
}

type LineTone = "success" | "error" | "warning" | "muted" | "toolTitle";
type RenderLine = { text: string; tone?: LineTone; compact?: boolean };

function pushWrappedField(lines: RenderLine[], prefix: string, value: string, width: number, tone?: LineTone): void {
  const prefixWidth = visibleWidth(prefix);
  if (prefixWidth >= width) {
    for (const text of wrapTextWithAnsi(`${prefix.trimStart()}${value}`, width)) {
      if (text.length === 0) continue;
      lines.push({
        text: visibleWidth(text) <= width ? text : truncateToWidth(text, width),
        ...(tone === undefined ? {} : { tone }),
      });
    }
    return;
  }

  const chunks = wrapTextWithAnsi(value, Math.max(1, width - prefixWidth));
  const continuation = " ".repeat(prefixWidth);
  for (const [index, chunk] of chunks.entries()) {
    lines.push({
      text: `${index === 0 ? prefix : continuation}${chunk}`,
      ...(tone === undefined ? {} : { tone }),
    });
  }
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

function taskTone(status: MultiAgentTaskView["status"]): LineTone | undefined {
  return status === "completed" ? "success"
    : status === "failed" || status === "timeout" ? "error"
      : status === "blocked" ? "warning"
        : status === "cancelled" ? "muted"
          : undefined;
}

function statusLabel(status: MultiAgentTaskView["status"]): string {
  return status === "blocked" ? "依赖阻塞" : status === "cancelled" ? "已取消" : status === "timeout" ? "已超时" : status === "failed" ? "执行失败" : status === "completed" ? "已完成" : status === "queued" ? "等待启动" : "正在运行…";
}

function formatClock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}

function taskDuration(task: MultiAgentTaskView, updatedAt: number): string {
  if (task.status === "running" && task.startedAt !== undefined) {
    return formatClock(Math.max(0, updatedAt - task.startedAt));
  }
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
