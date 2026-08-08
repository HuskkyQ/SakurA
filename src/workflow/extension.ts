import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

import { GitService, type GitWorkspaceService } from "../git/service.js";
import { registerGitTools } from "../git/tool.js";
import {
  createConfiguredKnowledgeEmbeddingProvider,
  type KnowledgeEmbeddingModelRegistry,
} from "../knowledge/embedding.js";
import { registerKnowledgeTools } from "../knowledge/tool.js";
import { registerProjectMemoryTools, registerUserMemoryTools } from "../memory/tool.js";
import { registerProjectTool } from "../project-analysis/tool.js";
import { registerSymbolTool } from "../project-analysis/symbol-tool.js";
import { registerSessionReadTool, registerSessionSearchTool } from "../session/tool.js";
import { renderSakuraSessionHistory, renderSakuraSessionTimeline, type SakuraSessionHistoryController } from "../session/history.js";
import { renderRequirements } from "../requirements/render.js";
import { registerRequirementsTool } from "../requirements/tool.js";
import { registerWebTools } from "../network/tool.js";
import { registerReviewTools } from "../review/tool.js";
import { listSakuraModelOptions, modelReference, selectSakuraModel } from "../runtime/model-config.js";
import {
  isSakuraFallbackEligibleError,
  type SakuraModelRoutingController,
  type SakuraRoutingStrategy,
  type SakuraTaskKind,
} from "../runtime/model-routing.js";
import { formatSakuraUsage, type SakuraUsageController } from "../runtime/usage.js";
import { renderSakuraProviderConfigReport, type SakuraProviderConfigController } from "../runtime/provider-config.js";
import { TaskCoordinator } from "./coordinator.js";
import { getLoopGuardOptions, LoopGuard, type LoopGuardOptions } from "./loop-guard.js";
import { renderTaskPlan } from "./plan.js";
import { registerPlanTools } from "./plan-tool.js";
import { decideToolCall } from "./policy.js";
import { sanitizeText } from "./task-store.js";
import { SakuraThemeSelector } from "./theme-selector.js";
import { registerTraceabilityTool } from "./traceability-tool.js";
import { registerTaskReadinessTool } from "./task-readiness-tool.js";
import {
  createTaskCheckpoint,
  renderTraceEvents,
  renderTraceSummary,
  type TraceRun,
  TraceStore,
} from "./trace.js";
import type { GitApprovalOperation } from "./types.js";

const CONFIRMATION_INPUT = /(?:全部确认|确认全部|确认(?:\s+(?:(?:BUG|FEATURE|NFR)-\d+))+)/u;
const PATH_TOOLS = new Set(["read", "edit", "write", "grep", "find", "ls"]);
const SAKURA_THEME_NAMES = [
  "Sakura Blossom",
  "Ink & Wash",
  "Midnight Terminal",
  "Cobalt Grid",
  "Copper Workshop",
  "Paper Library",
  "Moss Garden",
  "Neon Arcade",
  "Desert Dusk",
  "Arctic Glass",
  "Mono Brutalist",
  "Vintage Cassette",
  "Lunar Violet",
  "Oceanic",
  "Bauhaus Signal",
  "Soft Lavender",
  "Campfire CLI",
  "Solarized Lab",
  "Rose Noir",
  "Celadon Zen",
];

interface SakuraExtensionOptions {
  persistThemeSettings(): Promise<void>;
  persistModelSettings?: () => Promise<void>;
  modelController?: SakuraModelController;
  modelRouting?: SakuraModelRoutingController;
  usageController?: SakuraUsageController;
  providerConfig?: SakuraProviderConfigController;
  sessionHistory?: SakuraSessionHistoryController;
  sessionHistoryDirectory?: string;
  knowledgeStoreDir?: string;
  networkAgentDir?: string;
  loopLimits?: LoopGuardOptions;
  gitService?: GitWorkspaceService;
  traceStore?: TraceStore;
}

export interface SakuraModelController {
  setModel(model: Model<Api>): Promise<void>;
}

export function createSakuraExtension(
  workspace: string,
  coordinator: TaskCoordinator,
  options: SakuraExtensionOptions,
): ExtensionFactory {
  const workspacePath = resolve(workspace);
  const workspaceRealPath = realpath(workspacePath).catch(() => undefined);

  return (pi) => {
    const coSubmittedMutationCallIds = new Set<string>();
    const inFlightMutations = new Map<string, { kind: "file"; path: string } | { kind: "bash" }>();
    const loopGuard = new LoopGuard(options.loopLimits ?? getLoopGuardOptions());
    const gitService = options.gitService ?? new GitService(workspacePath);
    let loopTimer: ReturnType<typeof setTimeout> | undefined;
    let activeTrace: TraceRun | undefined;
    let traceOutcome: "completed" | "failed" | "paused" = "completed";
    let traceOutcomeReason: string | undefined;

    const recordTrace = async (operation: (run: TraceRun) => Promise<void>): Promise<void> => {
      if (!activeTrace) return;
      try {
        await operation(activeTrace);
      } catch {
        // Trace persistence is diagnostic; it must not turn a safe tool denial
        // or an already completed tool call into a new mutation failure.
      }
    };

    const checkpointTrace = async (phase: Parameters<typeof createTaskCheckpoint>[1], reason?: string): Promise<void> => {
      if (!activeTrace) return;
      await recordTrace((run) => run.checkpoint(createTaskCheckpoint(coordinator.snapshot, phase, reason)));
    };

    registerProjectTool(pi, workspacePath);
    registerSymbolTool(pi, workspacePath);
    if (options.sessionHistory) {
      registerSessionSearchTool(pi, workspacePath, options.sessionHistoryDirectory ?? "");
      registerSessionReadTool(pi, workspacePath, options.sessionHistoryDirectory ?? "");
    }
    if (options.knowledgeStoreDir) {
      registerKnowledgeTools(pi, workspacePath, options.knowledgeStoreDir, {
        resolveEmbedding: (ctx) => createConfiguredKnowledgeEmbeddingProvider(
          options.knowledgeStoreDir!,
          ctx.modelRegistry as unknown as KnowledgeEmbeddingModelRegistry,
        ),
      });
      registerProjectMemoryTools(pi, workspacePath, options.knowledgeStoreDir);
      registerUserMemoryTools(pi, options.knowledgeStoreDir);
    }
    registerRequirementsTool(pi, coordinator);
    registerPlanTools(pi, coordinator);
    registerTraceabilityTool(pi, coordinator);
    registerTaskReadinessTool(pi, coordinator);
    registerWebTools(pi, options.networkAgentDir === undefined ? {} : { agentDir: options.networkAgentDir });
    registerReviewTools(pi, workspacePath, coordinator);
    registerGitTools(pi, coordinator, gitService);

    const stopLoopGuard = () => {
      if (loopTimer !== undefined) clearTimeout(loopTimer);
      loopTimer = undefined;
      loopGuard.stop();
    };

    if (options.traceStore) {
      pi.on("before_agent_start", async (event) => {
        try {
          if (!activeTrace || (activeTrace.summary.status !== "running")) {
            activeTrace = await options.traceStore!.start(workspacePath, event.prompt);
            traceOutcome = "completed";
            traceOutcomeReason = undefined;
          }
          await checkpointTrace("before_agent_start");
        } catch {
          // Keep the Agent Loop available if the optional local trace store is unavailable.
        }
      });
    }

    pi.on("agent_start", async (_event, ctx) => {
      stopLoopGuard();
      loopGuard.start();
      loopTimer = setTimeout(() => {
        ctx.ui.notify("Sakura 已达到单次任务的最长运行时间，已停止当前 Agent Loop。", "warning");
        ctx.abort();
      }, (options.loopLimits ?? getLoopGuardOptions()).maxDurationMs);
      loopTimer.unref?.();
      await recordTrace((run) => run.record("agent_started", {}));
    });

    pi.on("turn_start", async (event, ctx) => {
      const reason = loopGuard.beginTurn();
      if (reason) {
        traceOutcome = "paused";
        traceOutcomeReason = reason;
        await recordTrace((run) => run.pause(reason));
        ctx.ui.notify(`Sakura 已停止当前 Agent Loop：${sanitizeText(reason)}。`, "warning");
        ctx.abort();
        return;
      }
      await recordTrace((run) => run.record("turn_started", { turnIndex: event.turnIndex }));
      await checkpointTrace("turn");
    });

    const attemptedFallbacks = new Set<string>();
    let routedPrompt: string | undefined;
    let retryingWithFallback = false;

    if (options.modelRouting && options.modelController) {
      pi.on("before_agent_start", async (event, ctx) => {
        const prompt = event.prompt.trim();
        if (retryingWithFallback) {
          retryingWithFallback = false;
          routedPrompt = prompt;
          return;
        }
        if (prompt !== routedPrompt) {
          routedPrompt = prompt;
          attemptedFallbacks.clear();
        }
        const selected = options.modelRouting!.selectRoute(prompt, ctx.modelRegistry.getAvailable(), ctx.model);
        if (!selected) return;
        try {
          await options.modelController!.setModel(selected);
          ctx.ui.notify(`Sakura 自动路由到：${selected.provider}/${selected.id}。`, "info");
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`Sakura 自动路由失败，保留当前模型：${sanitizeText(message)}`, "warning");
        }
      });
    }

    pi.on("agent_end", async (event, ctx) => {
      stopLoopGuard();
      const failed = [...event.messages].reverse().find((message) =>
        message.role === "assistant" && message.stopReason === "error",
      );
      const aborted = [...event.messages].reverse().find((message) =>
        message.role === "assistant" && message.stopReason === "aborted",
      );
      if (activeTrace && activeTrace.summary.status !== "cancelled") {
        if (failed && failed.role === "assistant") {
          traceOutcome = "failed";
          traceOutcomeReason = failed.errorMessage ?? "Agent Loop failed";
        } else if (aborted) {
          traceOutcome = "paused";
          traceOutcomeReason = "Agent Loop aborted";
        } else {
          traceOutcome = "completed";
          traceOutcomeReason = undefined;
        }
        await recordTrace((run) => run.record("agent_end", {
          outcome: traceOutcome,
          ...(traceOutcomeReason === undefined ? {} : { reason: traceOutcomeReason }),
        }));
      }

      if (!options.modelRouting || !options.modelController) return;

      if (!failed || failed.role !== "assistant" || !isSakuraFallbackEligibleError(failed.errorMessage)) {
        if (!failed) attemptedFallbacks.clear();
        return;
      }

      const lastUser = [...event.messages].reverse().find((message) => message.role === "user");
      if (!lastUser) return;
      const prompt = textFromUserContent(lastUser.content);
      if (!prompt) return;
      if (prompt !== routedPrompt) {
        routedPrompt = prompt;
        attemptedFallbacks.clear();
      }
      if (ctx.model) attemptedFallbacks.add(modelReference(ctx.model));
      const fallback = options.modelRouting.selectFallback(
        ctx.model,
        ctx.modelRegistry.getAvailable(),
        attemptedFallbacks,
      );
      if (!fallback) return;

      attemptedFallbacks.add(modelReference(fallback));
      try {
        await options.modelController.setModel(fallback);
        retryingWithFallback = true;
        ctx.ui.notify(`当前模型请求失败，Sakura 将使用备用模型重试：${fallback.provider}/${fallback.id}。`, "warning");
        pi.sendUserMessage(lastUser.content, { deliverAs: "followUp" });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`备用模型切换失败：${sanitizeText(message)}`, "error");
      }
    });
    pi.on("agent_settled", async () => {
      stopLoopGuard();
      if (!activeTrace) return;
      if (activeTrace.summary.status === "cancelled" || activeTrace.summary.status === "paused") return;
      await checkpointTrace("settled", traceOutcomeReason);
      if (traceOutcome === "failed") {
        await recordTrace((run) => run.fail(traceOutcomeReason ?? "Agent Loop failed"));
      } else if (traceOutcome === "paused") {
        await recordTrace((run) => run.pause(traceOutcomeReason ?? "Agent Loop paused"));
      } else {
        await recordTrace((run) => run.complete());
      }
    });

    pi.registerCommand("sakura-status", {
      description: "Show the current Sakura workflow status",
      handler: async (_args, ctx) => {
        const state = coordinator.snapshot;
        const lines = [
          `阶段：${state.stage}`,
          `需求版本：${state.requirementRevision}`,
          `确认 ID：${state.confirmedRequirementIds.join(", ") || "无"}`,
          `已修改：${state.changedFiles.join(", ") || "无"}`,
          ...(ctx.model
            ? [`Provider：${ctx.model.provider}`, `模型：${ctx.model.provider}/${ctx.model.id}（${ctx.model.name}）`]
            : ["模型：未选择"]),
          ...(options.modelRouting ? [`自动路由：${options.modelRouting.getConfig().enabled ? "已开启" : "已关闭"}`] : []),
        ];
        if (state.requirements) lines.push("", renderRequirements(state.requirements));
        if (state.plan) lines.push("", renderTaskPlan(state.plan));
        if (state.quality) {
          lines.push(
            "",
            `Review：${state.quality.review.status}；确认门禁：${state.quality.approval}`,
            `自动检查：${state.quality.checks.status}；已选：${state.quality.checks.selectedChecks.join(", ") || "无"}`,
            ...(state.quality.impact === undefined ? [] : [
              `影响分析：${state.quality.impact.status}；风险：${state.quality.impact.risk}；置信度：${state.quality.impact.confidence}`,
              `受影响文件：${state.quality.impact.affectedFiles.join(", ") || "无"}`,
              `受影响测试：${state.quality.impact.affectedTests.join(", ") || "无"}`,
              `是否要求完整检查：${state.quality.impact.fullCheckRequired ? "是" : "否"}`,
            ]),
          );
        }
        if (state.git) {
          lines.push(
            "",
            `Git：${state.git.status}`,
            ...(state.git.defaultBranch ? [`默认分支：${state.git.defaultBranch}`] : []),
            ...(state.git.developmentBranch ? [`开发分支：${state.git.developmentBranch}`] : []),
            ...(state.git.syncedCommit ? [`同步提交：${state.git.syncedCommit}`] : []),
            ...(state.git.blockedReason ? [`Git 阻断原因：${state.git.blockedReason}`] : []),
          );
          if (state.git.delivery) {
            lines.push(
              `Git 交付：${state.git.delivery.status}`,
              ...(state.git.delivery.commitSha ? [`交付提交：${state.git.delivery.commitSha}`] : []),
              ...(state.git.delivery.pullRequest ? [`Pull Request：#${state.git.delivery.pullRequest.number} ${sanitizeText(state.git.delivery.pullRequest.url)}`] : []),
              ...(state.git.delivery.approval ? [`等待确认：${state.git.delivery.approval.operation}`] : []),
              ...(state.git.delivery.blockedReason ? [`交付阻断原因：${sanitizeText(state.git.delivery.blockedReason)}`] : []),
            );
          }
        }
        if (options.traceStore) {
          const trace = activeTrace?.summary;
          lines.push(
            "",
            `Trace：${trace?.status ?? "无活动任务"}`,
            ...(trace === undefined ? [] : [`Trace ID：${trace.runId}`, `Trace 事件：${trace.eventCount}`]),
          );
          const resumable = await options.traceStore.listResumable(workspacePath);
          if (resumable.length > 0) lines.push(`可恢复任务：${resumable.length}`);
        }
        ctx.ui.notify(lines.join("\n"), "info");
      },
    });

    if (options.traceStore) {
      pi.registerCommand("sakura-trace", {
        description: "Show Sakura structured execution traces",
        handler: async (args, ctx) => {
          const runId = args.trim();
          try {
            if (!runId) {
              const summaries = await options.traceStore!.list(workspacePath);
              ctx.ui.notify(
                summaries.length === 0
                  ? "Sakura 当前没有保存的执行 Trace。"
                  : summaries.slice(0, 10).map(renderTraceSummary).join("\n\n"),
                "info",
              );
              return;
            }
            const run = await options.traceStore!.load(workspacePath, runId);
            if (!run) {
              ctx.ui.notify(`未找到 Sakura Trace：${sanitizeText(runId)}`, "error");
              return;
            }
            const events = await run.events();
            ctx.ui.notify(`${renderTraceSummary(run.summary)}\n\n执行事件：\n${renderTraceEvents(events)}`, "info");
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.ui.notify(`Sakura Trace 读取失败：${sanitizeText(message)}`, "error");
          }
        },
      });

      pi.registerCommand("sakura-resume", {
        description: "Resume an incomplete Sakura task from its last safe checkpoint",
        handler: async (args, ctx) => {
          if (!ctx.isIdle()) {
            ctx.ui.notify("当前 Agent 仍在运行，请等待结束后再恢复任务。", "warning");
            return;
          }
          try {
            const requestedId = args.trim();
            const summaries = await options.traceStore!.listResumable(workspacePath);
            const selected = requestedId
              ? summaries.find((summary) => summary.runId === requestedId)
              : summaries[0];
            if (!selected) {
              ctx.ui.notify("没有可恢复的 Sakura 任务。", "info");
              return;
            }
            const task = coordinator.snapshot;
            if (task.inFlightMutation !== undefined) {
              ctx.ui.notify(
                `任务 ${selected.runId} 存在未确认的 ${task.inFlightMutation.kind === "file" ? "文件修改" : "命令执行"}。\n`
                + "Sakura 不会自动重放该操作；请先检查当前 Diff，并重新提交需求或完成人工恢复确认。",
                "warning",
              );
              return;
            }
            if (task.stage === "blocked") {
              ctx.ui.notify(
                `任务 ${selected.runId} 当前仍被工作流阻断：${sanitizeText(task.blockedReason ?? "未提供原因")}。\n`
                + "请先处理阻断原因，再恢复 Agent Loop。",
                "warning",
              );
              return;
            }
            const run = await options.traceStore!.resume(workspacePath, selected.runId);
            if (!run) {
              ctx.ui.notify(`未找到 Sakura Trace：${sanitizeText(selected.runId)}`, "error");
              return;
            }
            activeTrace = run;
            traceOutcome = "completed";
            traceOutcomeReason = undefined;
            const checkpoint = run.summary.checkpoint;
            const message = [
              `[Sakura 恢复任务 ${run.summary.runId}]`,
              "请从最近一次安全检查点继续执行，不要重复已经完成的步骤。",
              ...(checkpoint === undefined ? [] : [
                `已完成步骤：${checkpoint.completedSteps.join(", ") || "无"}`,
                `待执行步骤：${checkpoint.pendingSteps.join(", ") || "无"}`,
                `变更文件：${checkpoint.changedFiles.join(", ") || "无"}`,
              ]),
              "如果发现工作区与检查点不一致，请先停止并向用户说明。",
            ].join("\n");
            pi.sendUserMessage(message);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.ui.notify(`Sakura 任务恢复失败：${sanitizeText(message)}`, "error");
          }
        },
      });

      pi.registerCommand("sakura-cancel", {
        description: "Cancel an active Sakura task and persist the cancellation",
        handler: async (args, ctx) => {
          try {
            const requestedId = args.trim();
            const run = requestedId
              ? await options.traceStore!.load(workspacePath, requestedId)
              : activeTrace;
            if (!run) {
              ctx.ui.notify("没有找到可取消的 Sakura 任务。", "info");
              return;
            }
            if (["completed", "cancelled"].includes(run.summary.status)) {
              ctx.ui.notify(`任务 ${run.summary.runId} 当前状态为 ${run.summary.status}，无需取消。`, "info");
              return;
            }
            await run.cancel("用户取消任务");
            if (run.summary.runId === activeTrace?.summary.runId && !ctx.isIdle()) ctx.abort();
            ctx.ui.notify(`Sakura 任务已取消：${run.summary.runId}`, "info");
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.ui.notify(`Sakura 任务取消失败：${sanitizeText(message)}`, "error");
          }
        },
      });
    }

    if (options.usageController) {
      pi.registerCommand("sakura-usage", {
        description: "Show Sakura session token, cost, and context usage",
        handler: async (_args, ctx) => {
          try {
            ctx.ui.notify(formatSakuraUsage(options.usageController!.getSessionStats(), ctx.model), "info");
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.ui.notify(`Sakura 用量统计读取失败：${sanitizeText(message)}`, "error");
          }
        },
      });
    }

    pi.registerCommand("theme", {
      description: "Choose a built-in Sakura theme",
      handler: async (_args, ctx) => {
        const selected = ctx.mode === "tui"
          ? await ctx.ui.custom<string | undefined>((_tui, theme, _keybindings, done) => new SakuraThemeSelector(
            theme,
            SAKURA_THEME_NAMES,
            ctx.ui.theme.name,
            (name) => ctx.ui.getTheme(name),
            done,
            () => done(undefined),
          ))
          : await ctx.ui.select("Choose a Sakura theme", SAKURA_THEME_NAMES);
        if (!selected) return;
        if (!SAKURA_THEME_NAMES.includes(selected)) {
          ctx.ui.notify("Theme selection is not a built-in Sakura theme.", "error");
          return;
        }

        const result = ctx.ui.setTheme(selected);
        if (!result.success) {
          ctx.ui.notify(`Failed to change theme: ${sanitizeText(result.error ?? "unknown error")}`, "error");
          return;
        }

        ctx.ui.notify(`Theme changed to ${selected}.`, "info");
        try {
          await options.persistThemeSettings();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`Theme changed for this session but could not be saved: ${sanitizeText(message)}`, "error");
        }
      },
    });

    if (options.modelController) {
      pi.registerCommand("sakura-model", {
        description: "Choose a model from Sakura's isolated provider catalog",
        handler: async (args, ctx) => {
          try {
            await ctx.modelRegistry.refresh();
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.ui.notify(`Sakura 模型目录刷新失败：${sanitizeText(message)}`, "error");
            return;
          }

          const models = ctx.modelRegistry.getAvailable();
          if (models.length === 0) {
            const configError = ctx.modelRegistry.getError();
            ctx.ui.notify(
              configError
                ? `Sakura models.json 无法读取：${sanitizeText(configError)}`
                : "Sakura 当前没有可用模型，请先配置 models.json 或使用 /login 完成认证。",
              "error",
            );
            return;
          }

          const modelOptions = listSakuraModelOptions(
            models,
            (provider) => ctx.modelRegistry.getProviderDisplayName(provider),
          );
          const requested = args.trim();
          let reference = requested;
          if (!reference) {
            const selected = await ctx.ui.select("选择 Sakura 模型", modelOptions.map((option) => option.label));
            if (!selected) return;
            reference = modelOptions.find((option) => option.label === selected)?.value ?? selected;
          }

          try {
            const selected = await selectSakuraModel(
              {
                model: ctx.model,
                setModel: (model) => options.modelController!.setModel(model),
              },
              models,
              reference,
            );
            ctx.ui.notify(`Sakura 模型已切换：${selected.provider}/${selected.id}。`, "info");
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (message.includes("not found")) {
              ctx.ui.notify(`Sakura 模型未找到：${sanitizeText(reference)}。`, "error");
            } else if (message.includes("ambiguous")) {
              ctx.ui.notify(`Sakura 模型引用不明确：${sanitizeText(reference)}。请使用 provider/model。`, "error");
            } else {
              ctx.ui.notify(`Sakura 模型切换失败：${sanitizeText(message)}`, "error");
            }
          }
        },
      });
    }

    if (options.modelRouting) {
      pi.registerCommand("sakura-routing", {
        description: "Configure Sakura automatic model routing and fallbacks",
        handler: async (args, ctx) => {
          const parts = args.trim().split(/\s+/u).filter(Boolean);
          const action = parts[0]?.toLocaleLowerCase();
          if (!action || action === "status") {
            ctx.ui.notify(renderSakuraRoutingStatus(options.modelRouting!), "info");
            return;
          }
          try {
            if (action === "on" || action === "off") {
              await options.modelRouting!.setEnabled(action === "on");
              ctx.ui.notify(`Sakura 自动路由已${action === "on" ? "开启" : "关闭"}。`, "info");
              return;
            }
            if (action === "set") {
              const kind = parts[1] as SakuraTaskKind | undefined;
              const reference = parts.slice(2).join(" ").trim();
              if (!isSakuraTaskKind(kind) || !reference) {
                ctx.ui.notify("用法：/sakura-routing set <coding|review|analysis|general> <provider/model>", "error");
                return;
              }
              await ctx.modelRegistry.refresh();
              const selected = resolveUniqueModel(ctx.modelRegistry.getAvailable(), reference);
              if (!selected) {
                ctx.ui.notify(`Sakura 模型未找到或引用不明确：${reference}。请使用 provider/model。`, "error");
                return;
              }
              await options.modelRouting!.setRoute(kind, modelReference(selected));
              ctx.ui.notify(`已设置 ${kind} 任务自动使用 ${modelReference(selected)}。`, "info");
              return;
            }
            if (action === "clear") {
              const kind = parts[1] as SakuraTaskKind | undefined;
              if (!isSakuraTaskKind(kind)) {
                ctx.ui.notify("用法：/sakura-routing clear <coding|review|analysis|general>", "error");
                return;
              }
              await options.modelRouting!.setRoute(kind, undefined);
              ctx.ui.notify(`已清除 ${kind} 任务的自动路由。`, "info");
              return;
            }
            if (action === "fallback") {
              const references = parts.slice(1);
              if (references.length === 1 && references[0] === "clear") references.length = 0;
              await ctx.modelRegistry.refresh();
              const models = ctx.modelRegistry.getAvailable();
              const selected = references.map((reference) => resolveUniqueModel(models, reference));
              if (selected.some((model) => !model)) {
                ctx.ui.notify("备用模型未找到或引用不明确，请使用 provider/model。", "error");
                return;
              }
              await options.modelRouting!.setFallbacks(selected.map((model) => modelReference(model!)));
              ctx.ui.notify(`备用模型顺序已更新：${selected.map((model) => modelReference(model!)).join(", ") || "无"}。`, "info");
              return;
            }
            if (action === "strategy") {
              const strategy = parts[1] as SakuraRoutingStrategy | undefined;
              if (!isSakuraRoutingStrategy(strategy) || !options.modelRouting!.setStrategy) {
                ctx.ui.notify("用法：/sakura-routing strategy <manual|cost|quality|balanced>", "error");
                return;
              }
              await options.modelRouting!.setStrategy(strategy);
              ctx.ui.notify(`自动路由策略已设置为 ${strategy}。`, "info");
              return;
            }
            ctx.ui.notify("用法：/sakura-routing [status|on|off|set|clear|fallback|strategy]", "error");
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.ui.notify(`Sakura 路由配置保存失败：${sanitizeText(message)}`, "error");
          }
        },
      });
    }

    if (options.providerConfig) {
      pi.registerCommand("sakura-config", {
        description: "Validate or migrate Sakura's isolated Provider configuration",
        handler: async (args, ctx) => {
          const parts = args.trim().split(/\s+/u).filter(Boolean);
          const action = parts[0]?.toLocaleLowerCase() || "status";
          try {
            if (action === "status" || action === "validate") {
              const report = await options.providerConfig!.inspect();
              ctx.ui.notify(renderSakuraProviderConfigReport(report), report.status === "invalid" ? "error" : "info");
              return;
            }
            if (action === "migrate") {
              const source = parts.slice(1).join(" ").trim();
              if (!source) {
                ctx.ui.notify("用法：/sakura-config migrate <Pi agent 目录>", "error");
                return;
              }
              const result = await options.providerConfig!.migrate(source);
              ctx.ui.notify(`${result.message}\n${renderSakuraProviderConfigReport(result.report)}`, result.status === "invalid" ? "error" : "info");
              return;
            }
            ctx.ui.notify("用法：/sakura-config [status|validate|migrate <Pi agent 目录>]", "error");
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.ui.notify(`Sakura Provider 配置操作失败：${sanitizeText(message)}`, "error");
          }
        },
      });
    }

    if (options.sessionHistory) {
      pi.registerCommand("sakura-history", {
        description: "Search Sakura's workspace-isolated persistent conversation history",
        handler: async (args, ctx) => {
          const parts = args.trim().split(/\s+/u).filter(Boolean);
          if (parts[0]?.toLocaleLowerCase() === "read" && parts[1] && options.sessionHistory!.read) {
            try {
              const result = await options.sessionHistory!.read(parts[1], 100);
              ctx.ui.notify(renderSakuraSessionTimeline(result), result.status === "not_available" ? "error" : "info");
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              ctx.ui.notify(`Sakura 会话回读失败：${sanitizeText(message)}`, "error");
            }
            return;
          }
          const query = parts.join(" ").trim();
          try {
            const result = await options.sessionHistory!.search(query || undefined, 20);
            ctx.ui.notify(renderSakuraSessionHistory(result), result.status === "not_available" ? "error" : "info");
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.ui.notify(`Sakura 会话查询失败：${sanitizeText(message)}`, "error");
          }
        },
      });
    }

    if (options.persistModelSettings) {
      pi.on("model_select", async (_event, ctx) => {
        try {
          await options.persistModelSettings!();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`模型已切换，但 Sakura 配置未能保存：${sanitizeText(message)}`, "error");
        }
      });
    }

    pi.on("input", async (event) => {
      const text = typeof event?.text === "string" ? event.text.trim() : "";
      const gitApproval = parseGitApprovalInput(text);
      if (gitApproval) {
        if (event.source !== "interactive" && event.source !== "rpc") return { action: "handled" };
        const images = Array.isArray(event.images) ? event.images : undefined;
        try {
          await coordinator.approveGitDelivery(gitApproval.operation);
          return {
            action: "transform",
            text: `${text}\n\n[Sakura 已确认 Git ${gitApproval.label}，可以继续调用对应的受控 Git 工具。]`,
            ...(images ? { images } : {}),
          };
        } catch {
          return {
            action: "transform",
            text: `[Sakura 未接受 Git ${gitApproval.label}确认：当前没有可执行的对应 Git 阶段。]`,
            ...(images ? { images } : {}),
          };
        }
      }
      if (isReviewApprovalInput(text)) {
        if (event.source !== "interactive" && event.source !== "rpc") return { action: "handled" };
        const images = Array.isArray(event.images) ? event.images : undefined;
        try {
          await coordinator.approveReview();
          return {
            action: "transform",
            text: `${text}\n\n[Sakura 已确认 Review 修复，可以按当前任务计划继续修改。]`,
            ...(images ? { images } : {}),
          };
        } catch {
          return {
            action: "transform",
            text: "[Sakura 未接受 Review 确认：当前没有等待确认的 Review 问题。]",
            ...(images ? { images } : {}),
          };
        }
      }
      if (!isConfirmationInput(text)) return { action: "continue" };
      if (event.source !== "interactive" && event.source !== "rpc") return { action: "handled" };

      const images = Array.isArray(event.images) ? event.images : undefined;
      try {
        const result = await coordinator.confirm(text);
        const status = result.completed
          ? "Sakura 已确认全部需求，可以开始修改代码。"
          : `Sakura 已确认：${result.confirmedIds.join(", ")}；仍有需求待确认。`;
        return { action: "transform", text: `${text}\n\n[${status}]`, ...(images ? { images } : {}) };
      } catch {
        return {
          action: "transform",
          text: "[Sakura 未接受确认：请使用当前需求中的确认 ID 或“全部确认”。]",
          ...(images ? { images } : {}),
        };
      }
    });

    pi.on("message_end", async (event) => {
      if (event.message.role !== "assistant") return;
      coSubmittedMutationCallIds.clear();

      const toolCalls = event.message.content.filter((entry) => entry.type === "toolCall");
      if (!toolCalls.some((call) => call.name === "submit_requirements" || call.name === "suggest_plan" || call.name === "submit_plan" || call.name === "update_plan" || call.name === "review_changes" || call.name === "trace_requirements" || call.name === "task_readiness" || call.name === "run_checks" || call.name === "submit_review" || call.name === "prepare_git_workspace" || call.name === "git_commit_preview" || call.name === "git_commit" || call.name === "git_push" || call.name === "git_create_pr" || call.name === "git_merge_pr" || call.name === "git_rollback")) return;
      for (const call of toolCalls) {
        if (call.name === "edit" || call.name === "write" || call.name === "bash") {
          coSubmittedMutationCallIds.add(call.id);
        }
      }
    });

    pi.on("turn_end", async () => {
      coSubmittedMutationCallIds.clear();
      inFlightMutations.clear();
    });

    pi.on("tool_call", async (event) => {
      try {
        await coordinator.refresh();
      } catch {
        await recordTrace((run) => run.record("tool_call_blocked", {
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          reason: "Unable to refresh Sakura workflow state",
        }));
        return {
          block: true,
          reason: "Unable to refresh Sakura workflow state; tool execution is blocked",
        };
      }

      if (coSubmittedMutationCallIds.delete(event.toolCallId)) {
        await recordTrace((run) => run.record("tool_call_blocked", {
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          reason: "Mutations cannot run in the same response as a workflow submission or validation",
        }));
        return {
          block: true,
          reason: "Mutations cannot run in the same response as a workflow submission or validation",
        };
      }

      const input: Record<string, unknown> = isRecord(event?.input) ? event.input : {};
      await recordTrace((run) => run.record("tool_call_started", {
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        input,
      }));
      // This guards direct model tool misuse, not filesystem TOCTOU races or a system sandbox.
      if (PATH_TOOLS.has(event.toolName) && !await hasWorkspacePaths(workspacePath, workspaceRealPath, input)) {
        await recordTrace((run) => run.record("tool_call_blocked", {
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          reason: "File paths must remain within the Sakura workspace",
        }));
        return { block: true, reason: "File paths must remain within the Sakura workspace" };
      }

      const snapshot = coordinator.snapshot;
      const decision = decideToolCall(snapshot.stage, event.toolName, input, snapshot.plan !== undefined, snapshot.quality?.approval ?? "not_required", snapshot.git?.status ?? "not_prepared", snapshot.git?.delivery?.status ?? "ready", snapshot.git?.delivery?.inFlight !== undefined);
      if (!decision.allowed) {
        await recordTrace((run) => run.record("tool_call_blocked", {
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          reason: decision.reason ?? "Blocked by Sakura policy",
        }));
        return { block: true, reason: decision.reason ?? "Blocked by Sakura policy" };
      }

      if (event.toolName === "edit" || event.toolName === "write" || event.toolName === "bash") {
        const git = snapshot.git;
        if (git?.status !== "prepared"
          || !git.repositoryRoot
          || !git.remoteName
          || !git.defaultBranch
          || !git.developmentBranch
          || !git.syncedCommit) {
          return { block: true, reason: "Git 工作区尚未准备完成，不能修改代码" };
        }
        try {
          await gitService.verify({
            requirementRevision: git.requirementRevision,
            repositoryRoot: git.repositoryRoot,
            remoteName: git.remoteName,
            defaultBranch: git.defaultBranch,
            developmentBranch: git.developmentBranch,
            syncedCommit: git.syncedCommit,
          });
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          await coordinator.blockGitPreparation(reason).catch(() => undefined);
          await recordTrace((run) => run.record("tool_call_blocked", {
            toolName: event.toolName,
            toolCallId: event.toolCallId,
            reason: "Git workspace state changed",
          }));
          return { block: true, reason: "Git 工作区状态已变化，Sakura 已阻止本次修改，请重新准备开发分支" };
        }
      }

      if (event.toolName === "edit" || event.toolName === "write") {
        const path = input.path;
        const relativePath = typeof path === "string"
          ? await workspaceRelativePath(workspacePath, workspaceRealPath, path)
          : undefined;
        if (!relativePath) {
          await recordTrace((run) => run.record("tool_call_blocked", {
            toolName: event.toolName,
            toolCallId: event.toolCallId,
            reason: "File paths must remain within the Sakura workspace",
          }));
          return { block: true, reason: "File paths must remain within the Sakura workspace" };
        }
        try {
          await coordinator.beginFileMutation(relativePath);
        } catch {
          await recordTrace((run) => run.record("tool_call_blocked", {
            toolName: event.toolName,
            toolCallId: event.toolCallId,
            reason: "Unable to persist the Sakura mutation barrier",
          }));
          return {
            block: true,
            reason: "Unable to persist the Sakura mutation barrier; file mutation is blocked",
          };
        }
        inFlightMutations.set(event.toolCallId, { kind: "file", path: relativePath });
      } else if (event.toolName === "bash") {
        try {
          await coordinator.beginBashMutation();
        } catch {
          await recordTrace((run) => run.record("tool_call_blocked", {
            toolName: event.toolName,
            toolCallId: event.toolCallId,
            reason: "Unable to persist the Sakura mutation barrier",
          }));
          return {
            block: true,
            reason: "Unable to persist the Sakura mutation barrier; command execution is blocked",
          };
        }
        inFlightMutations.set(event.toolCallId, { kind: "bash" });
      }
      return undefined;
    });

    pi.on("tool_result", async (event) => {
      let content = event.content?.map((entry) =>
        entry.type === "text" ? { ...entry, text: sanitizeText(entry.text) } : entry
      );
      const details = sanitizeToolResultDetails(event.details);
      await recordTrace((run) => run.record("tool_call_finished", {
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        isError: event.isError,
        ...(details === undefined ? {} : { details }),
      }));
      const mutation = inFlightMutations.get(event.toolCallId);
      inFlightMutations.delete(event.toolCallId);
      if (mutation && !event.isError) {
        try {
          if (mutation.kind === "file") {
            await coordinator.completeFileMutation(mutation.path);
          } else {
            await coordinator.completeBashMutation();
          }
        } catch {
          content = [{
            type: "text",
            text: "Sakura could not persist mutation completion; further mutations remain blocked.",
          }];
          await checkpointTrace("after_tool", "修改完成状态未能持久化");
          return { content, details, isError: true };
        }
      }
      await checkpointTrace("after_tool", event.isError ? "工具调用失败" : undefined);
      return content || details !== undefined ? { content, details } : undefined;
    });
  };
}

function sanitizeToolResultDetails(value: unknown, ancestors = new WeakSet<object>()): unknown {
  if (typeof value === "string") return sanitizeText(value);
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value !== "object") return null;
  if (value instanceof Date || value instanceof Uint8Array) return value;
  if (value instanceof URL) return sanitizeText(value.href);
  if (ancestors.has(value)) return null;

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry) => sanitizeToolResultDetails(entry, ancestors));
    }
    if (value instanceof Error) {
      const sanitized: Record<string, unknown> = {
        name: sanitizeText(value.name),
        message: sanitizeText(value.message),
      };
      if (value.cause !== undefined) sanitized.cause = sanitizeToolResultDetails(value.cause, ancestors);
      return sanitized;
    }
    if (value instanceof Map) {
      return [...value.entries()].map(([key, entry]) => [
        sanitizeToolResultDetails(key, ancestors),
        sanitizeToolResultDetails(entry, ancestors),
      ]);
    }
    if (value instanceof Set) {
      return [...value].map((entry) => sanitizeToolResultDetails(entry, ancestors));
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return null;
    return Object.assign(Object.create(prototype) as Record<string, unknown>, Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, sanitizeToolResultDetails(entry, ancestors)]),
    ));
  } finally {
    ancestors.delete(value);
  }
}

function isConfirmationInput(value: string): boolean {
  return value.match(CONFIRMATION_INPUT)?.[0] === value;
}

function isReviewApprovalInput(value: string): boolean {
  return /^(?:确认修复|同意修复|确认 Review|确认 review)$/u.test(value);
}

function isSakuraTaskKind(value: string | undefined): value is SakuraTaskKind {
  return value === "coding" || value === "review" || value === "analysis" || value === "general";
}

function isSakuraRoutingStrategy(value: string | undefined): value is SakuraRoutingStrategy {
  return value === "manual" || value === "cost" || value === "quality" || value === "balanced";
}

function renderSakuraRoutingStatus(controller: SakuraModelRoutingController): string {
  const config = controller.getConfig();
  const routes = Object.entries(config.routes).map(([kind, reference]) => `${kind}=${reference}`).join(", ") || "无";
  const fallbacks = config.fallbacks.join(", ") || "无";
  return [
    `自动路由：${config.enabled ? "已开启" : "已关闭"}`,
    `选择策略：${config.strategy ?? "manual"}`,
    `任务路由：${routes}`,
    `备用模型：${fallbacks}`,
    ...(controller.getError() ? [`配置提示：${controller.getError()}`] : []),
  ].join("\n");
}

function resolveUniqueModel(models: readonly Model<Api>[], reference: string): Model<Api> | undefined {
  const normalized = reference.trim().toLocaleLowerCase();
  if (!normalized) return undefined;
  const matches = models.filter((model) =>
    modelReference(model).toLocaleLowerCase() === normalized
      || model.id.toLocaleLowerCase() === normalized
      || model.name.toLocaleLowerCase() === normalized,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function textFromUserContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((entry): entry is { type: "text"; text: string } =>
      Boolean(entry) && typeof entry === "object" && "type" in entry && entry.type === "text" && "text" in entry && typeof entry.text === "string",
    )
    .map((entry) => entry.text)
    .join("\n")
    .trim();
}

function parseGitApprovalInput(value: string): { operation: GitApprovalOperation; label: string } | undefined {
  if (value === "确认提交") return { operation: "commit", label: "提交" };
  if (value === "确认推送") return { operation: "push", label: "推送" };
  if (/^确认创建\s*PR$/iu.test(value)) return { operation: "create_pr", label: "创建 PR" };
  if (value === "确认合并") return { operation: "merge", label: "合并" };
  if (value === "确认回滚") return { operation: "rollback", label: "回滚" };
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function hasWorkspacePaths(
  workspacePath: string,
  workspaceRealPath: Promise<string | undefined>,
  input: Record<string, unknown>,
): Promise<boolean> {
  for (const key of ["path", "cwd"] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== "string") return false;
    const target = await resolveWorkspaceTarget(workspacePath, workspaceRealPath, value);
    if (!target) return false;
    input[key] = target;
  }
  return true;
}

async function nearestExistingAncestor(path: string): Promise<string | undefined> {
  let current = path;
  while (true) {
    try {
      await lstat(current);
      return current;
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") return undefined;
      const parent = dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  }
}

export function isWithinWorkspace(root: string, path: string): boolean {
  const pathRelative = relative(root, path);
  return pathRelative === "" || (!isAbsolute(pathRelative) && pathRelative !== ".." && !pathRelative.startsWith(`..${sep}`));
}

async function workspaceRelativePath(workspacePath: string, workspaceRealPath: Promise<string | undefined>, path: string): Promise<string | undefined> {
  const target = await resolveWorkspaceTarget(workspacePath, workspaceRealPath, path);
  const root = await workspaceRealPath.catch(() => undefined);
  return target && root ? relative(root, target) || "." : undefined;
}

async function resolveWorkspaceTarget(
  workspacePath: string,
  workspaceRealPath: Promise<string | undefined>,
  path: string,
): Promise<string | undefined> {
  const candidate = resolvePiToolPath(path, workspacePath);
  if (!candidate) return undefined;
  const existingAncestor = await nearestExistingAncestor(candidate);
  if (!existingAncestor) return undefined;

  const root = await workspaceRealPath.catch(() => undefined);
  if (!root) return undefined;
  const realAncestor = await realpath(existingAncestor).catch(() => undefined);
  if (!realAncestor || !isWithinWorkspace(root, realAncestor)) return undefined;
  return resolve(realAncestor, relative(existingAncestor, candidate));
}

export function resolvePiToolPath(input: string, cwd: string): string | undefined {
  let path = input.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/gu, " ");
  if (path.startsWith("@")) path = path.slice(1);
  if (path === "~") path = homedir();
  else if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) path = resolve(homedir(), path.slice(2));
  if (/^file:\/\//u.test(path)) {
    try { path = fileURLToPath(path); } catch { return undefined; }
  }
  return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}
