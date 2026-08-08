import assert from "node:assert/strict";
import test from "node:test";

import { buildTraceabilityReport, renderTraceabilityReport } from "../src/workflow/traceability.js";
import { registerTraceabilityTool } from "../src/workflow/traceability-tool.js";
import type { TaskState } from "../src/workflow/types.js";

const state: TaskState = {
  version: 1,
  workspace: "/workspace",
  stage: "implementing",
  requirementRevision: 1,
  requirements: {
    summary: "Fix authentication and add the settings screen.",
    source: "text",
    items: [
      {
        id: "BUG-1",
        kind: "bug",
        title: "修复认证超时",
        scope: ["src/auth"],
        acceptanceCriteria: ["认证请求可以成功完成"],
      },
      {
        id: "FEATURE-1",
        kind: "feature",
        title: "新增设置页面",
        scope: ["src/ui"],
        acceptanceCriteria: ["用户可以保存设置"],
      },
    ],
    questions: [],
  },
  requirementsHash: "requirements-hash",
  confirmedRequirementIds: ["BUG-1", "FEATURE-1"],
  changedFiles: ["src/auth/token.ts", "docs/README.md"],
  plan: {
    version: 1,
    requirementRevision: 1,
    items: [
      { id: "inspect-BUG-1", title: "检查认证", requirementIds: ["BUG-1"], dependsOn: [], status: "completed", milestoneId: "understand", scope: ["src/auth"], kind: "inspect" },
      { id: "implement-BUG-1", title: "实现认证修复", requirementIds: ["BUG-1"], dependsOn: ["inspect-BUG-1"], status: "completed", milestoneId: "implement", scope: ["src/auth"], kind: "implement" },
      { id: "verify-BUG-1", title: "验证认证修复", requirementIds: ["BUG-1"], dependsOn: ["implement-BUG-1"], status: "completed", milestoneId: "verify", scope: ["src/auth"], kind: "test" },
      { id: "implement-FEATURE-1", title: "实现设置页面", requirementIds: ["FEATURE-1"], dependsOn: [], status: "pending", milestoneId: "implement", scope: ["src/ui"], kind: "implement" },
      { id: "review-all", title: "Review 所有变更", requirementIds: ["BUG-1", "FEATURE-1"], dependsOn: ["verify-BUG-1"], status: "pending", milestoneId: "review", scope: ["src/auth", "src/ui"], kind: "review" },
    ],
    updatedAt: "2026-08-05T00:00:00.000Z",
  },
  quality: {
    requirementRevision: 1,
    review: {
      version: 1,
      requirementRevision: 1,
      status: "clean",
      summary: "没有发现问题。",
      changedFiles: ["src/auth/token.ts"],
      findings: [],
      updatedAt: "2026-08-05T00:00:00.000Z",
    },
    checks: {
      status: "passed",
      selectedChecks: ["test"],
      skippedChecks: [],
      diagnostics: [],
      updatedAt: "2026-08-05T00:00:00.000Z",
    },
    impact: {
      version: 1,
      status: "ready",
      changedFiles: ["src/auth/token.ts"],
      affectedFiles: ["src/auth/token.ts"],
      affectedTests: ["test/auth.test.ts"],
      dependencyEdges: [],
      risk: "low",
      confidence: "high",
      fullCheckRequired: false,
      warnings: [],
      updatedAt: "2026-08-05T00:00:00.000Z",
    },
    approval: "not_required",
    updatedAt: "2026-08-05T00:00:00.000Z",
  },
  git: {
    requirementRevision: 1,
    status: "prepared",
    repositoryRoot: "/workspace",
    remoteName: "origin",
    defaultBranch: "main",
    developmentBranch: "sakura/feat/auth",
    syncedCommit: "base",
    preparedAt: "2026-08-05T00:00:00.000Z",
    delivery: {
      status: "committed",
      commitSha: "abc123",
      commitMessage: "fix: authentication timeout",
      changedFiles: ["src/auth/token.ts"],
      committedAt: "2026-08-05T00:00:00.000Z",
    },
  },
  updatedAt: "2026-08-05T00:00:00.000Z",
};

test("builds requirement traces across tasks, changed files, checks, review, and Git delivery", () => {
  const report = buildTraceabilityReport(state, new Date("2026-08-05T01:00:00.000Z"));
  const bug = report.entries.find(({ requirementId }) => requirementId === "BUG-1");

  assert.equal(report.status, "incomplete");
  assert.ok(bug);
  assert.deepEqual(bug.taskIds, ["inspect-BUG-1", "implement-BUG-1", "verify-BUG-1", "review-all"]);
  assert.deepEqual(bug.changedFiles, ["src/auth/token.ts"]);
  assert.deepEqual(bug.reviewFindingIds, []);
  assert.deepEqual(report.affectedTests, ["test/auth.test.ts"]);
  assert.deepEqual(report.selectedChecks, ["test"]);
  assert.equal(report.reviewStatus, "clean");
  assert.equal(report.checkStatus, "passed");
  assert.equal(report.gitDeliveryStatus, "committed");
  assert.equal(report.commitSha, "abc123");
  assert.deepEqual(report.unlinkedChangedFiles, ["docs/README.md"]);
  assert.match(renderTraceabilityReport(report), /需求追踪/);
  assert.match(renderTraceabilityReport(report), /BUG-1/);
  assert.match(renderTraceabilityReport(report), /docs\/README\.md/);
});

test("marks traceability ready only when the plan and quality and delivery evidence are complete", () => {
  const complete = buildTraceabilityReport({ ...state, changedFiles: ["src/auth/token.ts"] }, new Date("2026-08-05T01:00:00.000Z"));
  assert.equal(complete.status, "ready");
  assert.deepEqual(complete.unlinkedChangedFiles, []);

  const missing = structuredClone(state);
  delete missing.requirements;
  delete missing.plan;
  delete missing.quality;
  delete missing.git;
  const missingReport = buildTraceabilityReport(missing, new Date("2026-08-05T01:00:00.000Z"));
  assert.equal(missingReport.status, "incomplete");
  assert.match(missingReport.warnings.join(";"), /需求|任务计划|测试|Git/u);
});

test("uses explicit Review requirement links when a finding file is outside the requirement scope", () => {
  const linked = structuredClone(state);
  linked.changedFiles = ["docs/README.md"];
  linked.quality!.review = {
    version: 1,
    requirementRevision: 1,
    status: "findings",
    summary: "发现与认证需求相关的文档问题。",
    changedFiles: ["docs/README.md"],
    findings: [{
      id: "REV-1",
      category: "issue",
      severity: "medium",
      file: "docs/README.md",
      title: "文档与认证行为不一致",
      reason: "文档没有说明超时行为。",
      impact: "用户可能误解认证失败处理。",
      suggestion: "补充认证超时说明。",
      requirementIds: ["BUG-1"],
    }],
    updatedAt: "2026-08-05T02:00:00.000Z",
  };
  linked.quality!.approval = "required";

  const report = buildTraceabilityReport(linked, new Date("2026-08-05T03:00:00.000Z"));

  assert.deepEqual(report.entries.find(({ requirementId }) => requirementId === "BUG-1")?.reviewFindingIds, ["REV-1"]);
  assert.deepEqual(report.unlinkedReviewFindingIds, []);
});

test("trace_requirements exposes the read-only report without persisting workflow state", async () => {
  const registered = new Map<string, { execute: (...args: never[]) => Promise<{ content: Array<{ type: string; text?: string }>; details?: unknown }> }>();
  registerTraceabilityTool({
    registerTool(tool: { name: string; execute: (...args: never[]) => Promise<{ content: Array<{ type: string; text?: string }>; details?: unknown }> }) {
      registered.set(tool.name, tool);
    },
  } as never, { snapshot: state } as never);

  assert.ok(registered.has("trace_requirements"));
  const result = await registered.get("trace_requirements")!.execute();
  assert.match(result.content[0]?.text ?? "", /需求追踪/);
  assert.equal((result.details as { commitSha?: string }).commitSha, "abc123");
});
