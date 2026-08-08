import { Type, type Static } from "typebox";

import type { SakuraToolRegistry } from "../../core/ports/index.js";
import { createDevelopmentBranchName } from "./branch.js";
import type {
  GitCommitPreview,
  GitCommitResult,
  GitDeliveryService,
  GitMergeResult,
  GitPreparationResult,
  GitPullRequestResult,
  GitPushResult,
  GitRollbackResult,
  GitStatusResult,
  GitWorkspaceService,
} from "./service.js";
import type { GitApprovalOperation } from "../../workflow/types.js";
import type { TaskCoordinator } from "../../workflow/coordinator.js";
import { sanitizeText } from "../../workflow/state/index.js";

const emptyParameters = Type.Object({}, { additionalProperties: false });
const commitParameters = Type.Object({
  message: Type.String({ minLength: 1, maxLength: 200 }),
}, { additionalProperties: false });
const pullRequestParameters = Type.Object({
  title: Type.String({ minLength: 1, maxLength: 300 }),
  body: Type.String({ minLength: 1, maxLength: 20_000 }),
}, { additionalProperties: false });
const mergeParameters = Type.Object({
  number: Type.Integer({ minimum: 1 }),
}, { additionalProperties: false });
const rollbackParameters = Type.Object({
  commitSha: Type.String({ pattern: "^[0-9a-f]{40}(?:[0-9a-f]{24})?$" }),
}, { additionalProperties: false });

export function registerGitTools(registry: SakuraToolRegistry, coordinator: TaskCoordinator, service: GitWorkspaceService): void {
  registry.registerTool<Static<typeof emptyParameters>, GitPreparationResult | { error: string }>({
    name: "prepare_git_workspace",
    label: "Prepare Git Workspace",
    description: "Synchronize the remote default branch with fast-forward-only pull and create the Sakura development branch.",
    parameters: emptyParameters,
    async execute({ context }) {
      try {
        await coordinator.beginGitPreparation();
        const state = coordinator.snapshot;
        if (!state.requirements || !state.plan) {
          throw new Error("Git preparation requires confirmed requirements and a task plan");
        }
        const branch = createDevelopmentBranchName(state.requirements, state.requirementRevision);
        const result = await service.prepare(branch, context.signal);
        await coordinator.completeGitPreparation(result);
        return {
          content: [{ type: "text" as const, text: formatGitPreparation(result) }],
          details: result,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await coordinator.failGitPreparation(message).catch(() => undefined);
        return {
          content: [{ type: "text" as const, text: `Git 工作区准备失败：${sanitizeText(message)}` }],
          details: { error: sanitizeText(message) },
          isError: true,
        };
      }
    },
  });

  registry.registerTool<Static<typeof emptyParameters>>({
    name: "git_status",
    label: "Git Status",
    description: "Show the current Sakura Git branch, changed files, remote, and ahead/behind status without modifying the repository.",
    parameters: emptyParameters,
    async execute() {
      const delivery = requireDeliveryService(service);
      const result = await delivery.status(toSnapshot(coordinator));
      return { content: [{ type: "text" as const, text: formatGitStatus(result) }], details: result };
    },
  });

  registry.registerTool<Static<typeof emptyParameters>>({
    name: "git_commit_preview",
    label: "Git Commit Preview",
    description: "Show the files and diff stat that would be committed after Review and automated checks.",
    parameters: emptyParameters,
    async execute() {
      const delivery = requireDeliveryService(service);
      await coordinator.assertGitDeliveryReady("commit");
      const result = await delivery.previewCommit(toSnapshot(coordinator));
      return { content: [{ type: "text" as const, text: formatCommitPreview(result) }], details: result };
    },
  });

  registry.registerTool<Static<typeof commitParameters>>({
    name: "git_commit",
    label: "Git Commit",
    description: "Create a commit only after the user has explicitly entered 确认提交.",
    parameters: commitParameters,
    async execute({ params, context }) {
      const delivery = requireDeliveryService(service);
      await coordinator.assertGitDeliveryReady("commit");
      if (!hasApproval(coordinator, "commit")) return approvalRequired("提交", "确认提交");
      const result = await executeGitDelivery(coordinator, "commit", () => delivery.commit(toSnapshot(coordinator), params.message, context.signal), (value) => coordinator.recordGitCommit(value));
      return { content: [{ type: "text" as const, text: formatGitCommit(result) }], details: result };
    },
  });

  registry.registerTool<Static<typeof emptyParameters>>({
    name: "git_push",
    label: "Git Push",
    description: "Push only the prepared Sakura development branch after the user has explicitly entered 确认推送.",
    parameters: emptyParameters,
    async execute({ context }) {
      const delivery = requireDeliveryService(service);
      await coordinator.assertGitDeliveryReady("push");
      if (!hasApproval(coordinator, "push")) return approvalRequired("推送", "确认推送");
      const result = await executeGitDelivery(coordinator, "push", () => delivery.push(toSnapshot(coordinator), context.signal), (value) => coordinator.recordGitPush(value));
      return { content: [{ type: "text" as const, text: formatGitPush(result) }], details: result };
    },
  });

  registry.registerTool<Static<typeof pullRequestParameters>>({
    name: "git_create_pr",
    label: "Create Pull Request",
    description: "Create a GitHub Pull Request from the pushed Sakura development branch after 确认创建 PR.",
    parameters: pullRequestParameters,
    async execute({ params, context }) {
      const delivery = requireDeliveryService(service);
      await coordinator.assertGitDeliveryReady("create_pr");
      if (!hasApproval(coordinator, "create_pr")) return approvalRequired("创建 PR", "确认创建 PR");
      const result = await executeGitDelivery(coordinator, "create_pr", () => delivery.createPullRequest(toSnapshot(coordinator), params.title, params.body, context.signal), (value) => coordinator.recordGitPullRequest(value));
      return { content: [{ type: "text" as const, text: formatPullRequest(result) }], details: result };
    },
  });

  registry.registerTool<Static<typeof mergeParameters>>({
    name: "git_merge_pr",
    label: "Merge Pull Request",
    description: "Squash-merge the persisted Pull Request only after the user has explicitly entered 确认合并.",
    parameters: mergeParameters,
    async execute({ params, context }) {
      const delivery = requireDeliveryService(service);
      await coordinator.assertGitDeliveryReady("merge");
      if (!hasApproval(coordinator, "merge")) return approvalRequired("合并", "确认合并");
      const result = await executeGitDelivery(coordinator, "merge", () => delivery.mergePullRequest(toSnapshot(coordinator), params.number, context.signal), (value) => coordinator.recordGitMerge(value));
      return { content: [{ type: "text" as const, text: formatGitMerge(result) }], details: result };
    },
  });

  registry.registerTool<Static<typeof rollbackParameters>>({
    name: "git_rollback",
    label: "Git Rollback",
    description: "Create a revert commit for a merged delivery only after the user has explicitly entered 确认回滚.",
    parameters: rollbackParameters,
    async execute({ params, context }) {
      const delivery = requireDeliveryService(service);
      await coordinator.assertGitDeliveryReady("rollback");
      if (!hasApproval(coordinator, "rollback")) return approvalRequired("回滚", "确认回滚");
      const result = await executeGitDelivery(coordinator, "rollback", () => delivery.rollback(toSnapshot(coordinator), params.commitSha, context.signal), (value) => coordinator.recordGitRollback(value));
      return { content: [{ type: "text" as const, text: formatGitRollback(result) }], details: result };
    },
  });
}

function requireDeliveryService(service: GitWorkspaceService): GitDeliveryService {
  const candidate = service as Partial<GitDeliveryService>;
  if (typeof candidate.status !== "function"
    || typeof candidate.previewCommit !== "function"
    || typeof candidate.commit !== "function"
    || typeof candidate.push !== "function"
    || typeof candidate.createPullRequest !== "function"
    || typeof candidate.mergePullRequest !== "function"
    || typeof candidate.rollback !== "function") {
    throw new Error("Sakura Git delivery service is unavailable");
  }
  return service as GitDeliveryService;
}

function toSnapshot(coordinator: TaskCoordinator) {
  const git = coordinator.snapshot.git;
  if (!git || git.status !== "prepared" || !git.repositoryRoot || !git.remoteName || !git.defaultBranch || !git.developmentBranch || !git.syncedCommit) {
    throw new Error("Git 工作区尚未准备完成");
  }
  return {
    requirementRevision: git.requirementRevision,
    repositoryRoot: git.repositoryRoot,
    remoteName: git.remoteName,
    defaultBranch: git.defaultBranch,
    developmentBranch: git.developmentBranch,
    syncedCommit: git.syncedCommit,
  };
}

function hasApproval(coordinator: TaskCoordinator, operation: GitApprovalOperation): boolean {
  return coordinator.snapshot.git?.delivery?.approval?.operation === operation;
}

function approvalRequired(operation: string, input: string) {
  return {
    content: [{ type: "text" as const, text: `Git ${operation} 需要用户确认。请让用户输入“${input}”后再次调用此工具。` }],
    details: { approvalRequired: true, operation },
  };
}

async function executeGitDelivery<T>(
  coordinator: TaskCoordinator,
  operation: GitApprovalOperation,
  action: () => Promise<T>,
  record: (result: T) => Promise<void>,
): Promise<T> {
  await coordinator.beginGitDelivery(operation);
  try {
    const result = await action();
    await record(result);
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await coordinator.failGitDelivery(message).catch(() => undefined);
    throw error;
  }
}

function formatGitPreparation(result: GitPreparationResult): string {
  return [
    "Git 工作区已准备",
    "仓库根目录：<workspace>",
    `远端：${sanitizeText(result.remoteName)} (${sanitizeText(result.remoteUrl)})`,
    `默认分支：${sanitizeText(result.defaultBranch)}`,
    `同步前提交：${result.previousDefaultCommit}`,
    `同步后提交：${result.syncedCommit}`,
    `开发分支：${sanitizeText(result.developmentBranch)}`,
    `当前分支：${sanitizeText(result.currentBranch)}`,
    "工作区：干净",
  ].join("\n");
}

function formatGitStatus(result: GitStatusResult): string {
  return [
    "Git 状态",
    `分支：${sanitizeText(result.currentBranch)}`,
    `远端：${sanitizeText(result.remoteName)} (${sanitizeText(result.remoteUrl)})`,
    `工作区：${result.clean ? "干净" : "有未提交修改"}`,
    `领先/落后：${result.ahead}/${result.behind}`,
    `HEAD：${result.headCommit}`,
    `变更文件：${result.changedFiles.join(", ") || "无"}`,
  ].join("\n");
}

function formatCommitPreview(result: GitCommitPreview): string {
  return [
    "Commit 预览",
    `分支：${sanitizeText(result.branch)}`,
    `变更文件：${result.changedFiles.join(", ")}`,
    `Diff 统计：${result.diffStat || "(无统计)"}`,
    "请向用户展示上述内容，并在用户输入“确认提交”后调用 git_commit。",
  ].join("\n");
}

function formatGitCommit(result: GitCommitResult): string {
  return ["Git commit 已创建", `分支：${sanitizeText(result.branch)}`, `提交：${result.commitSha}`, `说明：${sanitizeText(result.message)}`, `文件：${result.changedFiles.join(", ")}`].join("\n");
}

function formatGitPush(result: GitPushResult): string {
  return ["开发分支已推送", `远端：${sanitizeText(result.remoteName)} (${sanitizeText(result.remoteUrl)})`, `分支：${sanitizeText(result.branch)}`, `提交：${result.commitSha}`].join("\n");
}

function formatPullRequest(result: GitPullRequestResult): string {
  return ["Pull Request 已创建", `编号：#${result.number}`, `地址：${sanitizeText(result.url)}`, `分支：${sanitizeText(result.headBranch)} → ${sanitizeText(result.baseBranch)}`].join("\n");
}

function formatGitMerge(result: GitMergeResult): string {
  return ["Pull Request 已合并", `编号：#${result.number}`, `合并提交：${result.commitSha}`].join("\n");
}

function formatGitRollback(result: GitRollbackResult): string {
  return ["回滚 commit 已创建", `目标提交：${result.revertedCommitSha}`, `回滚提交：${result.rollbackCommitSha}`, `分支：${sanitizeText(result.branch)}`].join("\n");
}
