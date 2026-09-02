import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { renderRequirements } from "../sakura/features/requirements/render.js";
import { renderSakuraSessionHistory, renderSakuraSessionTimeline } from "../sakura/features/session/history.js";
import { listSakuraModelOptions, modelReference, selectSakuraModel } from "./model-config.js";
import { formatSakuraUsage } from "./usage.js";
import { renderSakuraProviderConfigReport } from "../sakura/runtime/provider-config.js";
import { renderTaskPlan } from "../sakura/workflow/plan/index.js";
import { renderTraceEvents, renderTraceSummary } from "../sakura/workflow/trace.js";
import { sanitizeText } from "../sakura/workflow/state/index.js";
import { SakuraThemeSelector } from "./theme-selector.js";
import type { SakuraModelRoutingController, SakuraRoutingStrategy, SakuraTaskKind } from "./model-routing.js";
import type { SakuraPiExtensionContext } from "./types.js";
import { registerMultiAgentCommands } from "./multi-agent-commands.js";

const SAKURA_THEME_NAMES = ["Sakura Blossom", "Ink & Wash", "Midnight Terminal", "Cobalt Grid", "Copper Workshop", "Paper Library", "Moss Garden", "Neon Arcade", "Desert Dusk", "Arctic Glass", "Mono Brutalist", "Vintage Cassette", "Lunar Violet", "Oceanic", "Bauhaus Signal", "Soft Lavender", "Campfire CLI", "Solarized Lab", "Rose Noir", "Celadon Zen"];

export function registerSakuraCommands(pi: ExtensionAPI, context: SakuraPiExtensionContext): void {
    registerMultiAgentCommands(pi, context);
    pi.registerCommand("sakura-status", {
      description: "Show the current Sakura workflow status",
      handler: async (_args, ctx) => {
        const state = context.coordinator.snapshot;
        const lines = [
          `阶段：${state.stage}`,
          `需求版本：${state.requirementRevision}`,
          `确认 ID：${state.confirmedRequirementIds.join(", ") || "无"}`,
          `已修改：${state.changedFiles.join(", ") || "无"}`,
          ...(ctx.model
            ? [`Provider：${ctx.model.provider}`, `模型：${ctx.model.provider}/${ctx.model.id}（${ctx.model.name}）`]
            : ["模型：未选择"]),
          ...(context.options.modelRouting ? [`自动路由：${context.options.modelRouting.getConfig().enabled ? "已开启" : "已关闭"}`] : []),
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
        if (context.options.traceStore) {
          const trace = context.state.activeTrace?.summary;
          lines.push(
            "",
            `Trace：${trace?.status ?? "无活动任务"}`,
            ...(trace === undefined ? [] : [`Trace ID：${trace.runId}`, `Trace 事件：${trace.eventCount}`]),
          );
          const resumable = await context.options.traceStore.listResumable(context.workspacePath);
          if (resumable.length > 0) lines.push(`可恢复任务：${resumable.length}`);
        }
        ctx.ui.notify(lines.join("\n"), "info");
      },
    });

    if (context.options.traceStore) {
      pi.registerCommand("sakura-trace", {
        description: "Show Sakura structured execution traces",
        handler: async (args, ctx) => {
          const runId = args.trim();
          try {
            if (!runId) {
              const summaries = await context.options.traceStore!.list(context.workspacePath);
              ctx.ui.notify(
                summaries.length === 0
                  ? "Sakura 当前没有保存的执行 Trace。"
                  : summaries.slice(0, 10).map(renderTraceSummary).join("\n\n"),
                "info",
              );
              return;
            }
            const run = await context.options.traceStore!.load(context.workspacePath, runId);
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
            const summaries = await context.options.traceStore!.listResumable(context.workspacePath);
            const selected = requestedId
              ? summaries.find((summary) => summary.runId === requestedId)
              : summaries[0];
            if (!selected) {
              ctx.ui.notify("没有可恢复的 Sakura 任务。", "info");
              return;
            }
            const task = context.coordinator.snapshot;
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
            const run = await context.options.traceStore!.resume(context.workspacePath, selected.runId);
            if (!run) {
              ctx.ui.notify(`未找到 Sakura Trace：${sanitizeText(selected.runId)}`, "error");
              return;
            }
            context.state.activeTrace = run;
            context.state.traceOutcome = "completed";
            context.state.traceOutcomeReason = undefined;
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
          let childCancelled = false;
          let childCancellationError: unknown;
          try {
            try {
              childCancelled = await context.multiAgent?.cancelActiveBatch("用户取消任务") ?? false;
            } catch (error) {
              childCancellationError = error;
              ctx.ui.notify(`子 Agent 批次取消失败：${sanitizeText(error instanceof Error ? error.message : String(error))}`, "error");
            }
            const requestedId = args.trim();
            const run = requestedId
              ? await context.options.traceStore!.load(context.workspacePath, requestedId)
              : context.state.activeTrace;
            if (!run) {
              ctx.ui.notify(childCancelled ? "子 Agent 批次已取消。" : "没有找到可取消的 Sakura 任务。", childCancellationError ? "warning" : "info");
              return;
            }
            if (["completed", "cancelled"].includes(run.summary.status)) {
              ctx.ui.notify(`任务 ${run.summary.runId} 当前状态为 ${run.summary.status}，无需取消。`, "info");
              return;
            }
            await run.cancel("用户取消任务");
            if (run.summary.runId === context.state.activeTrace?.summary.runId && !ctx.isIdle()) ctx.abort();
            ctx.ui.notify(`Sakura 任务已取消：${run.summary.runId}${childCancellationError ? "；子 Agent lease 仍保持冻结，请检查后恢复" : ""}`, childCancellationError ? "warning" : "info");
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.ui.notify(`Sakura 任务取消失败：${sanitizeText(message)}`, "error");
          }
        },
      });
    }

    if (context.options.usageController) {
      pi.registerCommand("sakura-usage", {
        description: "Show Sakura session token, cost, and context usage",
        handler: async (_args, ctx) => {
          try {
            ctx.ui.notify(formatSakuraUsage(context.options.usageController!.getSessionStats(), ctx.model), "info");
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.ui.notify(`Sakura 用量统计读取失败：${sanitizeText(message)}`, "error");
          }
        },
      });
    }

    if (context.options.tuiPreference) {
      pi.registerCommand("tui", {
        description: "Choose the Sakura or Pi terminal frontend for the next launch",
        handler: async (args, ctx) => {
          const frontend = args.trim();
          if (frontend !== "pi" && frontend !== "sakura") {
            ctx.ui.notify("用法：/tui pi 或 /tui sakura", "error");
            return;
          }
          try {
            await context.options.tuiPreference!.write(frontend);
            ctx.ui.notify(`已保存 ${frontend} 前端偏好，重启 Sakura 后生效。`, "info");
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.ui.notify(`保存前端偏好失败：${sanitizeText(message)}`, "error");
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
          await context.options.persistThemeSettings();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`Theme changed for this session but could not be saved: ${sanitizeText(message)}`, "error");
        }
      },
    });

    if (context.options.modelController) {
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
                setModel: (model) => context.options.modelController!.setModel(model),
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

    if (context.options.modelRouting) {
      pi.registerCommand("sakura-routing", {
        description: "Configure Sakura automatic model routing and fallbacks",
        handler: async (args, ctx) => {
          const parts = args.trim().split(/\s+/u).filter(Boolean);
          const action = parts[0]?.toLocaleLowerCase();
          if (!action || action === "status") {
            ctx.ui.notify(renderSakuraRoutingStatus(context.options.modelRouting!), "info");
            return;
          }
          try {
            if (action === "on" || action === "off") {
              await context.options.modelRouting!.setEnabled(action === "on");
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
              await context.options.modelRouting!.setRoute(kind, modelReference(selected));
              ctx.ui.notify(`已设置 ${kind} 任务自动使用 ${modelReference(selected)}。`, "info");
              return;
            }
            if (action === "clear") {
              const kind = parts[1] as SakuraTaskKind | undefined;
              if (!isSakuraTaskKind(kind)) {
                ctx.ui.notify("用法：/sakura-routing clear <coding|review|analysis|general>", "error");
                return;
              }
              await context.options.modelRouting!.setRoute(kind, undefined);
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
              await context.options.modelRouting!.setFallbacks(selected.map((model) => modelReference(model!)));
              ctx.ui.notify(`备用模型顺序已更新：${selected.map((model) => modelReference(model!)).join(", ") || "无"}。`, "info");
              return;
            }
            if (action === "strategy") {
              const strategy = parts[1] as SakuraRoutingStrategy | undefined;
              if (!isSakuraRoutingStrategy(strategy) || !context.options.modelRouting!.setStrategy) {
                ctx.ui.notify("用法：/sakura-routing strategy <manual|cost|quality|balanced>", "error");
                return;
              }
              await context.options.modelRouting!.setStrategy(strategy);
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

    if (context.options.providerConfig) {
      pi.registerCommand("sakura-config", {
        description: "Validate or migrate Sakura's isolated Provider configuration",
        handler: async (args, ctx) => {
          const parts = args.trim().split(/\s+/u).filter(Boolean);
          const action = parts[0]?.toLocaleLowerCase() || "status";
          try {
            if (action === "status" || action === "validate") {
              const report = await context.options.providerConfig!.inspect();
              ctx.ui.notify(renderSakuraProviderConfigReport(report), report.status === "invalid" ? "error" : "info");
              return;
            }
            if (action === "migrate") {
              const source = parts.slice(1).join(" ").trim();
              if (!source) {
                ctx.ui.notify("用法：/sakura-config migrate <Pi agent 目录>", "error");
                return;
              }
              const result = await context.options.providerConfig!.migrate(source);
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

    if (context.options.sessionHistory) {
      pi.registerCommand("sakura-history", {
        description: "Search Sakura's workspace-isolated persistent conversation history",
        handler: async (args, ctx) => {
          const parts = args.trim().split(/\s+/u).filter(Boolean);
          if (parts[0]?.toLocaleLowerCase() === "read" && parts[1] && context.options.sessionHistory!.read) {
            try {
              const result = await context.options.sessionHistory!.read(parts[1], 100);
              ctx.ui.notify(renderSakuraSessionTimeline(result), result.status === "not_available" ? "error" : "info");
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              ctx.ui.notify(`Sakura 会话回读失败：${sanitizeText(message)}`, "error");
            }
            return;
          }
          const query = parts.join(" ").trim();
          try {
            const result = await context.options.sessionHistory!.search(query || undefined, 20);
            ctx.ui.notify(renderSakuraSessionHistory(result), result.status === "not_available" ? "error" : "info");
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            ctx.ui.notify(`Sakura 会话查询失败：${sanitizeText(message)}`, "error");
          }
        },
      });
    }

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
