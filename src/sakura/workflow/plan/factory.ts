import type { RequirementDraft, TaskPlan, TaskPlanItem } from "../types.js";

export function createTaskPlanFromRequirements(
  requirements: RequirementDraft,
  requirementRevision: number,
  now = new Date(),
): TaskPlan {
  if (!Number.isSafeInteger(requirementRevision) || requirementRevision < 1) {
    throw new Error("Task plan requirementRevision must be a positive integer");
  }
  if (requirements.items.length === 0) throw new Error("Task plan requires at least one requirement");
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error("Task plan timestamp is invalid");

  const requirementIds = requirements.items.map((item) => item.id);
  const items: TaskPlanItem[] = [];
  const inspectTaskIds: string[] = [];
  const implementationTaskIds: string[] = [];
  const verificationTaskIds: string[] = [];
  const allScope = new Set<string>();

  for (const requirement of requirements.items) {
    for (const path of requirement.scope) allScope.add(path);
    const inspectId = `inspect-${requirement.id}`;
    const implementationId = `implement-${requirement.id}`;
    const verificationId = `verify-${requirement.id}`;
    inspectTaskIds.push(inspectId);
    implementationTaskIds.push(implementationId);
    verificationTaskIds.push(verificationId);
    items.push(
      {
        id: inspectId,
        title: `检查：${requirement.title}`,
        requirementIds: [requirement.id],
        dependsOn: [],
        status: "pending",
        milestoneId: "understand",
        kind: "inspect",
        scope: [...requirement.scope],
        acceptanceCriteria: ["已记录现状、依赖和影响范围"],
      },
      {
        id: implementationId,
        title: `实现：${requirement.title}`,
        requirementIds: [requirement.id],
        dependsOn: [inspectId],
        status: "pending",
        milestoneId: "implement",
        kind: "implement",
        scope: [...requirement.scope],
        acceptanceCriteria: [...requirement.acceptanceCriteria],
      },
      {
        id: verificationId,
        title: `验证：${requirement.title}`,
        requirementIds: [requirement.id],
        dependsOn: [implementationId],
        status: "pending",
        milestoneId: "verify",
        kind: "test",
        scope: [...requirement.scope],
        acceptanceCriteria: ["相关自动化检查通过"],
      },
    );
  }

  items.push({
    id: "review-all",
    title: "汇总所有需求的 Review 与交付状态",
    requirementIds,
    dependsOn: verificationTaskIds,
    status: "pending",
    milestoneId: "review",
    kind: "review",
    scope: [...allScope],
    acceptanceCriteria: ["Review 报告已生成且不存在未确认问题"],
  });

  return {
    version: 1,
    requirementRevision,
    items,
    milestones: [
      { id: "understand", title: "理解与影响分析", requirementIds, taskIds: inspectTaskIds, status: "pending" },
      { id: "implement", title: "实现需求变更", requirementIds, taskIds: implementationTaskIds, status: "pending" },
      { id: "verify", title: "测试与回归验证", requirementIds, taskIds: verificationTaskIds, status: "pending" },
      { id: "review", title: "Review 与交付准备", requirementIds, taskIds: ["review-all"], status: "pending" },
    ],
    updatedAt: now.toISOString(),
  };
}
