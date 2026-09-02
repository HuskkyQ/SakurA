import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { modelReference } from "./model-config.js";
import { isSakuraFallbackEligibleError } from "./model-routing.js";
import { createSakuraStartupHeader } from "./startup-ui.js";
import { decideToolCall, isSakuraMutationTool } from "../sakura/workflow/policy.js";
import { sanitizeText } from "../sakura/workflow/state/index.js";
import type { GitApprovalOperation } from "../sakura/workflow/types.js";
import type { SakuraPiExtensionContext } from "./types.js";

const CONFIRMATION_INPUT = /(?:全部确认|确认全部|确认(?:\s+(?:(?:BUG|FEATURE|NFR)-\d+))+)/u;
const PATH_TOOLS = new Set(["read", "edit", "write", "grep", "find", "ls"]);

export function registerSakuraLifecycle(pi: ExtensionAPI, context: SakuraPiExtensionContext): void {
  if (context.options.applyStartupUiSettings || context.options.startupSkillNames) {
    pi.on("session_start", async (_event, ctx) => {
      context.options.applyStartupUiSettings?.();
      if (ctx.mode !== "tui") return;
      if (!context.options.startupSkillNames) return;
      const skillNames = context.options.startupSkillNames?.() ?? [];
      ctx.ui.setHeader((_tui, theme) => createSakuraStartupHeader(skillNames, theme));
    });
  }

  if (context.options.traceStore) {
      pi.on("before_agent_start", async (event) => {
        try {
          if (!context.state.activeTrace || (context.state.activeTrace.summary.status !== "running")) {
            context.state.activeTrace = await context.options.traceStore!.start(context.workspacePath, event.prompt);
            context.state.traceOutcome = "completed";
            context.state.traceOutcomeReason = undefined;
          }
          await context.checkpointTrace("before_agent_start");
        } catch {
          // Keep the Agent Loop available if the optional local trace store is unavailable.
        }
      });
    }

    pi.on("agent_start", async (_event, ctx) => {
      context.stopLoopGuard();
      context.loopGuard.start();
      context.state.loopTimer = setTimeout(() => {
        ctx.ui.notify("Sakura 已达到单次任务的最长运行时间，已停止当前 Agent Loop。", "warning");
        ctx.abort();
      }, context.loopLimits.maxDurationMs);
      context.state.loopTimer.unref?.();
      await context.recordTrace((run) => run.record("agent_started", {}));
    });

    pi.on("turn_start", async (event, ctx) => {
      const reason = context.loopGuard.beginTurn();
      if (reason) {
        context.state.traceOutcome = "paused";
        context.state.traceOutcomeReason = reason;
        await context.recordTrace((run) => run.pause(reason));
        ctx.ui.notify(`Sakura 已停止当前 Agent Loop：${sanitizeText(reason)}。`, "warning");
        ctx.abort();
        return;
      }
      await context.recordTrace((run) => run.record("turn_started", { turnIndex: event.turnIndex }));
      await context.checkpointTrace("turn");
    });

    if (context.options.modelRouting && context.options.modelController) {
      pi.on("before_agent_start", async (event, ctx) => {
        const prompt = event.prompt.trim();
        if (context.state.retryingWithFallback) {
          context.state.retryingWithFallback = false;
          context.state.routedPrompt = prompt;
          return;
        }
        if (prompt !== context.state.routedPrompt) {
          context.state.routedPrompt = prompt;
          context.state.attemptedFallbacks.clear();
        }
        const selected = context.options.modelRouting!.selectRoute(prompt, ctx.modelRegistry.getAvailable(), ctx.model);
        if (!selected) return;
        try {
          await context.options.modelController!.setModel(selected);
          ctx.ui.notify(`Sakura 自动路由到：${selected.provider}/${selected.id}。`, "info");
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`Sakura 自动路由失败，保留当前模型：${sanitizeText(message)}`, "warning");
        }
      });
    }

    pi.on("agent_end", async (event, ctx) => {
      context.stopLoopGuard();
      const failed = [...event.messages].reverse().find((message) =>
        message.role === "assistant" && message.stopReason === "error",
      );
      const aborted = [...event.messages].reverse().find((message) =>
        message.role === "assistant" && message.stopReason === "aborted",
      );
      if (context.state.activeTrace && context.state.activeTrace.summary.status !== "cancelled") {
        if (failed && failed.role === "assistant") {
          context.state.traceOutcome = "failed";
          context.state.traceOutcomeReason = failed.errorMessage ?? "Agent Loop failed";
        } else if (aborted) {
          context.state.traceOutcome = "paused";
          context.state.traceOutcomeReason = "Agent Loop aborted";
        } else {
          context.state.traceOutcome = "completed";
          context.state.traceOutcomeReason = undefined;
        }
        await context.recordTrace((run) => run.record("agent_end", {
          outcome: context.state.traceOutcome,
          ...(context.state.traceOutcomeReason === undefined ? {} : { reason: context.state.traceOutcomeReason }),
        }));
      }

      if (!context.options.modelRouting || !context.options.modelController) return;

      if (!failed || failed.role !== "assistant" || !isSakuraFallbackEligibleError(failed.errorMessage)) {
        if (!failed) context.state.attemptedFallbacks.clear();
        return;
      }

      const lastUser = [...event.messages].reverse().find((message) => message.role === "user");
      if (!lastUser) return;
      const prompt = textFromUserContent(lastUser.content);
      if (!prompt) return;
      if (prompt !== context.state.routedPrompt) {
        context.state.routedPrompt = prompt;
        context.state.attemptedFallbacks.clear();
      }
      if (ctx.model) context.state.attemptedFallbacks.add(modelReference(ctx.model));
      const fallback = context.options.modelRouting.selectFallback(
        ctx.model,
        ctx.modelRegistry.getAvailable(),
        context.state.attemptedFallbacks,
      );
      if (!fallback) return;

      context.state.attemptedFallbacks.add(modelReference(fallback));
      try {
        await context.options.modelController.setModel(fallback);
        context.state.retryingWithFallback = true;
        ctx.ui.notify(`当前模型请求失败，Sakura 将使用备用模型重试：${fallback.provider}/${fallback.id}。`, "warning");
        pi.sendUserMessage(lastUser.content, { deliverAs: "followUp" });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`备用模型切换失败：${sanitizeText(message)}`, "error");
      }
    });
    pi.on("agent_settled", async () => {
      context.stopLoopGuard();
      if (!context.state.activeTrace) return;
      if (context.state.activeTrace.summary.status === "cancelled" || context.state.activeTrace.summary.status === "paused") return;
      await context.checkpointTrace("settled", context.state.traceOutcomeReason);
      if (context.state.traceOutcome === "failed") {
        await context.recordTrace((run) => run.fail(context.state.traceOutcomeReason ?? "Agent Loop failed"));
      } else if (context.state.traceOutcome === "paused") {
        await context.recordTrace((run) => run.pause(context.state.traceOutcomeReason ?? "Agent Loop paused"));
      } else {
        await context.recordTrace((run) => run.complete());
      }
    });

    if (context.options.persistModelSettings) {
      pi.on("model_select", async (_event, ctx) => {
        try {
          await context.options.persistModelSettings!();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`模型已切换，但 Sakura 配置未能保存：${sanitizeText(message)}`, "error");
        }
      });
    }

    pi.on("input", async (event) => {
      const text = typeof event?.text === "string" ? event.text.trim() : "";
      const gitApproval = parseGitApprovalInput(text);
      const activeLease = context.coordinator.snapshot.multiAgentLease;
      if (activeLease && (gitApproval || isReviewApprovalInput(text) || isConfirmationInput(text))) {
        const images = Array.isArray(event.images) ? event.images : undefined;
        if (event.source !== "interactive" && event.source !== "rpc") return { action: "handled" };
        return {
          action: "transform",
          text: `[Sakura 暂不接受工作流确认：Multi-agent batch ${activeLease.batchId} 正在运行，请等待全部子会话结束。]`,
          ...(images ? { images } : {}),
        };
      }
      if (gitApproval) {
        if (event.source !== "interactive" && event.source !== "rpc") return { action: "handled" };
        const images = Array.isArray(event.images) ? event.images : undefined;
        try {
          await context.coordinator.approveGitDelivery(gitApproval.operation);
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
          await context.coordinator.approveReview();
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
        const result = await context.coordinator.confirm(text);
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
      context.state.coSubmittedMutationCallIds.clear();

      const toolCalls = event.message.content.filter((entry) => entry.type === "toolCall");
      if (!toolCalls.some((call) => call.name === "submit_requirements" || call.name === "suggest_plan" || call.name === "submit_plan" || call.name === "update_plan" || call.name === "review_changes" || call.name === "trace_requirements" || call.name === "task_readiness" || call.name === "run_checks" || call.name === "submit_review" || call.name === "prepare_git_workspace" || call.name === "git_commit_preview" || call.name === "git_commit" || call.name === "git_push" || call.name === "git_create_pr" || call.name === "git_merge_pr" || call.name === "git_rollback")) return;
      for (const call of toolCalls) {
        if (call.name === "edit" || call.name === "write" || call.name === "bash") {
          context.state.coSubmittedMutationCallIds.add(call.id);
        }
      }
    });

    pi.on("turn_end", async () => {
      context.state.coSubmittedMutationCallIds.clear();
      context.state.inFlightMutations.clear();
    });

    pi.on("tool_call", async (event) => {
      try {
        await context.coordinator.refresh();
      } catch {
        await context.recordTrace((run) => run.record("tool_call_blocked", {
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          reason: "Unable to refresh Sakura workflow state",
        }));
        return {
          block: true,
          reason: "Unable to refresh Sakura workflow state; tool execution is blocked",
        };
      }

      const activeLease = context.coordinator.snapshot.multiAgentLease;
      if (activeLease && isSakuraMutationTool(event.toolName)) {
        const reason = `Multi-agent batch ${activeLease.batchId} freezes mutations until all child sessions settle`;
        await context.recordTrace((run) => run.record("tool_call_blocked", {
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          reason,
        }));
        return { block: true, reason };
      }

      if (context.state.coSubmittedMutationCallIds.delete(event.toolCallId)) {
        await context.recordTrace((run) => run.record("tool_call_blocked", {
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
      await context.recordTrace((run) => run.record("tool_call_started", {
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        input,
      }));
      // This guards direct model tool misuse, not filesystem TOCTOU races or a system sandbox.
      if (PATH_TOOLS.has(event.toolName) && !await hasWorkspacePaths(context.workspacePath, context.workspaceRealPath, input)) {
        await context.recordTrace((run) => run.record("tool_call_blocked", {
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          reason: "File paths must remain within the Sakura workspace",
        }));
        return { block: true, reason: "File paths must remain within the Sakura workspace" };
      }

      const snapshot = context.coordinator.snapshot;
      const decision = decideToolCall(snapshot.stage, event.toolName, input, snapshot.plan !== undefined, snapshot.quality?.approval ?? "not_required", snapshot.git?.status ?? "not_prepared", snapshot.git?.delivery?.status ?? "ready", snapshot.git?.delivery?.inFlight !== undefined);
      if (!decision.allowed) {
        await context.recordTrace((run) => run.record("tool_call_blocked", {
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
          await context.gitService.verify({
            requirementRevision: git.requirementRevision,
            repositoryRoot: git.repositoryRoot,
            remoteName: git.remoteName,
            defaultBranch: git.defaultBranch,
            developmentBranch: git.developmentBranch,
            syncedCommit: git.syncedCommit,
          });
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          await context.coordinator.blockGitPreparation(reason).catch(() => undefined);
          await context.recordTrace((run) => run.record("tool_call_blocked", {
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
          ? await workspaceRelativePath(context.workspacePath, context.workspaceRealPath, path)
          : undefined;
        if (!relativePath) {
          await context.recordTrace((run) => run.record("tool_call_blocked", {
            toolName: event.toolName,
            toolCallId: event.toolCallId,
            reason: "File paths must remain within the Sakura workspace",
          }));
          return { block: true, reason: "File paths must remain within the Sakura workspace" };
        }
        try {
          await context.coordinator.beginFileMutation(relativePath);
        } catch (error) {
          const reason = mutationStepReason(error);
          await context.recordTrace((run) => run.record("tool_call_blocked", {
            toolName: event.toolName,
            toolCallId: event.toolCallId,
            reason,
          }));
          return {
            block: true,
            reason: reason === "Unable to persist the Sakura mutation barrier"
              ? `${reason}; file mutation is blocked`
              : reason,
          };
        }
        context.state.inFlightMutations.set(event.toolCallId, { kind: "file", path: relativePath });
      } else if (event.toolName === "bash") {
        try {
          await context.coordinator.beginBashMutation();
        } catch (error) {
          const reason = mutationStepReason(error);
          await context.recordTrace((run) => run.record("tool_call_blocked", {
            toolName: event.toolName,
            toolCallId: event.toolCallId,
            reason,
          }));
          return {
            block: true,
            reason: reason === "Unable to persist the Sakura mutation barrier"
              ? `${reason}; command execution is blocked`
              : reason,
          };
        }
        context.state.inFlightMutations.set(event.toolCallId, { kind: "bash" });
      }
      return undefined;
    });

    pi.on("tool_result", async (event) => {
      let content = event.content?.map((entry) =>
        entry.type === "text" ? { ...entry, text: sanitizeText(entry.text) } : entry
      );
      const details = sanitizeToolResultDetails(event.details);
      await context.recordTrace((run) => run.record("tool_call_finished", {
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        isError: event.isError,
        ...(details === undefined ? {} : { details }),
      }));
      const mutation = context.state.inFlightMutations.get(event.toolCallId);
      context.state.inFlightMutations.delete(event.toolCallId);
      if (mutation && !event.isError) {
        try {
          if (mutation.kind === "file") {
            await context.coordinator.completeFileMutation(mutation.path);
          } else {
            await context.coordinator.completeBashMutation();
          }
        } catch {
          content = [{
            type: "text",
            text: "Sakura could not persist mutation completion; further mutations remain blocked.",
          }];
          await context.checkpointTrace("after_tool", "修改完成状态未能持久化");
          return { content, details, isError: true };
        }
      }
      await context.checkpointTrace("after_tool", event.isError ? "工具调用失败" : undefined);
      return content || details !== undefined ? { content, details } : undefined;
    });
}

function sanitizeToolResultDetails(value: unknown, ancestors = new WeakSet<object>()): unknown {
  if (typeof value === "string") return sanitizeText(value);
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value !== "object") return null;
  if (value instanceof Date || value instanceof Uint8Array) return value;
  if (value instanceof URL) return sanitizeText(value.href);
  if (ancestors.has(value)) return null;

  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map((entry) => sanitizeToolResultDetails(entry, ancestors));
    if (value instanceof Error) {
      const sanitized: Record<string, unknown> = { name: sanitizeText(value.name), message: sanitizeText(value.message) };
      if (value.cause !== undefined) sanitized.cause = sanitizeToolResultDetails(value.cause, ancestors);
      return sanitized;
    }
    if (value instanceof Map) {
      return [...value.entries()].map(([key, entry]) => [
        sanitizeToolResultDetails(key, ancestors),
        sanitizeToolResultDetails(entry, ancestors),
      ]);
    }
    if (value instanceof Set) return [...value].map((entry) => sanitizeToolResultDetails(entry, ancestors));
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

function mutationStepReason(error: unknown): string {
  const message = error instanceof Error ? sanitizeText(error.message) : "";
  return message.includes("当前任务步骤未就绪")
    ? message
    : "Unable to persist the Sakura mutation barrier";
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
