import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { createDevelopmentBranchName } from "./branch.js";
import type { GitPreparationResult, GitWorkspaceService } from "./service.js";
import type { TaskCoordinator } from "../workflow/coordinator.js";
import { sanitizeText } from "../workflow/task-store.js";

const emptyParameters = Type.Object({}, { additionalProperties: false });

export function registerGitTools(pi: ExtensionAPI, coordinator: TaskCoordinator, service: GitWorkspaceService): void {
  pi.registerTool<typeof emptyParameters, GitPreparationResult | { error: string }>({
    name: "prepare_git_workspace",
    label: "Prepare Git Workspace",
    description: "Synchronize the remote default branch with fast-forward-only pull and create the Sakura development branch.",
    parameters: emptyParameters,
    async execute(_toolCallId, _params, signal, _onUpdate, _ctx) {
      try {
        await coordinator.beginGitPreparation();
        const state = coordinator.snapshot;
        if (!state.requirements || !state.plan) {
          throw new Error("Git preparation requires confirmed requirements and a task plan");
        }
        const branch = createDevelopmentBranchName(state.requirements, state.requirementRevision);
        const result = await service.prepare(branch, signal);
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
}

function formatGitPreparation(result: GitPreparationResult): string {
  return [
    "Git 工作区已准备",
    `仓库根目录：${sanitizeText(result.repositoryRoot)}`,
    `远端：${sanitizeText(result.remoteName)} (${sanitizeText(result.remoteUrl)})`,
    `默认分支：${sanitizeText(result.defaultBranch)}`,
    `同步前提交：${result.previousDefaultCommit}`,
    `同步后提交：${result.syncedCommit}`,
    `开发分支：${sanitizeText(result.developmentBranch)}`,
    `当前分支：${sanitizeText(result.currentBranch)}`,
    "工作区：干净",
  ].join("\n");
}
