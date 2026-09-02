import type { TaskPlan, TaskPlanStatus } from "../types.js";
import { sanitizePlanText, type TaskPlanReadiness } from "./validation.js";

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
