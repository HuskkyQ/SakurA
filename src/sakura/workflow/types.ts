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
export type TaskPlanItemKind = "inspect" | "implement" | "test" | "review";

export interface TaskPlanMilestone {
  id: string;
  title: string;
  requirementIds: string[];
  taskIds: string[];
  status: TaskPlanStatus;
}

export interface TaskPlanItem {
  id: string;
  title: string;
  requirementIds: string[];
  dependsOn: string[];
  status: TaskPlanStatus;
  milestoneId?: string;
  kind?: TaskPlanItemKind;
  scope?: string[];
  acceptanceCriteria?: string[];
  note?: string;
}

export interface TaskPlan {
  version: 1;
  requirementRevision: number;
  items: TaskPlanItem[];
  milestones?: TaskPlanMilestone[];
  updatedAt: string;
}

export type InFlightMutation =
  | { kind: "file"; path: string }
  | { kind: "bash" };

export type ReviewFindingCategory = "issue" | "style" | "uncertain";
export type ReviewSeverity = "critical" | "high" | "medium" | "low" | "info";
export type ReviewStatus = "not_run" | "clean" | "findings" | "incomplete";
export type ReviewCoverageStatus = "verified" | "not_verified" | "not_applicable";
export type ReviewApprovalStatus = "not_required" | "required" | "approved";
export type QualityCheckStatus = "not_run" | "passed" | "failed" | "not_configured" | "incomplete";
export type FailureCategory = "type_error" | "test_failure" | "lint" | "runtime" | "timeout" | "command" | "unknown";
export type ChangeImpactStatus = "ready" | "not_available" | "incomplete";
export type ChangeImpactConfidence = "high" | "medium" | "low";
export type ChangeImpactRisk = "high" | "medium" | "low";
export type SemanticReviewStatus = "ready" | "not_available" | "incomplete";
export type SemanticReviewChangeKind = "signature_changed" | "export_removed" | "export_added";
export type GitPreparationStatus = "not_prepared" | "prepared" | "blocked";
export type GitDeliveryStatus = "ready" | "committed" | "pushed" | "pr_open" | "merged" | "rolled_back" | "blocked";
export type GitApprovalOperation = "commit" | "push" | "create_pr" | "merge" | "rollback";

export interface GitApprovalState {
  operation: GitApprovalOperation;
  requirementRevision: number;
  approvedAt: string;
}

export interface GitDeliveryInFlight {
  operation: GitApprovalOperation;
  startedAt: string;
}

export interface GitPullRequestState {
  number: number;
  url: string;
  title: string;
  baseBranch: string;
  headBranch: string;
  status: "open" | "merged";
  createdAt: string;
  mergedAt?: string;
}

export interface GitDeliveryState {
  status: GitDeliveryStatus;
  commitSha?: string;
  commitMessage?: string;
  changedFiles?: string[];
  committedAt?: string;
  pushedAt?: string;
  pullRequest?: GitPullRequestState;
  mergedAt?: string;
  rollbackTargetCommitSha?: string;
  rollbackCommitSha?: string;
  rollbackBranch?: string;
  blockedReason?: string;
  approval?: GitApprovalState;
  inFlight?: GitDeliveryInFlight;
}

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
  delivery?: GitDeliveryState;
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
  requirementIds?: string[];
  confidence?: ChangeImpactConfidence;
  evidence?: string;
}

export interface ReviewRequirementCoverage {
  requirementId: string;
  status: ReviewCoverageStatus;
  evidence: string;
}

export interface ReviewEvidence {
  requirementIds: string[];
  affectedFiles: string[];
  affectedTests: string[];
  selectedChecks: string[];
  checkStatus: QualityCheckStatus;
}

export interface ReviewReport {
  version: 1;
  requirementRevision: number;
  status: ReviewStatus;
  summary: string;
  changedFiles: string[];
  findings: ReviewFinding[];
  evidence?: ReviewEvidence;
  diffFingerprint?: string;
  coverage?: ReviewRequirementCoverage[];
  uncoveredRequirementIds?: string[];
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

export interface DependencyEdge {
  from: string;
  to: string;
}

export interface ChangeImpactReport {
  version: 1;
  status: ChangeImpactStatus;
  changedFiles: string[];
  affectedFiles: string[];
  affectedTests: string[];
  dependencyEdges: DependencyEdge[];
  risk: ChangeImpactRisk;
  confidence: ChangeImpactConfidence;
  fullCheckRequired: boolean;
  warnings: string[];
  updatedAt: string;
}

export interface ReviewTestGap {
  file: string;
  reason: string;
  suggestedTests: string[];
}

export interface SemanticReviewChange {
  kind: SemanticReviewChangeKind;
  file: string;
  line: number;
  name: string;
  confidence: ChangeImpactConfidence;
  summary: string;
  evidence: string;
  affectedFiles: string[];
  affectedTests: string[];
}

export interface SemanticReviewReport {
  version: 1;
  status: SemanticReviewStatus;
  confidence: ChangeImpactConfidence;
  changes: SemanticReviewChange[];
  warnings: string[];
}

export interface QualityCheckReport {
  status: QualityCheckStatus;
  selectedChecks: string[];
  skippedChecks: string[];
  diagnostics: CheckDiagnostic[];
  testGaps?: ReviewTestGap[];
  semantic?: SemanticReviewReport;
  updatedAt: string;
}

export interface QualityState {
  requirementRevision: number;
  review: ReviewReport;
  checks: QualityCheckReport;
  impact?: ChangeImpactReport;
  approval: ReviewApprovalStatus;
  updatedAt: string;
}

export interface MultiAgentLease {
  version: 1;
  batchId: string;
  ownerId: string;
  taskIds: string[];
  status: "active" | "stale";
  acquiredAt: string;
  staleAt?: string;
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
  multiAgentLease?: MultiAgentLease;
  inFlightMutation?: InFlightMutation;
  blockedReason?: string;
  updatedAt: string;
}
