import type { TaskPlan, TaskPlanItem } from "../types.js";
import { deriveMilestoneStatus, PLAN_ID, sanitizePlanText, TASK_STATUSES, type TaskPlanParallelGroup, type TaskPlanReadiness, type TaskPlanReadinessItem, type TaskPlanUpdate } from "./validation.js";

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
