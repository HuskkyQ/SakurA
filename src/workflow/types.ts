export type WorkflowStage =
  | "intake"
  | "awaiting_requirements_confirmation"
  | "implementing"
  | "blocked"
  | "completed";

export type RequirementKind = "bug" | "feature" | "nfr";
export type RequirementSource = "text" | "image" | "mixed";

export interface RequirementItem {
  id: string;
  kind: RequirementKind;
  title: string;
  currentBehavior?: string;
  expectedBehavior?: string;
  evidence?: string;
  scope: string[];
  acceptanceCriteria: string[];
}

export interface RequirementQuestion {
  id: string;
  question: string;
  hypotheses: string[];
}

export interface RequirementDraft {
  summary: string;
  source: RequirementSource;
  items: RequirementItem[];
  questions: RequirementQuestion[];
}

export type TaskPlanStatus = "pending" | "in_progress" | "completed" | "blocked";

export interface TaskPlanItem {
  id: string;
  title: string;
  requirementIds: string[];
  dependsOn: string[];
  status: TaskPlanStatus;
  note?: string;
}

export interface TaskPlan {
  version: 1;
  requirementRevision: number;
  items: TaskPlanItem[];
  updatedAt: string;
}

export type InFlightMutation =
  | { kind: "file"; path: string }
  | { kind: "bash" };

export type ReviewFindingCategory = "issue" | "style" | "uncertain";
export type ReviewSeverity = "critical" | "high" | "medium" | "low" | "info";
export type ReviewStatus = "not_run" | "clean" | "findings" | "incomplete";
export type ReviewApprovalStatus = "not_required" | "required" | "approved";
export type QualityCheckStatus = "not_run" | "passed" | "failed" | "not_configured" | "incomplete";
export type FailureCategory = "type_error" | "test_failure" | "lint" | "runtime" | "timeout" | "command" | "unknown";
export type GitPreparationStatus = "not_prepared" | "prepared" | "blocked";

export interface GitPreparationState {
  requirementRevision: number;
  status: GitPreparationStatus;
  repositoryRoot?: string;
  remoteName?: string;
  defaultBranch?: string;
  developmentBranch?: string;
  syncedCommit?: string;
  preparedAt?: string;
  blockedReason?: string;
}

export interface ReviewFinding {
  id: string;
  category: ReviewFindingCategory;
  severity: ReviewSeverity;
  file: string;
  line?: number;
  title: string;
  reason: string;
  impact: string;
  suggestion: string;
}

export interface ReviewReport {
  version: 1;
  requirementRevision: number;
  status: ReviewStatus;
  summary: string;
  changedFiles: string[];
  findings: ReviewFinding[];
  updatedAt: string;
}

export interface CheckDiagnostic {
  check: string;
  category: FailureCategory;
  summary: string;
  likelyCause: string;
  nextStep: string;
  file?: string;
  line?: number;
  column?: number;
}

export interface QualityCheckReport {
  status: QualityCheckStatus;
  selectedChecks: string[];
  skippedChecks: string[];
  diagnostics: CheckDiagnostic[];
  updatedAt: string;
}

export interface QualityState {
  requirementRevision: number;
  review: ReviewReport;
  checks: QualityCheckReport;
  approval: ReviewApprovalStatus;
  updatedAt: string;
}

export interface TaskState {
  version: 1;
  workspace: string;
  stage: WorkflowStage;
  requirementRevision: number;
  requirements?: RequirementDraft;
  requirementsHash?: string;
  confirmedRequirementIds: string[];
  changedFiles: string[];
  plan?: TaskPlan;
  quality?: QualityState;
  git?: GitPreparationState;
  inFlightMutation?: InFlightMutation;
  blockedReason?: string;
  updatedAt: string;
}
