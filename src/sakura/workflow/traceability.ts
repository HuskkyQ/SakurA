import { sanitizeText } from "./state/index.js";
import type {
  GitDeliveryStatus,
  QualityCheckStatus,
  RequirementKind,
  ReviewFinding,
  ReviewStatus,
  TaskPlanItem,
  TaskState,
} from "./types.js";

export type TraceabilityStatus = "ready" | "incomplete";

export interface RequirementTrace {
  requirementId: string;
  kind: RequirementKind;
  title: string;
  taskIds: string[];
  milestoneIds: string[];
  changedFiles: string[];
  reviewFindingIds: string[];
}

export interface TraceabilityReport {
  version: 1;
  requirementRevision: number;
  status: TraceabilityStatus;
  entries: RequirementTrace[];
  changedFiles: string[];
  affectedTests: string[];
  selectedChecks: string[];
  reviewStatus: ReviewStatus;
  checkStatus: QualityCheckStatus;
  gitDeliveryStatus: GitDeliveryStatus | "not_prepared";
  commitSha?: string;
  unlinkedChangedFiles: string[];
  unlinkedReviewFindingIds: string[];
  warnings: string[];
  updatedAt: string;
}

export function buildTraceabilityReport(state: TaskState, now = new Date()): TraceabilityReport {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new Error("Traceability timestamp is invalid");
  }

  const requirements = state.requirements?.items ?? [];
  const planItems = state.plan?.items ?? [];
  const changedFiles = unique(state.changedFiles.map(normalizePath).filter(Boolean));
  const reviewFindings = state.quality?.review.findings ?? [];
  const entries = requirements.map((requirement): RequirementTrace => {
    const tasks = planItems.filter((item) => item.requirementIds.includes(requirement.id));
    const scopes = unique([
      ...requirement.scope,
      ...tasks.flatMap((item) => item.scope ?? []),
    ].map(normalizePath).filter(Boolean));
    const entryChangedFiles = changedFiles.filter((file) => scopes.some((scope) => pathMatchesScope(file, scope)));
    const entryFindings = reviewFindings.filter((finding) => {
      if (finding.requirementIds !== undefined) return finding.requirementIds.includes(requirement.id);
      return entryChangedFiles.includes(normalizePath(finding.file))
        || scopes.some((scope) => pathMatchesScope(finding.file, scope));
    });
    return {
      requirementId: requirement.id,
      kind: requirement.kind,
      title: sanitizeText(requirement.title),
      taskIds: tasks.map(({ id }) => id),
      milestoneIds: unique(tasks.map(({ milestoneId }) => milestoneId).filter((id): id is string => id !== undefined)),
      changedFiles: entryChangedFiles,
      reviewFindingIds: entryFindings.map(({ id }) => id),
    };
  });

  const linkedChangedFiles = new Set(entries.flatMap(({ changedFiles: files }) => files));
  const unlinkedChangedFiles = changedFiles.filter((file) => !linkedChangedFiles.has(file));
  const linkedReviewFindings = new Set(entries.flatMap(({ reviewFindingIds: ids }) => ids));
  const unlinkedReviewFindingIds = reviewFindings
    .map(({ id }) => id)
    .filter((id) => !linkedReviewFindings.has(id));
  const reviewStatus = state.quality?.review.status ?? "not_run";
  const checkStatus = state.quality?.checks.status ?? "not_run";
  const gitDeliveryStatus = state.git?.delivery?.status ?? "not_prepared";
  const warnings = buildWarnings(state, reviewStatus, checkStatus, gitDeliveryStatus, unlinkedChangedFiles, unlinkedReviewFindingIds);
  const deliveryEvidence = new Set<GitDeliveryStatus>(["committed", "pushed", "pr_open", "merged", "rolled_back"]);
  const status: TraceabilityStatus = state.requirements !== undefined
    && state.plan !== undefined
    && reviewStatus === "clean"
    && checkStatus === "passed"
    && deliveryEvidence.has(gitDeliveryStatus as GitDeliveryStatus)
    && unlinkedChangedFiles.length === 0
    && unlinkedReviewFindingIds.length === 0
    ? "ready"
    : "incomplete";

  return {
    version: 1,
    requirementRevision: state.requirementRevision,
    status,
    entries,
    changedFiles,
    affectedTests: [...(state.quality?.impact?.affectedTests ?? [])],
    selectedChecks: [...(state.quality?.checks.selectedChecks ?? [])],
    reviewStatus,
    checkStatus,
    gitDeliveryStatus,
    ...(state.git?.delivery?.commitSha === undefined ? {} : { commitSha: state.git.delivery.commitSha }),
    unlinkedChangedFiles,
    unlinkedReviewFindingIds,
    warnings,
    updatedAt: now.toISOString(),
  };
}

export function renderTraceabilityReport(report: TraceabilityReport): string {
  const statusLabel = report.status === "ready" ? "完整" : "不完整";
  const lines = [
    "需求追踪",
    `状态：${statusLabel}`,
    `需求版本：${report.requirementRevision}`,
    `Review：${report.reviewStatus}`,
    `自动检查：${report.checkStatus}；已选：${report.selectedChecks.join("、") || "无"}`,
    `受影响测试：${report.affectedTests.join("、") || "无"}`,
    `Git 交付：${report.gitDeliveryStatus}`,
    ...(report.commitSha === undefined ? [] : [`提交：${sanitizeText(report.commitSha)}`]),
    "",
  ];
  if (report.entries.length === 0) {
    lines.push("需求：无");
  } else {
    lines.push("需求映射");
    for (const entry of report.entries) {
      lines.push(`${entry.requirementId}｜${entry.kind}｜${entry.title}`);
      lines.push(`任务：${entry.taskIds.join("、") || "无"}`);
      lines.push(`里程碑：${entry.milestoneIds.join("、") || "无"}`);
      lines.push(`代码变更：${entry.changedFiles.join("、") || "无"}`);
      lines.push(`Review 问题：${entry.reviewFindingIds.join("、") || "无"}`);
    }
  }
  lines.push(
    "",
    `未关联变更：${report.unlinkedChangedFiles.join("、") || "无"}`,
    `未关联 Review：${report.unlinkedReviewFindingIds.join("、") || "无"}`,
    `警告：${report.warnings.join("；") || "无"}`,
  );
  return lines.join("\n");
}

function buildWarnings(
  state: TaskState,
  reviewStatus: ReviewStatus,
  checkStatus: QualityCheckStatus,
  gitDeliveryStatus: GitDeliveryStatus | "not_prepared",
  unlinkedChangedFiles: string[],
  unlinkedReviewFindingIds: string[],
): string[] {
  const warnings: string[] = [];
  if (state.requirements === undefined) warnings.push("尚未提交需求清单");
  if (state.plan === undefined) warnings.push("尚未提交任务计划");
  if (reviewStatus !== "clean") warnings.push(`Review 尚未通过（${reviewStatus}）`);
  if (checkStatus !== "passed") warnings.push(`自动检查尚未通过（${checkStatus}）`);
  if (gitDeliveryStatus === "not_prepared" || !new Set<GitDeliveryStatus>(["committed", "pushed", "pr_open", "merged", "rolled_back"]).has(gitDeliveryStatus as GitDeliveryStatus)) {
    warnings.push(`Git 尚未形成可追踪交付（${gitDeliveryStatus}）`);
  }
  if (unlinkedChangedFiles.length > 0) warnings.push(`存在未关联需求的变更文件：${unlinkedChangedFiles.join("、")}`);
  if (unlinkedReviewFindingIds.length > 0) warnings.push(`存在未关联需求的 Review：${unlinkedReviewFindingIds.join("、")}`);
  return warnings;
}

function pathMatchesScope(file: string, scope: string): boolean {
  const normalizedFile = normalizePath(file);
  const normalizedScope = normalizePath(scope).replace(/\/+$/u, "");
  if (!normalizedFile || !normalizedScope) return false;
  return normalizedFile === normalizedScope || normalizedFile.startsWith(`${normalizedScope}/`);
}

function normalizePath(value: string): string {
  return value.trim().replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/{2,}/gu, "/");
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
