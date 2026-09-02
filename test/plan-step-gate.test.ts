import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { TaskCoordinator } from "../src/sakura/workflow/coordinator.js";
import { TaskStore } from "../src/sakura/workflow/task-store.js";
import type { GitPreparationResult } from "../src/sakura/features/git/service.js";
import type { RequirementDraft, TaskPlan } from "../src/sakura/workflow/types.js";

const draft: RequirementDraft = {
  summary: "读取项目并修复入口问题。",
  source: "text",
  items: [{
    id: "BUG-1",
    kind: "bug",
    title: "入口命令无法读取项目。",
    scope: ["src/main.ts"],
    acceptanceCriteria: ["入口命令可以正常读取项目。"],
  }],
  questions: [],
};

const typedPlan: TaskPlan = {
  version: 1,
  requirementRevision: 1,
  items: [{
    id: "implement-BUG-1",
    title: "实现 BUG-1",
    requirementIds: ["BUG-1"],
    dependsOn: [],
    status: "pending",
    kind: "implement",
  }],
  updatedAt: "2026-08-08T00:00:00.000Z",
};

const preparedGit = (workspace: string): GitPreparationResult => ({
  repositoryRoot: workspace,
  remoteName: "origin",
  remoteUrl: "https://example.test/sakura.git",
  defaultBranch: "main",
  developmentBranch: "sakura/feat/plan-step-gate-test",
  previousDefaultCommit: "0".repeat(40),
  syncedCommit: "0".repeat(40),
  currentBranch: "sakura/feat/plan-step-gate-test",
  preparedAt: "2026-08-08T00:00:00.000Z",
});

test("typed task plans require the current implementation step before file mutation", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-plan-step-"));
  const workspace = join(root, "workspace");
  const coordinator = await TaskCoordinator.load(workspace, new TaskStore(join(root, "tasks")));

  try {
    await coordinator.submitRequirements(draft);
    await coordinator.confirm("全部确认");
    await coordinator.submitPlan(typedPlan);
    await coordinator.beginGitPreparation();
    await coordinator.completeGitPreparation(preparedGit(workspace));

    await assert.rejects(coordinator.beginFileMutation("src/main.ts"), /当前任务步骤|in_progress|步骤/u);
    await coordinator.updatePlan({ id: "implement-BUG-1", status: "in_progress" });
    await coordinator.beginFileMutation("src/main.ts");
    await coordinator.completeFileMutation("src/main.ts");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
