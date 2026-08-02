import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

import { GitService, type GitWorkspaceService } from "../git/service.js";
import { registerGitTools } from "../git/tool.js";
import { registerProjectTool } from "../project-analysis/tool.js";
import { renderRequirements } from "../requirements/render.js";
import { registerRequirementsTool } from "../requirements/tool.js";
import { registerWebTools } from "../network/tool.js";
import { registerReviewTools } from "../review/tool.js";
import { TaskCoordinator } from "./coordinator.js";
import { getLoopGuardOptions, LoopGuard, type LoopGuardOptions } from "./loop-guard.js";
import { renderTaskPlan } from "./plan.js";
import { registerPlanTools } from "./plan-tool.js";
import { decideToolCall } from "./policy.js";
import { sanitizeText } from "./task-store.js";
import { SakuraThemeSelector } from "./theme-selector.js";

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
  loopLimits?: LoopGuardOptions;
  gitService?: GitWorkspaceService;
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

    registerProjectTool(pi, workspacePath);
    registerRequirementsTool(pi, coordinator);
    registerPlanTools(pi, coordinator);
    registerWebTools(pi);
    registerReviewTools(pi, workspacePath, coordinator);
    registerGitTools(pi, coordinator, gitService);

    const stopLoopGuard = () => {
      if (loopTimer !== undefined) clearTimeout(loopTimer);
      loopTimer = undefined;
      loopGuard.stop();
    };

    pi.on("agent_start", async (_event, ctx) => {
      stopLoopGuard();
      loopGuard.start();
      loopTimer = setTimeout(() => {
        ctx.ui.notify("Sakura 已达到单次任务的最长运行时间，已停止当前 Agent Loop。", "warning");
        ctx.abort();
      }, (options.loopLimits ?? getLoopGuardOptions()).maxDurationMs);
      loopTimer.unref?.();
    });

    pi.on("turn_start", async (_event, ctx) => {
      const reason = loopGuard.beginTurn();
      if (!reason) return;
      ctx.ui.notify(`Sakura 已停止当前 Agent Loop：${reason}。`, "warning");
      ctx.abort();
    });

    pi.on("agent_end", async () => stopLoopGuard());
    pi.on("agent_settled", async () => stopLoopGuard());

    pi.registerCommand("sakura-status", {
      description: "Show the current Sakura workflow status",
      handler: async (_args, ctx) => {
        const state = coordinator.snapshot;
        const lines = [
          `阶段：${state.stage}`,
          `需求版本：${state.requirementRevision}`,
          `确认 ID：${state.confirmedRequirementIds.join(", ") || "无"}`,
        `已修改：${state.changedFiles.join(", ") || "无"}`,
        ];
        if (state.requirements) lines.push("", renderRequirements(state.requirements));
        if (state.plan) lines.push("", renderTaskPlan(state.plan));
        if (state.quality) {
          lines.push(
            "",
            `Review：${state.quality.review.status}；确认门禁：${state.quality.approval}`,
            `自动检查：${state.quality.checks.status}；已选：${state.quality.checks.selectedChecks.join(", ") || "无"}`,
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
        }
        ctx.ui.notify(lines.join("\n"), "info");
      },
    });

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
          ctx.ui.notify(`Failed to change theme: ${result.error ?? "unknown error"}`, "error");
          return;
        }

        ctx.ui.notify(`Theme changed to ${selected}.`, "info");
        try {
          await options.persistThemeSettings();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`Theme changed for this session but could not be saved: ${message}`, "error");
        }
      },
    });

    pi.on("input", async (event) => {
      const text = typeof event?.text === "string" ? event.text.trim() : "";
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
      if (!toolCalls.some((call) => call.name === "submit_requirements" || call.name === "submit_plan" || call.name === "update_plan" || call.name === "review_changes" || call.name === "run_checks" || call.name === "submit_review" || call.name === "prepare_git_workspace")) return;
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
        return {
          block: true,
          reason: "Unable to refresh Sakura workflow state; tool execution is blocked",
        };
      }

      if (coSubmittedMutationCallIds.delete(event.toolCallId)) {
        return {
          block: true,
          reason: "Mutations cannot run in the same response as a workflow submission or validation",
        };
      }

      const input: Record<string, unknown> = isRecord(event?.input) ? event.input : {};
      // This guards direct model tool misuse, not filesystem TOCTOU races or a system sandbox.
      if (PATH_TOOLS.has(event.toolName) && !await hasWorkspacePaths(workspacePath, workspaceRealPath, input)) {
        return { block: true, reason: "File paths must remain within the Sakura workspace" };
      }

      const snapshot = coordinator.snapshot;
      const decision = decideToolCall(snapshot.stage, event.toolName, input, snapshot.plan !== undefined, snapshot.quality?.approval ?? "not_required", snapshot.git?.status ?? "not_prepared");
      if (!decision.allowed) {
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
          return { block: true, reason: "Git 工作区状态已变化，Sakura 已阻止本次修改，请重新准备开发分支" };
        }
      }

      if (event.toolName === "edit" || event.toolName === "write") {
        const path = input.path;
        const relativePath = typeof path === "string"
          ? await workspaceRelativePath(workspacePath, workspaceRealPath, path)
          : undefined;
        if (!relativePath) {
          return { block: true, reason: "File paths must remain within the Sakura workspace" };
        }
        try {
          await coordinator.beginFileMutation(relativePath);
        } catch {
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
          return { content, details, isError: true };
        }
      }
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
