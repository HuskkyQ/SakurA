import type { Model } from "@earendil-works/pi-ai";
import type { Api } from "@earendil-works/pi-ai";
import type { SessionStats } from "@earendil-works/pi-coding-agent";

export interface SakuraUsageController {
  getSessionStats(): SessionStats;
}

export function formatSakuraUsage(
  stats: SessionStats,
  currentModel?: Pick<Model<Api>, "provider" | "id">,
): string {
  const context = stats.contextUsage;
  const contextLine = context && context.tokens !== null && context.contextWindow > 0
    ? `上下文：${formatInteger(context.tokens)} / ${formatInteger(context.contextWindow)} tokens${context.percent === null ? "" : `（${formatPercent(context.percent)}%）`}`
    : "上下文：暂无数据";
  const modelLine = currentModel ? `当前模型：${currentModel.provider}/${currentModel.id}` : "当前模型：未选择";
  return [
    modelLine,
    `消息：用户 ${formatInteger(stats.userMessages)}；助手 ${formatInteger(stats.assistantMessages)}；工具调用 ${formatInteger(stats.toolCalls)}`,
    `Token：输入 ${formatInteger(stats.tokens.input)}；输出 ${formatInteger(stats.tokens.output)}；缓存读取 ${formatInteger(stats.tokens.cacheRead)}；缓存写入 ${formatInteger(stats.tokens.cacheWrite)}；合计 ${formatInteger(stats.tokens.total)}`,
    `费用：$${formatCost(stats.cost)}`,
    contextLine,
  ].join("\n");
}

function formatInteger(value: number): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(Number.isFinite(value) ? value : 0);
}

function formatCost(value: number): string {
  return (Number.isFinite(value) ? value : 0).toFixed(6);
}

function formatPercent(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0+$/u, "").replace(/\.$/u, "");
}
