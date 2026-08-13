import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import { collectReviewSnapshot } from "../sakura/features/review/service.js";
import type { SubagentRole, SubagentThinkingLevel, SubagentTier } from "../sakura/features/multi-agent/types.js";
import { sanitizeText } from "../sakura/workflow/state/index.js";
import { createMultiAgentComponent, createMultiAgentMessageRenderer } from "./multi-agent-render.js";
import { createMultiAgentProgress } from "./multi-agent-progress.js";
import type { SakuraPiExtensionContext } from "./types.js";

const ROLES = new Set<SubagentRole>(["scout", "planner", "reviewer"]);
const TIERS = new Set<SubagentTier>(["light", "standard", "deep"]);
const THINKING_LEVELS = new Set<SubagentThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export interface ParsedSubagentCommand {
  role: SubagentRole;
  task: string;
  override: { tier?: SubagentTier; model?: string; thinking?: SubagentThinkingLevel };
}

export function parseSubagentCommand(input: string): ParsedSubagentCommand {
  const tokens = tokenizeArguments(input);
  const role = tokens.shift();
  if (!role || !ROLES.has(role as SubagentRole)) throw new Error("用法：/subagent <scout|planner|reviewer> <task> [--tier ... --model ... --thinking ...]");
  const task: string[] = [];
  const override: ParsedSubagentCommand["override"] = {};
  let parseOptions = true;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (parseOptions && token === "--") {
      parseOptions = false;
      continue;
    }
    if (!parseOptions || !token.startsWith("--")) {
      task.push(token);
      continue;
    }
    if (token !== "--tier" && token !== "--model" && token !== "--thinking") throw new Error(`未知参数：${token}`);
    const value = tokens[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${token} 缺少值`);
    index += 1;
    if (token === "--tier") {
      if (!TIERS.has(value as SubagentTier)) throw new Error(`无效 tier：${value}`);
      override.tier = value as SubagentTier;
    } else if (token === "--thinking") {
      if (!THINKING_LEVELS.has(value as SubagentThinkingLevel)) throw new Error(`无效 thinking：${value}`);
      override.thinking = value as SubagentThinkingLevel;
    } else {
      override.model = value;
    }
  }
  const taskText = task.join(" ").trim();
  if (!taskText) throw new Error("子 Agent 任务不能为空");
  return { role: role as SubagentRole, task: taskText, override };
}

export function registerMultiAgentCommands(pi: ExtensionAPI, context: SakuraPiExtensionContext): void {
  if (!context.multiAgent || !context.options.multiAgentConfig) return;
  pi.registerMessageRenderer("sakura-subagent-result", createMultiAgentMessageRenderer());

  pi.registerCommand("subagent", {
    description: "Run one read-only Scout, Planner, or Reviewer",
    handler: async (args, ctx) => {
      try {
        if (!ctx.isIdle()) throw new Error("主 Agent 仍在运行，请等待结束后再启动手动子 Agent");
        const parsed = parseSubagentCommand(args);
        const currentModel = modelReference(ctx);
        const thinking = asThinking(ctx.thinkingLevel);
        if (!currentModel || !thinking) throw new Error("请先选择主 Agent 模型和推理等级");
        const snapshot = parsed.role === "reviewer" ? await collectReviewSnapshot(context.workspacePath) : undefined;
        const task = { id: `${parsed.role}-manual`, role: parsed.role, task: parsed.task, dependsOn: [] };
        let widgetKey: string | undefined;
        let cancellationRequested = false;
        const progress = createMultiAgentProgress([task], (details) => {
          if (!widgetKey) return;
          ctx.ui.setWidget(widgetKey, (_tui, theme) => createMultiAgentComponent(details, false, theme), { placement: "aboveEditor" });
        });
        const stopInput = ctx.ui.onTerminalInput((data) => {
          if (data !== "\u001b") return undefined;
          if (!cancellationRequested) {
            cancellationRequested = true;
            void context.multiAgent!.cancelActiveBatch("用户取消子 Agent 批次").catch((error) => {
              ctx.ui.notify(`子 Agent 批次取消失败：${sanitizeText(errorMessage(error))}`, "error");
            });
          }
          return { consume: true };
        });
        try {
          const run = context.multiAgent!.run({
            source: "manual",
            request: { tasks: [task] },
            gate: {
              stage: context.coordinator.snapshot.stage,
              hasDiff: snapshot?.status === "ready" && snapshot.changedFiles.length > 0,
              cancelled: false,
            },
            ...(snapshot === undefined ? {} : { diffSnapshot: snapshot.diff }),
            ...(Object.keys(parsed.override).length === 0 ? {} : { userOverride: parsed.override }),
            modelContext: {
              parentModel: currentModel,
              parentThinking: thinking,
              availableModels: ctx.modelRegistry.getAvailable().map((model) => ({ reference: `${model.provider}/${model.id}` })),
            },
            onEvent: progress.onEvent,
          });
          widgetKey = `sakura-subagents:${context.multiAgent!.activeBatchId ?? task.id}`;
          progress.publishNow();
          const result = await run;
          const details = progress.finish(result);
          pi.sendMessage({
            customType: "sakura-subagent-result",
            content: JSON.stringify(result),
            display: true,
            details,
          }, { deliverAs: "nextTurn", triggerTurn: false });
          ctx.ui.notify(`子 Agent 已结束：${result.batchId}（${result.status}）`, "info");
        } catch (error) {
          const reason = sanitizeText(errorMessage(error));
          const details = progress.fail(reason);
          pi.sendMessage({
            customType: "sakura-subagent-result",
            content: `Subagent execution failed: ${reason}`,
            display: true,
            details,
          }, { deliverAs: "nextTurn", triggerTurn: false });
          throw error;
        } finally {
          stopInput();
          progress.dispose();
          if (widgetKey) ctx.ui.setWidget(widgetKey, undefined, { placement: "aboveEditor" });
        }
      } catch (error) {
        ctx.ui.notify(`子 Agent 执行失败：${sanitizeText(errorMessage(error))}`, "error");
      }
    },
  });

  pi.registerCommand("sakura-agents", {
    description: "Inspect and configure Sakura multi-agent",
    handler: async (args, ctx) => {
      try {
        await handleAgentsCommand(tokenizeArguments(args), context, ctx);
      } catch (error) {
        ctx.ui.notify(`Sakura Multi-Agent：${sanitizeText(errorMessage(error))}`, "error");
      }
    },
  });
}

async function handleAgentsCommand(tokens: string[], context: SakuraPiExtensionContext, ctx: ExtensionCommandContext): Promise<void> {
  const command = tokens.shift() ?? "status";
  const controller = context.options.multiAgentConfig!;
  if (command === "status") {
    if (tokens.length > 0) throw new Error("status 不接受额外参数");
    const config = controller.getConfig();
    const lease = context.coordinator.snapshot.multiAgentLease;
    const mappings = (["scout", "planner", "reviewer"] as const).flatMap((role) => {
      const roleConfig = config.roles[role];
      return [
        `${role}：默认 ${roleConfig.defaultTier}`,
        ...(["light", "standard", "deep"] as const).map((tier) => {
          const mapping = roleConfig.tiers[tier];
          return `  ${tier}：${mapping ? `${mapping.model} / ${mapping.thinking}` : "继承主模型"}`;
        }),
      ];
    });
    ctx.ui.notify([
      `状态：${config.enabled ? "已开启" : "已关闭"}`,
      `限制：并发 ${config.limits.concurrency}；任务 ${config.limits.maxTasks}；批次 ${config.limits.batchTimeoutMs}ms`,
      `活动批次：${context.multiAgent?.activeBatchId ?? "无"}`,
      `Lease：${lease ? `${lease.batchId}（${lease.status}）` : "无"}`,
      ...(controller.getError() ? [`配置错误：${controller.getError()}`] : []),
      ...mappings,
    ].join("\n"), "info");
    return;
  }
  if (command === "on") {
    requireNoArguments(command, tokens);
    await controller.setEnabled(true);
    ctx.ui.notify("Sakura Multi-Agent 已开启。", "info");
    return;
  }
  if (command === "off") {
    requireNoArguments(command, tokens);
    await context.multiAgent!.cancelActiveBatch("Multi-Agent 已关闭");
    await controller.setEnabled(false);
    ctx.ui.notify("Sakura Multi-Agent 已关闭。", "info");
    return;
  }
  if (command === "set") {
    const [role, tier, model, thinking, ...rest] = tokens;
    if (rest.length > 0 || !role || !tier || !model || !thinking) throw new Error("用法：/sakura-agents set <role> <tier> <provider/model> <thinking>");
    if (!ROLES.has(role as SubagentRole)) throw new Error(`无效 role：${role}`);
    if (!TIERS.has(tier as SubagentTier)) throw new Error(`无效 tier：${tier}`);
    if (!THINKING_LEVELS.has(thinking as SubagentThinkingLevel)) throw new Error(`无效 thinking：${thinking}`);
    if (!ctx.modelRegistry.getAvailable().some((candidate) => `${candidate.provider}/${candidate.id}` === model)) throw new Error(`模型不可用：${model}`);
    await controller.setTier(role as SubagentRole, tier as SubagentTier, { model, thinking: thinking as SubagentThinkingLevel });
    ctx.ui.notify(`已设置 ${role}/${tier}：${model} / ${thinking}`, "info");
    return;
  }
  if (command === "clear") {
    const [role, tier, ...rest] = tokens;
    if (rest.length > 0 || !role || !tier) throw new Error("用法：/sakura-agents clear <role> <tier>");
    if (!ROLES.has(role as SubagentRole)) throw new Error(`无效 role：${role}`);
    if (!TIERS.has(tier as SubagentTier)) throw new Error(`无效 tier：${tier}`);
    await controller.clearTier(role as SubagentRole, tier as SubagentTier);
    ctx.ui.notify(`已清除 ${role}/${tier} 的模型映射。`, "info");
    return;
  }
  if (command === "recover") {
    const [batchId, ...rest] = tokens;
    if (rest.length > 0 || !batchId) throw new Error("用法：/sakura-agents recover <batchId>");
    await context.coordinator.recoverMultiAgentLease(batchId);
    ctx.ui.notify(`已恢复 stale lease：${batchId}。子任务不会自动重放。`, "info");
    return;
  }
  throw new Error(`未知命令：${command}`);
}

export function tokenizeArguments(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escaping = false;
  for (const character of input.trim()) {
    if (escaping) {
      current += character;
      escaping = false;
    } else if (character === "\\" && quote !== "'") {
      escaping = true;
    } else if (quote) {
      if (character === quote) quote = undefined;
      else current += character;
    } else if (character === "'" || character === '"') {
      quote = character;
    } else if (/\s/u.test(character)) {
      if (current) tokens.push(current);
      current = "";
    } else {
      current += character;
    }
  }
  if (escaping || quote) throw new Error("命令参数引号或转义未闭合");
  if (current) tokens.push(current);
  return tokens;
}

function requireNoArguments(command: string, tokens: string[]): void {
  if (tokens.length > 0) throw new Error(`${command} 不接受额外参数`);
}

function modelReference(ctx: ExtensionCommandContext): string | undefined {
  return ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
}

function asThinking(value: string | undefined): SubagentThinkingLevel | undefined {
  return THINKING_LEVELS.has(value as SubagentThinkingLevel) ? value as SubagentThinkingLevel : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
