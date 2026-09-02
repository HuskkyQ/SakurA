import type { TaskSnapshot } from "../protocol/schema.js";

export const TASK_PHASES = [
  { id: "requirements", label: "需求" },
  { id: "plan", label: "计划" },
  { id: "implementation", label: "实现" },
  { id: "review", label: "Review" },
  { id: "tests", label: "测试" },
  { id: "git_delivery", label: "Git 交付" },
] as const;

export type TaskPhaseId = (typeof TASK_PHASES)[number]["id"];
export type TaskPhaseStatus = "current" | "completed" | "pending" | "unavailable" | "blocked";

export interface TaskPhaseView {
  id: TaskPhaseId;
  label: string;
  status: TaskPhaseStatus;
  summary: string;
  details: readonly string[];
}

export interface TaskWorkbenchModel {
  visible: boolean;
  selectedPhase?: TaskPhaseId;
  phases: readonly TaskPhaseView[];
}

const CURRENT_PHASE_BY_STAGE: Readonly<Record<string, TaskPhaseId>> = {
  intake: "requirements",
  awaiting_requirements_confirmation: "requirements",
  implementing: "implementation",
  blocked: "implementation",
  completed: "git_delivery",
};

const PHASE_INDEX = new Map(TASK_PHASES.map((phase, index) => [phase.id, index]));

export function projectTaskWorkbench(snapshot: TaskSnapshot | undefined): TaskWorkbenchModel {
  if (snapshot === undefined) {
    return {
      visible: false,
      phases: TASK_PHASES.map((phase) => ({
        id: phase.id,
        label: phase.label,
        status: "unavailable" as const,
        summary: "没有任务快照",
        details: ["当前会话尚未提供 Sakura 任务状态。"],
      })),
    };
  }

  const selectedPhase = CURRENT_PHASE_BY_STAGE[snapshot.stage] ?? "requirements";
  const selectedIndex = PHASE_INDEX.get(selectedPhase) ?? 0;
  const phases = TASK_PHASES.map((phase, index): TaskPhaseView => {
    const unsupported = phase.id === "tests" || phase.id === "git_delivery";
    const status: TaskPhaseStatus = snapshot.stage === "blocked" && phase.id === selectedPhase
      ? "blocked"
      : phase.id === selectedPhase
        ? "current"
        : unsupported
          ? "unavailable"
          : index < selectedIndex
            ? "completed"
            : "pending";
    const details = [
      `工作流阶段：${snapshot.stage}`,
      `执行步骤：${snapshot.activeStep ?? "暂无进行中的步骤"}`,
      `Review 状态：${snapshot.review}`,
      `已变更文件：${snapshot.changedFileCount}`,
    ];
    return {
      id: phase.id,
      label: phase.label,
      status,
      summary: unsupported
        ? "待接入"
        : phase.id === "review"
          ? snapshot.review === "not_started" ? "未开始" : snapshot.review
        : phase.id === selectedPhase
          ? "当前"
          : status === "completed"
            ? "已通过"
            : "等待",
      details: unsupported ? ["测试或 Git 交付数据尚未接入 TaskSnapshot。"] : details,
    };
  });
  return { visible: true, selectedPhase, phases };
}
