import type { RequirementDraft, TaskPlan, TaskPlanItem, TaskPlanStatus } from "./types.js";

const PLAN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const TASK_STATUSES: readonly TaskPlanStatus[] = ["pending", "in_progress", "completed", "blocked"];

export interface TaskPlanUpdate {
  id: string;
  status: TaskPlanStatus;
  note?: string;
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
  assertOnlyKeys(value, ["version", "requirementRevision", "items", "updatedAt"], "plan", issues);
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
  return {
    version: 1,
    requirementRevision: plan.requirementRevision,
    items: plan.items.map((item) => {
      const sanitized: TaskPlanItem = {
        id: item.id,
        title: sanitizePlanText(item.title),
        requirementIds: [...item.requirementIds],
        dependsOn: [...item.dependsOn],
        status: item.status,
      };
      if (item.note !== undefined) sanitized.note = sanitizePlanText(item.note);
      return sanitized;
    }),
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

  return {
    ...plan,
    items: plan.items.map((candidate) => {
      if (candidate.id !== input.id) return candidate;
      const updated: TaskPlanItem = { ...candidate, status: input.status };
      if (input.note !== undefined) updated.note = sanitizePlanText(input.note);
      return updated;
    }),
    updatedAt: new Date().toISOString(),
  };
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
  for (const item of plan.items) {
    lines.push(`${item.id}｜${statusLabels[item.status]}｜${sanitizePlanText(item.title)}`);
    lines.push(`需求：${item.requirementIds.join("、")}`);
    lines.push(`依赖：${item.dependsOn.length > 0 ? item.dependsOn.join("、") : "无"}`);
    if (item.note) lines.push(`备注：${sanitizePlanText(item.note)}`);
    lines.push("");
  }
  return lines.join("\n").trimEnd();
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
  assertOnlyKeys(value, ["id", "title", "requirementIds", "dependsOn", "status", "note"], path, issues);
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
  if (!TASK_STATUSES.includes(value.status as TaskPlanStatus)) {
    issues.push(`${path}.status is invalid`);
  }
  if (Object.prototype.hasOwnProperty.call(value, "note")) assertNonEmptyString(value.note, `${path}.note`, issues);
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
