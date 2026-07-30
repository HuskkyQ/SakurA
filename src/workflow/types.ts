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

export interface TaskState {
  version: 1;
  workspace: string;
  stage: WorkflowStage;
  requirementRevision: number;
  requirements?: RequirementDraft;
  requirementsHash?: string;
  confirmedRequirementIds: string[];
  changedFiles: string[];
  blockedReason?: string;
  updatedAt: string;
}
