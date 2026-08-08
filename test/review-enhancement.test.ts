import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { collectReviewSnapshot, runProjectChecks } from "../src/sakura/features/review/service.js";
import { TaskCoordinator } from "../src/sakura/workflow/coordinator.js";
import { TaskStore } from "../src/sakura/workflow/task-store.js";
import type { RequirementDraft, ReviewReport, TaskPlan } from "../src/sakura/workflow/types.js";

const execFile = promisify(execFileCallback);

const requirements: RequirementDraft = {
  summary: "Review enhancement fixture.",
  source: "text",
  items: [{
    id: "FEATURE-1",
    kind: "feature",
    title: "Persist review evidence.",
    scope: ["src/a.ts"],
    acceptanceCriteria: ["Review evidence is persisted."],
  }],
  questions: [],
};

const plan: TaskPlan = {
  version: 1,
  requirementRevision: 1,
  items: [{
    id: "implement",
    title: "Implement review evidence.",
    requirementIds: ["FEATURE-1"],
    dependsOn: [],
    status: "pending",
  }],
  updatedAt: "2026-08-07T00:00:00.000Z",
};

test("runProjectChecks reports an advisory test gap for changed source without a related test", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-review-gap-"));
  try {
    await writeFile(join(workspace, "src-auth.ts"), "export const token = 'ok';\n", "utf8");
    await writeFile(
      join(workspace, "package.json"),
      JSON.stringify({
        name: "review-gap-fixture",
        scripts: {
          check: "node -e \"console.log('check')\"",
          test: "node -e \"console.log('test')\"",
        },
      }),
      "utf8",
    );

    const result = await runProjectChecks(workspace, { changedFiles: ["src-auth.ts"] });

    assert.equal(result.status, "passed");
    assert.ok(result.testGaps.some((gap) => gap.file === "src-auth.ts"));
    assert.match(result.testGaps[0]?.reason ?? "", /测试/u);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("persists review evidence and finding confidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-review-evidence-"));
  const workspace = join(root, "workspace");
  try {
    const coordinator = await TaskCoordinator.load(workspace, new TaskStore(join(root, "tasks")));
    await coordinator.submitRequirements(requirements);
    await coordinator.confirm("确认全部");
    await coordinator.submitPlan(plan);

    const report: ReviewReport = {
      version: 1,
      requirementRevision: 1,
      status: "findings",
      summary: "发现需要确认的实现问题。",
      changedFiles: ["src/a.ts"],
      findings: [{
        id: "REV-1",
        category: "uncertain",
        severity: "medium",
        file: "src/a.ts",
        title: "缺少输入边界校验",
        reason: "当前变更直接使用外部输入。",
        impact: "可能导致异常输入触发运行时错误。",
        suggestion: "补充边界校验并增加回归测试。",
        requirementIds: ["FEATURE-1"],
        confidence: "medium",
        evidence: "src/a.ts:12 的调用链未发现校验。",
      }],
      evidence: {
        requirementIds: ["FEATURE-1"],
        affectedFiles: ["src/a.ts", "src/b.ts"],
        affectedTests: ["test/a.test.ts"],
        selectedChecks: ["check", "test"],
        checkStatus: "passed",
      },
      updatedAt: "2026-08-07T00:01:00.000Z",
    };

    await coordinator.submitReview(report);

    assert.equal(coordinator.snapshot.quality?.review.findings[0]?.confidence, "medium");
    assert.equal(coordinator.snapshot.quality?.review.findings[0]?.evidence, "src/a.ts:12 的调用链未发现校验。");
    assert.deepEqual(coordinator.snapshot.quality?.review.findings[0]?.requirementIds, ["FEATURE-1"]);
    assert.deepEqual(coordinator.snapshot.quality?.review.evidence?.affectedTests, ["test/a.test.ts"]);

    const restored = await TaskCoordinator.load(workspace, new TaskStore(join(root, "tasks")));
    assert.equal(restored.snapshot.quality?.review.findings[0]?.confidence, "medium");
    assert.equal(restored.snapshot.quality?.review.evidence?.checkStatus, "passed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports confirmed requirements that have no Review coverage entry", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-review-coverage-"));
  const workspace = join(root, "workspace");
  try {
    const coordinator = await TaskCoordinator.load(workspace, new TaskStore(join(root, "tasks")));
    await coordinator.submitRequirements(requirements);
    await coordinator.confirm("确认全部");
    await coordinator.submitPlan(plan);

    await coordinator.submitReview({
      version: 1,
      requirementRevision: 1,
      status: "clean",
      summary: "没有发现问题，但未提交逐项覆盖证据。",
      changedFiles: [],
      findings: [],
      coverage: [],
      updatedAt: "2026-08-07T00:01:00.000Z",
    });

    assert.deepEqual(coordinator.snapshot.quality?.review.coverage, []);
    assert.deepEqual(coordinator.snapshot.quality?.review.uncoveredRequirementIds, ["FEATURE-1"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects Review coverage entries for unknown requirements", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-review-coverage-invalid-"));
  const workspace = join(root, "workspace");
  try {
    const coordinator = await TaskCoordinator.load(workspace, new TaskStore(join(root, "tasks")));
    await coordinator.submitRequirements(requirements);
    await coordinator.confirm("确认全部");
    await coordinator.submitPlan(plan);

    await assert.rejects(
      coordinator.submitReview({
        version: 1,
        requirementRevision: 1,
        status: "clean",
        summary: "覆盖项无效。",
        changedFiles: [],
        findings: [],
        coverage: [{
          requirementId: "BUG-99",
          status: "verified",
          evidence: "不存在的需求。",
        }],
        updatedAt: "2026-08-07T00:02:00.000Z",
      }),
      /requirement|需求/i,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects a Review report whose changed-file scope omits a known mutation", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-review-scope-"));
  const workspace = join(root, "workspace");
  try {
    const coordinator = await TaskCoordinator.load(workspace, new TaskStore(join(root, "tasks")));
    await coordinator.submitRequirements(requirements);
    await coordinator.confirm("确认全部");
    await coordinator.submitPlan(plan);
    await coordinator.beginGitPreparation();
    await coordinator.completeGitPreparation({
      repositoryRoot: workspace,
      remoteName: "origin",
      remoteUrl: "https://example.test/sakura.git",
      defaultBranch: "main",
      developmentBranch: "sakura/feat/review-scope",
      previousDefaultCommit: "0".repeat(40),
      syncedCommit: "0".repeat(40),
      currentBranch: "sakura/feat/review-scope",
      preparedAt: "2026-08-07T00:00:00.000Z",
    });
    await coordinator.beginFileMutation("src/a.ts");
    await coordinator.completeFileMutation("src/a.ts");

    await assert.rejects(
      coordinator.submitReview({
        version: 1,
        requirementRevision: 1,
        status: "clean",
        summary: "范围不完整。",
        changedFiles: ["src/b.ts"],
        findings: [],
        updatedAt: "2026-08-07T00:02:00.000Z",
      }),
      /changed-file scope|Review.*范围|changed files/i,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects a Review report when the reviewed diff changes after submission", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-review-fingerprint-"));
  const workspace = join(root, "workspace");
  try {
    await mkdir(workspace, { recursive: true });
    await execFile("git", ["init", "-q"], { cwd: workspace });
    await execFile("git", ["config", "user.email", "test@example.com"], { cwd: workspace });
    await execFile("git", ["config", "user.name", "Sakura Test"], { cwd: workspace });
    await writeFile(join(workspace, "src.ts"), "export const value = 1;\n", "utf8");
    await execFile("git", ["add", "src.ts"], { cwd: workspace });
    await execFile("git", ["commit", "-qm", "initial"], { cwd: workspace });

    const coordinator = await TaskCoordinator.load(workspace, new TaskStore(join(root, "tasks")));
    await coordinator.submitRequirements(requirements);
    await coordinator.confirm("确认全部");
    await coordinator.submitPlan(plan);
    await coordinator.beginGitPreparation();
    await coordinator.completeGitPreparation({
      repositoryRoot: workspace,
      remoteName: "origin",
      remoteUrl: "https://example.test/sakura.git",
      defaultBranch: "main",
      developmentBranch: "sakura/feat/review-fingerprint",
      previousDefaultCommit: "0".repeat(40),
      syncedCommit: "0".repeat(40),
      currentBranch: "sakura/feat/review-fingerprint",
      preparedAt: "2026-08-07T00:00:00.000Z",
    });
    await coordinator.beginFileMutation("src.ts");
    await coordinator.completeFileMutation("src.ts");
    await coordinator.updatePlan({ id: "implement", status: "in_progress" });
    await coordinator.updatePlan({ id: "implement", status: "completed" });
    await writeFile(join(workspace, "src.ts"), "export const value = 2;\n", "utf8");

    const reviewed = await collectReviewSnapshot(workspace);
    await coordinator.submitReview({
      version: 1,
      requirementRevision: 1,
      status: "clean",
      summary: "当前 Diff 已检查。",
      changedFiles: ["src.ts"],
      findings: [],
      diffFingerprint: reviewed.fingerprint,
      updatedAt: "2026-08-07T00:03:00.000Z",
    });
    await coordinator.recordCheckResult({
      status: "passed",
      selectedChecks: ["test"],
      skippedChecks: [],
      checks: [],
      diagnostics: [],
      testGaps: [],
      warnings: [],
    });

    await coordinator.assertGitDeliveryReady("commit");
    await writeFile(join(workspace, "src.ts"), "export const value = 3;\n", "utf8");

    await assert.rejects(coordinator.assertGitDeliveryReady("commit"), /fingerprint|Diff|Review/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
