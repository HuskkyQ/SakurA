import type { RequirementDraft, TaskPlan, TaskPlanItem, TaskPlanItemKind, TaskPlanMilestone, TaskPlanStatus } from "./types.js";

const PLAN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const TASK_STATUSES: readonly TaskPlanStatus[] = ["pending", "in_progress", "completed", "blocked"];
const TASK_KINDS: readonly TaskPlanItemKind[] = ["inspect", "implement", "test", "review"];

export interface TaskPlanUpdate {
  id: string;
  status: TaskPlanStatus;
  note?: string;
}

export interface TaskPlanReadinessItem {
  id: string;
  title: string;
  status: TaskPlanStatus;
  dependsOn: string[];
  blockers: string[];
  scope: string[];
  milestoneId?: string;
  kind?: TaskPlanItemKind;
}

export interface TaskPlanParallelGroup {
  tasks: TaskPlanReadinessItem[];
  scopes: string[];
}

export interface TaskPlanReadiness {
  status: "no_plan" | "ready" | "in_progress" | "blocked" | "completed";
  completed: number;
  total: number;
  ready: TaskPlanReadinessItem[];
  blocked: TaskPlanReadinessItem[];
  parallelGroups: TaskPlanParallelGroup[];
  current?: TaskPlanReadinessItem;
  next?: TaskPlanReadinessItem;
}

export function assertValidTaskPlan(
  value: unknown,
  requirements: RequirementDraft,
  expectedRequirementRevision?: number,
): asserts value is TaskPlan {
  const issues: string[] = [];
  if (!isRecord(value)) {
    throw new Error("Invalid task plan: must be an object");
  }
  assertOnlyKeys(value, ["version", "requirementRevision", "items", "milestones", "updatedAt"], "plan", issues);
  if (value.version !== 1) issues.push("version must be 1");
  if (!isNonNegativeInteger(value.requirementRevision) || value.requirementRevision === 0) {
    issues.push("requirementRevision must be a positive integer");
  }
  if (expectedRequirementRevision !== undefined && value.requirementRevision !== expectedRequirementRevision) {
    issues.push(`requirementRevision must match ${expectedRequirementRevision}`);
  }
  if (typeof value.updatedAt !== "string" || value.updatedAt.length === 0) issues.push("updatedAt must be a non-empty string");

  const items = value.items;
  if (!Array.isArray(items) || items.length === 0) {
    issues.push("items must contain at least one item");
  } else {
    const ids = new Set<string>();
    const requirementIds = new Set(requirements.items.map((item) => item.id));
    for (const [index, item] of items.entries()) {
      assertPlanItem(item, index, ids, requirementIds, issues);
    }
    const planIds = new Set(items.filter(isRecord).map((item) => typeof item.id === "string" ? item.id : ""));
    for (const [index, item] of items.entries()) {
      if (!isRecord(item) || !Array.isArray(item.dependsOn)) continue;
      for (const dependency of item.dependsOn) {
        if (typeof dependency === "string" && !planIds.has(dependency)) {
          issues.push(`items[${index}].dependsOn references unknown plan ID ${dependency}`);
        }
        if (typeof item.id === "string" && dependency === item.id) {
          issues.push(`items[${index}] cannot depend on itself`);
        }
      }
    }
    if (issues.length === 0 && hasDependencyCycle(items as TaskPlanItem[])) {
      issues.push("items contain a dependency cycle");
    }
    if (issues.length === 0) {
      const byId = new Map((items as TaskPlanItem[]).map((item) => [item.id, item]));
      const activeItems = (items as TaskPlanItem[]).filter(({ status }) => status === "in_progress");
      if (activeItems.length > 1) issues.push("only one task plan item may be in progress");
      for (const item of items as TaskPlanItem[]) {
        if (item.status !== "in_progress" && item.status !== "completed") continue;
        if (item.dependsOn.some((dependency) => byId.get(dependency)?.status !== "completed")) {
          issues.push(`items[${(items as TaskPlanItem[]).indexOf(item)}] dependencies must be completed first`);
        }
      }
    }
    if (value.milestones !== undefined) {
      assertTaskPlanMilestones(value.milestones, items as TaskPlanItem[], requirementIds, issues);
    } else if (items.some((item) => isRecord(item) && item.milestoneId !== undefined)) {
      issues.push("plan milestones are required when an item declares milestoneId");
    }
  }

  if (issues.length > 0) throw new Error(`Invalid task plan: ${issues.join("; ")}`);
}

export function isTaskPlan(
  value: unknown,
  requirements: RequirementDraft | undefined,
  expectedRequirementRevision: number,
): value is TaskPlan {
  if (!requirements) return false;
  try {
    assertValidTaskPlan(value, requirements, expectedRequirementRevision);
    return JSON.stringify(value) === JSON.stringify(sanitizeTaskPlan(value));
  } catch {
    return false;
  }
}

export function sanitizeTaskPlan(plan: TaskPlan): TaskPlan {
  const items = plan.items.map((item) => {
    const sanitized: TaskPlanItem = {
      id: item.id,
      title: sanitizePlanText(item.title),
      requirementIds: [...item.requirementIds],
      dependsOn: [...item.dependsOn],
      status: item.status,
    };
    if (item.milestoneId !== undefined) sanitized.milestoneId = item.milestoneId;
    if (item.kind !== undefined) sanitized.kind = item.kind;
    if (item.scope !== undefined) sanitized.scope = item.scope.map(sanitizePlanText);
    if (item.acceptanceCriteria !== undefined) sanitized.acceptanceCriteria = item.acceptanceCriteria.map(sanitizePlanText);
    if (item.note !== undefined) sanitized.note = sanitizePlanText(item.note);
    return sanitized;
  });
  if (plan.milestones === undefined) {
    return {
      version: 1,
      requirementRevision: plan.requirementRevision,
      items,
      updatedAt: plan.updatedAt,
    };
  }
  return {
    version: 1,
    requirementRevision: plan.requirementRevision,
    items,
    milestones: plan.milestones.map((milestone) => ({
      id: milestone.id,
      title: sanitizePlanText(milestone.title),
      requirementIds: [...milestone.requirementIds],
      taskIds: [...milestone.taskIds],
      status: milestone.status,
    })),
    updatedAt: plan.updatedAt,
  };
}

export function updateTaskPlanItem(plan: TaskPlan, input: TaskPlanUpdate): TaskPlan {
  if (!PLAN_ID.test(input.id)) throw new Error("Invalid task plan update: ID is invalid");
  if (!TASK_STATUSES.includes(input.status)) throw new Error("Invalid task plan update: status is invalid");
  const item = plan.items.find(({ id }) => id === input.id);
  if (!item) throw new Error(`Unknown task plan ID ${input.id}`);

  const dependencyItems = item.dependsOn.map((dependency) => plan.items.find(({ id }) => id === dependency));
  if ((input.status === "in_progress" || input.status === "completed")
    && dependencyItems.some((dependency) => dependency?.status !== "completed")) {
    throw new Error(`Task plan dependencies for ${input.id} must be completed first`);
  }
  if (input.status === "in_progress"
    && plan.items.some(({ id, status }) => id !== input.id && status === "in_progress")) {
    throw new Error("Only one task plan item can be in progress at a time");
  }

  const updatedItems = plan.items.map((candidate) => {
    if (candidate.id !== input.id) return candidate;
    const updated: TaskPlanItem = { ...candidate, status: input.status };
    if (input.note !== undefined) updated.note = sanitizePlanText(input.note);
    return updated;
  });
  const updatedPlan: TaskPlan = {
    ...plan,
    items: updatedItems,
    updatedAt: new Date().toISOString(),
  };
  if (plan.milestones !== undefined) {
    updatedPlan.milestones = plan.milestones.map((milestone) => ({
      ...milestone,
      status: deriveMilestoneStatus(milestone.taskIds.map((taskId) => updatedItems.find((item) => item.id === taskId)?.status ?? "blocked")),
    }));
  }
  return updatedPlan;
}

export function getTaskPlanReadiness(plan: TaskPlan | undefined): TaskPlanReadiness {
  if (plan === undefined) {
    return { status: "no_plan", completed: 0, total: 0, ready: [], blocked: [], parallelGroups: [] };
  }

  const byId = new Map(plan.items.map((item) => [item.id, item]));
  const readiness = plan.items.map((item): TaskPlanReadinessItem => {
    const blockers = item.status === "blocked"
      ? ["当前任务已被手动阻塞"]
      : item.dependsOn.filter((dependency) => byId.get(dependency)?.status !== "completed");
    return {
      id: item.id,
      title: sanitizePlanText(item.title),
      status: item.status,
      dependsOn: [...item.dependsOn],
      blockers,
      scope: item.scope?.map(sanitizePlanText) ?? [],
      ...(item.milestoneId === undefined ? {} : { milestoneId: item.milestoneId }),
      ...(item.kind === undefined ? {} : { kind: item.kind }),
    };
  });
  const ready = readiness.filter(({ status, blockers }) => status === "pending" && blockers.length === 0);
  const blocked = readiness.filter(({ status, blockers }) => status === "blocked" || (status === "pending" && blockers.length > 0));
  const current = readiness.find(({ status }) => status === "in_progress");
  const completed = readiness.filter(({ status }) => status === "completed").length;
  const status = completed === readiness.length
    ? "completed"
    : current !== undefined
      ? "in_progress"
      : ready.length > 0
        ? "ready"
        : "blocked";
  return {
    status,
    completed,
    total: readiness.length,
    ready,
    blocked,
    parallelGroups: buildParallelGroups(ready),
    ...(current === undefined ? {} : { current }),
    ...(current === undefined && ready[0] !== undefined ? { next: ready[0] } : {}),
  };
}

export function renderTaskPlanReadiness(readiness: TaskPlanReadiness): string {
  const statusLabels: Record<TaskPlanReadiness["status"], string> = {
    no_plan: "没有任务计划",
    ready: "等待执行",
    in_progress: "执行中",
    blocked: "已阻塞",
    completed: "已完成",
  };
  const lines = [
    "任务就绪情况",
    `状态：${statusLabels[readiness.status]}`,
    `进度：${readiness.completed}/${readiness.total}`,
    `当前任务：${readiness.current?.id ?? "无"}`,
    `下一任务：${readiness.next?.id ?? "无"}`,
    `可执行任务：${readiness.ready.map(({ id }) => id).join("、") || "无"}`,
    `并行预览：${readiness.parallelGroups.map(({ tasks }) => tasks.map(({ id }) => id).join(" + ")).join("；") || "无"}`,
  ];
  if (readiness.blocked.length > 0) {
    lines.push("阻塞任务：", ...readiness.blocked.map(({ id, blockers }) => `${id}（${blockers.join("、") || "未知原因"}）`));
  } else {
    lines.push("阻塞任务：无");
  }
  return lines.join("\n");
}

function buildParallelGroups(ready: TaskPlanReadinessItem[]): TaskPlanParallelGroup[] {
  const groups: TaskPlanParallelGroup[] = [];
  for (const item of ready) {
    const compatible = item.scope.length > 0
      ? groups.find((group) => group.scopes.length > 0 && group.scopes.every((scope) => item.scope.every((candidate) => !scopesOverlap(scope, candidate))))
      : undefined;
    if (compatible) {
      compatible.tasks.push(item);
      compatible.scopes.push(...item.scope);
    } else {
      groups.push({ tasks: [item], scopes: [...item.scope] });
    }
  }
  return groups;
}

function scopesOverlap(left: string, right: string): boolean {
  const normalizedLeft = normalizeScope(left);
  const normalizedRight = normalizeScope(right);
  if (!normalizedLeft || !normalizedRight || normalizedLeft === "*" || normalizedRight === "*") return true;
  return normalizedLeft === normalizedRight
    || normalizedLeft.startsWith(`${normalizedRight}/`)
    || normalizedRight.startsWith(`${normalizedLeft}/`);
}

function normalizeScope(value: string): string {
  return value.trim().replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/{2,}/gu, "/").replace(/\/+$/u, "");
}

export function renderTaskPlan(plan: TaskPlan): string {
  const completed = plan.items.filter(({ status }) => status === "completed").length;
  const statusLabels: Record<TaskPlanStatus, string> = {
    pending: "待处理",
    in_progress: "进行中",
    completed: "已完成",
    blocked: "已阻塞",
  };
  const lines = [
    "任务计划",
    `需求版本：${plan.requirementRevision}`,
    `进度：${completed}/${plan.items.length}`,
    "",
  ];
  if (plan.milestones !== undefined) {
    lines.push("里程碑");
    for (const milestone of plan.milestones) {
      lines.push(`${milestone.id}｜${statusLabels[milestone.status]}｜${sanitizePlanText(milestone.title)}`);
      lines.push(`任务：${milestone.taskIds.join("、")}`);
    }
    lines.push("");
  }
  for (const item of plan.items) {
    lines.push(`${item.id}｜${statusLabels[item.status]}｜${sanitizePlanText(item.title)}`);
    lines.push(`需求：${item.requirementIds.join("、")}`);
    lines.push(`依赖：${item.dependsOn.length > 0 ? item.dependsOn.join("、") : "无"}`);
    if (item.kind !== undefined) lines.push(`类型：${item.kind}`);
    if (item.milestoneId !== undefined) lines.push(`里程碑：${item.milestoneId}`);
    if (item.scope !== undefined) lines.push(`范围：${item.scope.length > 0 ? item.scope.map(sanitizePlanText).join("、") : "无"}`);
    if (item.note) lines.push(`备注：${sanitizePlanText(item.note)}`);
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}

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

function assertPlanItem(
  value: unknown,
  index: number,
  ids: Set<string>,
  requirementIds: Set<string>,
  issues: string[],
): void {
  const path = `items[${index}]`;
  if (!isRecord(value)) {
    issues.push(`${path} must be an object`);
    return;
  }
  assertOnlyKeys(value, ["id", "title", "requirementIds", "dependsOn", "status", "milestoneId", "kind", "scope", "acceptanceCriteria", "note"], path, issues);
  if (typeof value.id !== "string" || !PLAN_ID.test(value.id)) {
    issues.push(`${path}.id is invalid`);
  } else if (ids.has(value.id)) {
    issues.push(`duplicate plan ID ${value.id}`);
  } else {
    ids.add(value.id);
  }
  assertNonEmptyString(value.title, `${path}.title`, issues);
  assertStringArray(value.requirementIds, `${path}.requirementIds`, issues, 1);
  if (Array.isArray(value.requirementIds)) {
    for (const requirementId of value.requirementIds) {
      if (typeof requirementId === "string" && !requirementIds.has(requirementId)) {
        issues.push(`${path}.requirementIds references unknown requirement ID ${requirementId}`);
      }
    }
  }
  assertStringArray(value.dependsOn, `${path}.dependsOn`, issues);
  if (Object.prototype.hasOwnProperty.call(value, "milestoneId")) {
    if (typeof value.milestoneId !== "string" || !PLAN_ID.test(value.milestoneId)) issues.push(`${path}.milestoneId is invalid`);
  }
  if (Object.prototype.hasOwnProperty.call(value, "kind") && !TASK_KINDS.includes(value.kind as TaskPlanItemKind)) {
    issues.push(`${path}.kind is invalid`);
  }
  if (Object.prototype.hasOwnProperty.call(value, "scope")) assertStringArray(value.scope, `${path}.scope`, issues);
  if (Object.prototype.hasOwnProperty.call(value, "acceptanceCriteria")) assertStringArray(value.acceptanceCriteria, `${path}.acceptanceCriteria`, issues, 1);
  if (!TASK_STATUSES.includes(value.status as TaskPlanStatus)) {
    issues.push(`${path}.status is invalid`);
  }
  if (Object.prototype.hasOwnProperty.call(value, "note")) assertNonEmptyString(value.note, `${path}.note`, issues);
}

function assertTaskPlanMilestones(
  value: unknown,
  items: TaskPlanItem[],
  requirementIds: Set<string>,
  issues: string[],
): void {
  if (!Array.isArray(value) || value.length === 0) {
    issues.push("milestones must contain at least one item");
    return;
  }
  const milestoneIds = new Set<string>();
  const planItemIds = new Set(items.map((item) => item.id));
  const assignedTaskIds = new Set<string>();
  for (const [index, milestone] of value.entries()) {
    const path = `milestones[${index}]`;
    if (!isRecord(milestone)) {
      issues.push(`${path} must be an object`);
      continue;
    }
    assertOnlyKeys(milestone, ["id", "title", "requirementIds", "taskIds", "status"], path, issues);
    if (typeof milestone.id !== "string" || !PLAN_ID.test(milestone.id)) {
      issues.push(`${path}.id is invalid`);
    } else if (milestoneIds.has(milestone.id)) {
      issues.push(`duplicate milestone ID ${milestone.id}`);
    } else {
      milestoneIds.add(milestone.id);
    }
    assertNonEmptyString(milestone.title, `${path}.title`, issues);
    assertStringArray(milestone.requirementIds, `${path}.requirementIds`, issues, 1);
    if (Array.isArray(milestone.requirementIds)) {
      for (const requirementId of milestone.requirementIds) {
        if (typeof requirementId === "string" && !requirementIds.has(requirementId)) {
          issues.push(`${path}.requirementIds references unknown requirement ID ${requirementId}`);
        }
      }
    }
    assertStringArray(milestone.taskIds, `${path}.taskIds`, issues, 1);
    if (Array.isArray(milestone.taskIds)) {
      for (const taskId of milestone.taskIds) {
        if (typeof taskId !== "string" || !planItemIds.has(taskId)) {
          issues.push(`${path}.taskIds references unknown task ID ${String(taskId)}`);
          continue;
        }
        if (assignedTaskIds.has(taskId)) issues.push(`task ID ${taskId} is assigned to multiple milestones`);
        assignedTaskIds.add(taskId);
        const item = items.find((candidate) => candidate.id === taskId);
        if (item?.milestoneId !== milestone.id) issues.push(`${path}.taskIds must match each item's milestoneId`);
      }
    }
    if (!TASK_STATUSES.includes(milestone.status as TaskPlanStatus)) issues.push(`${path}.status is invalid`);
  }
  for (const item of items) {
    if (!item.milestoneId || !milestoneIds.has(item.milestoneId)) {
      issues.push(`task ${item.id} references an unknown milestone`);
    } else if (!assignedTaskIds.has(item.id)) {
      issues.push(`task ${item.id} is missing from milestone taskIds`);
    }
  }
  if (issues.length === 0) {
    for (const milestone of value as TaskPlanMilestone[]) {
      const expectedStatus = deriveMilestoneStatus(milestone.taskIds.map((taskId) => items.find((item) => item.id === taskId)!.status));
      if (milestone.status !== expectedStatus) issues.push(`milestone ${milestone.id} status does not match its tasks`);
    }
  }
}

function deriveMilestoneStatus(statuses: TaskPlanStatus[]): TaskPlanStatus {
  if (statuses.some((status) => status === "blocked")) return "blocked";
  if (statuses.length > 0 && statuses.every((status) => status === "completed")) return "completed";
  if (statuses.some((status) => status === "in_progress" || status === "completed")) return "in_progress";
  return "pending";
}

function hasDependencyCycle(items: TaskPlanItem[]): boolean {
  const dependencies = new Map(items.map((item) => [item.id, item.dependsOn]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const dependency of dependencies.get(id) ?? []) {
      if (visit(dependency)) return true;
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  return items.some((item) => visit(item.id));
}

function sanitizePlanText(value: string): string {
  return value
    .replace(/(?:sk-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,})/g, "[REDACTED]")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "")
    .replace(/[\r\n\u2028\u2029]+/g, " ↵ ");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertOnlyKeys(value: Record<string, unknown>, allowed: readonly string[], path: string, issues: string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) issues.push(`${path} contains undeclared field ${key}`);
  }
}

function assertNonEmptyString(value: unknown, path: string, issues: string[]): void {
  if (typeof value !== "string" || value.trim().length === 0) issues.push(`${path} must be a non-empty string`);
}

function assertStringArray(value: unknown, path: string, issues: string[], minItems = 0): void {
  if (!Array.isArray(value)) {
    issues.push(`${path} must be an array`);
    return;
  }
  if (value.length < minItems) issues.push(`${path} must contain at least ${minItems} values`);
  value.forEach((entry, index) => assertNonEmptyString(entry, `${path}[${index}]`, issues));
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
