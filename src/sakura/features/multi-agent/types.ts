export type SubagentRole = "scout" | "planner" | "reviewer";
export type SubagentTier = "light" | "standard" | "deep";
export type SubagentThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type SubagentStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "timeout" | "blocked";
export type SubagentBatchStatus = "completed" | "partial" | "failed" | "cancelled";

export interface SubagentTaskScope {
  paths?: string[];
  requirementIds?: string[];
  planStepId?: string;
}

export interface SubagentTask {
  id: string;
  role: SubagentRole;
  task: string;
  dependsOn?: string[];
  scope?: SubagentTaskScope;
  suggestedTier?: SubagentTier;
}

export interface ValidatedSubagentTask extends Omit<SubagentTask, "dependsOn"> {
  dependsOn: string[];
}

export interface SubagentBatchRequest {
  tasks: SubagentTask[];
}

export interface SubagentGateContext {
  stage: "intake" | "awaiting_requirements_confirmation" | "implementing" | "blocked" | "completed";
  hasDiff: boolean;
  cancelled: boolean;
}

export interface ModelSelection {
  tier: SubagentTier;
  model: string;
  thinking: SubagentThinkingLevel;
  reason: string;
}

export interface SubagentUsage {
  turns: number;
  tokens: number;
  elapsedMs: number;
}

export interface SubagentEvidence {
  file: string;
  symbol?: string;
  reason: string;
}

export interface SubagentResult {
  taskId: string;
  role: SubagentRole;
  status: Exclude<SubagentStatus, "queued" | "running">;
  summary: string;
  evidence: SubagentEvidence[];
  risks: string[];
  recommendations: string[];
  usage: SubagentUsage;
  selection: ModelSelection;
  truncated?: true;
}

export type SubagentEvent =
  | { type: "queued"; taskId: string }
  | { type: "started"; taskId: string; selection: ModelSelection }
  | { type: "progress"; taskId: string; summary: string; usage: SubagentUsage }
  | { type: "completed"; taskId: string; result: SubagentResult }
  | { type: "failed"; taskId: string; reason: string }
  | { type: "blocked"; taskId: string; dependencyIds: string[] };

export interface SubagentBatchResult {
  batchId: string;
  status: SubagentBatchStatus;
  results: SubagentResult[];
}

export interface SubagentRunInput {
  task: ValidatedSubagentTask;
  selection: ModelSelection;
  priorResults: SubagentResult[];
  diffSnapshot?: string;
  limits: { turns: number; timeoutMs: number; tokens: number };
  signal: AbortSignal;
  onProgress(update: { summary: string; usage: SubagentUsage }): void;
}

export interface SubagentRunner {
  run(input: SubagentRunInput): Promise<SubagentResult>;
}
