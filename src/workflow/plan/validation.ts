import type { RequirementDraft, TaskPlan, TaskPlanItem, TaskPlanItemKind, TaskPlanMilestone, TaskPlanStatus } from "../types.js";

export const PLAN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
export const TASK_STATUSES: readonly TaskPlanStatus[] = ["pending", "in_progress", "completed", "blocked"];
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

export function deriveMilestoneStatus(statuses: TaskPlanStatus[]): TaskPlanStatus {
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

export function sanitizePlanText(value: string): string {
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
