import { resolve } from "node:path";

import type { GitPreparationResult } from "../git/service.js";
import {
  assertValidRequirementDraft,
  hashRequirements,
  sanitizeRequirementDraft,
  sanitizeText,
  TaskStateConflictError,
  TaskStore,
} from "./task-store.js";
import { assertValidTaskPlan, sanitizeTaskPlan, updateTaskPlanItem, type TaskPlanUpdate } from "./plan.js";
import type { CheckRunResult } from "../review/service.js";
import type { GitPreparationState, InFlightMutation, QualityCheckReport, QualityState, RequirementDraft, ReviewReport, TaskPlan, TaskState } from "./types.js";

const MUTATION_IN_FLIGHT_REASON = "Mutation completion is not durably confirmed; verify the change and resubmit requirements to recover before further mutations";
const GIT_PREPARATION_IN_FLIGHT_REASON = "Git workspace preparation is in progress; verify the repository state before allowing mutations";

export class TaskCoordinator {
  private constructor(
    private state: TaskState,
    private readonly store: TaskStore,
    private persistedState: TaskState | undefined,
  ) {}

  private mutationQueue: Promise<void> = Promise.resolve();

  static async load(workspace: string, store = new TaskStore()): Promise<TaskCoordinator> {
    const resolvedWorkspace = resolve(workspace);
    const persistedState = await store.load(resolvedWorkspace);
    const state = persistedState ?? createInitialState(resolvedWorkspace);

    return new TaskCoordinator(state, store, persistedState);
  }

  get snapshot(): TaskState {
    return structuredClone(this.state);
  }

  canMutate(): boolean {
    return this.state.stage === "implementing"
      && this.state.plan !== undefined
      && this.state.git?.status === "prepared"
      && this.state.quality?.approval !== "required";
  }

  canUpdatePlan(): boolean {
    return this.state.stage === "implementing"
      && this.state.plan !== undefined
      && this.state.quality?.approval !== "required";
  }

  async refresh(): Promise<void> {
    await this.enqueue(async () => {
      await this.reload();
    });
  }

  async submitRequirements(draft: RequirementDraft): Promise<void> {
    await this.enqueue(async () => {
      assertValidRequirementDraft(draft);
      const requirements = sanitizeRequirementDraft(structuredClone(draft));
      const nextState: TaskState = {
        ...this.state,
        stage: "awaiting_requirements_confirmation",
        requirementRevision: this.state.requirementRevision + 1,
        requirements,
        requirementsHash: hashRequirements(requirements),
        confirmedRequirementIds: [],
        updatedAt: new Date().toISOString(),
      };
      delete nextState.blockedReason;
      delete nextState.inFlightMutation;
      delete nextState.plan;
      delete nextState.quality;
      delete nextState.git;
      await this.persist(nextState);
    });
  }

  async submitPlan(plan: TaskPlan): Promise<void> {
    await this.enqueue(async () => {
      if (this.state.stage !== "implementing" || !this.state.requirements) {
        throw new Error("Task plan requires confirmed requirements");
      }
      if (this.state.plan) {
        throw new Error("A task plan already exists; update it instead of replacing it");
      }
      assertValidTaskPlan(plan, this.state.requirements, this.state.requirementRevision);
      if (plan.items.some((item) => item.status !== "pending")) {
        throw new Error("A new task plan must start with every item pending");
      }
      const sanitizedPlan = sanitizeTaskPlan(structuredClone(plan));
      sanitizedPlan.updatedAt = new Date().toISOString();
      const nextState: TaskState = {
        ...this.state,
        plan: sanitizedPlan,
        quality: createQualityState(this.state.requirementRevision, this.state.changedFiles),
        git: createNotPreparedGitState(this.state.requirementRevision),
        updatedAt: sanitizedPlan.updatedAt,
      };
      await this.persist(nextState);
    });
  }

  async beginGitPreparation(): Promise<void> {
    await this.enqueue(async () => {
      if (this.state.stage !== "implementing" || !this.state.requirements || !this.state.plan) {
        throw new Error("Git preparation requires confirmed requirements and a task plan");
      }
      if (this.state.quality?.approval === "required") {
        throw new Error("Review findings require user approval before Git preparation");
      }
      if (this.state.git?.status === "prepared") {
        throw new Error("Git workspace is already prepared for the current task");
      }
      const nextState: TaskState = {
        ...this.state,
        git: {
          requirementRevision: this.state.requirementRevision,
          status: "blocked",
          blockedReason: GIT_PREPARATION_IN_FLIGHT_REASON,
        },
        updatedAt: new Date().toISOString(),
      };
      await this.persist(nextState);
    });
  }

  async completeGitPreparation(result: GitPreparationResult): Promise<void> {
    await this.enqueue(async () => {
      if (this.state.stage !== "implementing" || !this.state.plan || !this.state.requirements) {
        throw new Error("Git preparation requires confirmed requirements and a task plan");
      }
      if (this.state.git?.status !== "blocked" || this.state.git.blockedReason !== GIT_PREPARATION_IN_FLIGHT_REASON) {
        throw new Error("No Git preparation is awaiting completion");
      }
      const git: GitPreparationState = {
        requirementRevision: this.state.requirementRevision,
        status: "prepared",
        repositoryRoot: resolve(result.repositoryRoot),
        remoteName: result.remoteName,
        defaultBranch: result.defaultBranch,
        developmentBranch: result.developmentBranch,
        syncedCommit: result.syncedCommit,
        preparedAt: result.preparedAt,
      };
      const updatedAt = new Date().toISOString();
      await this.persist({ ...this.state, git, updatedAt });
    });
  }

  async failGitPreparation(reason: string): Promise<void> {
    await this.enqueue(async () => {
      if (this.state.git?.status !== "blocked" || this.state.git.blockedReason !== GIT_PREPARATION_IN_FLIGHT_REASON) return;
      const git: GitPreparationState = {
        requirementRevision: this.state.requirementRevision,
        status: "blocked",
        blockedReason: sanitizeText(reason),
      };
      const updatedAt = new Date().toISOString();
      await this.persist({ ...this.state, git, updatedAt });
    });
  }

  async blockGitPreparation(reason: string): Promise<void> {
    await this.enqueue(async () => {
      if (!this.state.git) throw new Error("Git preparation state is unavailable");
      const git: GitPreparationState = {
        requirementRevision: this.state.requirementRevision,
        status: "blocked",
        blockedReason: sanitizeText(reason),
      };
      const updatedAt = new Date().toISOString();
      await this.persist({ ...this.state, git, updatedAt });
    });
  }

  async updatePlan(input: TaskPlanUpdate): Promise<void> {
    await this.enqueue(async () => {
      if (!this.canUpdatePlan() || !this.state.requirements) {
        throw new Error("Task plan updates require confirmed requirements");
      }
      if (!this.state.plan) throw new Error("No task plan has been submitted");
      const plan = updateTaskPlanItem(this.state.plan, input);
      assertValidTaskPlan(plan, this.state.requirements, this.state.requirementRevision);
      const nextState: TaskState = {
        ...this.state,
        plan,
        updatedAt: plan.updatedAt,
      };
      await this.persist(nextState);
    });
  }

  async submitReview(report: ReviewReport): Promise<void> {
    await this.enqueue(async () => {
      if (this.state.stage !== "implementing" || !this.state.requirements || !this.state.plan) {
        throw new Error("Review reports require confirmed requirements and a task plan");
      }
      const quality = this.state.quality ?? createQualityState(this.state.requirementRevision, this.state.changedFiles);
      const sanitizedReport = sanitizeReviewReportForState(report, this.state.requirementRevision);
      const approval = sanitizedReport.status === "clean" ? "not_required" : "required";
      const nextQuality: QualityState = {
        ...quality,
        review: sanitizedReport,
        approval,
        updatedAt: sanitizedReport.updatedAt,
      };
      await this.persist({ ...this.state, quality: nextQuality, updatedAt: nextQuality.updatedAt });
    });
  }

  async recordCheckResult(result: CheckRunResult): Promise<void> {
    await this.enqueue(async () => {
      if (this.state.stage !== "implementing" || !this.state.requirements || !this.state.plan) {
        throw new Error("Check results require confirmed requirements and a task plan");
      }
      const quality = this.state.quality ?? createQualityState(this.state.requirementRevision, this.state.changedFiles);
      const checks: QualityCheckReport = {
        status: result.status,
        selectedChecks: result.selectedChecks.map(sanitizeText),
        skippedChecks: result.skippedChecks.map(sanitizeText),
        diagnostics: result.diagnostics.map((diagnostic) => ({
          check: sanitizeText(diagnostic.check),
          category: diagnostic.category,
          summary: sanitizeText(diagnostic.summary),
          likelyCause: sanitizeText(diagnostic.likelyCause),
          nextStep: sanitizeText(diagnostic.nextStep),
          ...(diagnostic.file === undefined || !isSafeReviewPath(diagnostic.file) ? {} : { file: sanitizeText(diagnostic.file) }),
          ...(diagnostic.line === undefined ? {} : { line: diagnostic.line }),
          ...(diagnostic.column === undefined ? {} : { column: diagnostic.column }),
        })),
        updatedAt: new Date().toISOString(),
      };
      const nextQuality: QualityState = { ...quality, checks, updatedAt: checks.updatedAt };
      await this.persist({ ...this.state, quality: nextQuality, updatedAt: nextQuality.updatedAt });
    });
  }

  async approveReview(): Promise<void> {
    await this.enqueue(async () => {
      const quality = this.state.quality;
      if (!quality || quality.approval !== "required" || quality.review.status !== "findings") {
        throw new Error("No Review findings await approval");
      }
      const updatedAt = new Date().toISOString();
      const nextQuality: QualityState = { ...quality, approval: "approved", updatedAt };
      await this.persist({ ...this.state, quality: nextQuality, updatedAt });
    });
  }

  async confirm(input: string): Promise<{ confirmedIds: string[]; completed: boolean }> {
    return this.enqueue(async () => {
      const requirements = this.state.requirements;
      if (this.state.stage !== "awaiting_requirements_confirmation" || !requirements) {
        throw new Error("No requirements await confirmation");
      }
      if (requirements.questions.length > 0) {
        throw new Error("Cannot confirm with unresolved questions");
      }

      const itemIds = new Set(requirements.items.map((item) => item.id));
      const normalizedInput = input.trim();
      const selectedIds = normalizedInput === "全部确认" || normalizedInput === "确认全部"
        ? requirements.items.map((item) => item.id)
        : [...new Set(normalizedInput.match(/(?<![A-Za-z0-9_])(?:BUG|FEATURE|NFR)-\d+(?![A-Za-z0-9_])/g) ?? [])]
          .filter((id) => itemIds.has(id));
      if (selectedIds.length === 0) {
        throw new Error("No valid requirement IDs were confirmed");
      }

      const confirmed = new Set([...this.state.confirmedRequirementIds, ...selectedIds]);
      const confirmedIds = requirements.items.map((item) => item.id).filter((id) => confirmed.has(id));
      const completed = confirmedIds.length === requirements.items.length;
      const nextState: TaskState = {
        ...this.state,
        stage: completed ? "implementing" : "awaiting_requirements_confirmation",
        confirmedRequirementIds: confirmedIds,
        updatedAt: new Date().toISOString(),
      };
      await this.persist(nextState);

      return { confirmedIds, completed };
    });
  }

  async beginFileMutation(path: string): Promise<void> {
    await this.beginMutation({ kind: "file", path });
  }

  async completeFileMutation(path: string): Promise<void> {
    await this.completeMutation({ kind: "file", path });
  }

  async beginBashMutation(): Promise<void> {
    await this.beginMutation({ kind: "bash" });
  }

  async completeBashMutation(): Promise<void> {
    await this.completeMutation({ kind: "bash" });
  }

  private async beginMutation(mutation: InFlightMutation): Promise<void> {
    await this.enqueue(async () => {
      if (this.state.quality?.approval === "required") {
        throw new Error("Review findings require user approval before mutation");
      }
      if (!this.canMutate()) {
        throw new Error("Mutation requires confirmed requirements, a task plan, and a prepared Git development branch");
      }
      const nextState: TaskState = {
        ...this.state,
        stage: "blocked",
        changedFiles: mutation.kind === "file"
          ? [...new Set([...this.state.changedFiles, mutation.path])].sort()
          : [...this.state.changedFiles],
        inFlightMutation: structuredClone(mutation),
        blockedReason: MUTATION_IN_FLIGHT_REASON,
        updatedAt: new Date().toISOString(),
      };
      await this.persist(nextState);
    });
  }

  private async completeMutation(mutation: InFlightMutation): Promise<void> {
    await this.enqueue(async () => {
      if (this.state.stage !== "blocked"
        || this.state.blockedReason !== MUTATION_IN_FLIGHT_REASON
        || !sameMutation(this.state.inFlightMutation, mutation)) {
        throw new Error("No matching mutation awaits completion");
      }
      const nextState: TaskState = {
        ...this.state,
        stage: "implementing",
        quality: createQualityState(this.state.requirementRevision, this.state.changedFiles),
        updatedAt: new Date().toISOString(),
      };
      delete nextState.blockedReason;
      delete nextState.inFlightMutation;
      await this.persist(nextState);
    });
  }

  private async persist(nextState: TaskState): Promise<void> {
    try {
      await this.store.save(nextState, this.persistedState);
    } catch (error) {
      if (error instanceof TaskStateConflictError) {
        await this.reload();
      }
      throw error;
    }
    this.persistedState = nextState;
    this.state = nextState;
  }

  private async reload(): Promise<void> {
    const persistedState = await this.store.load(this.state.workspace);
    this.persistedState = persistedState;
    this.state = persistedState ?? createInitialState(this.state.workspace);
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationQueue.then(operation, operation);
    this.mutationQueue = result.then(() => undefined, () => undefined);
    return result;
  }
}

function sameMutation(left: InFlightMutation | undefined, right: InFlightMutation): boolean {
  return left?.kind === right.kind
    && (left.kind === "bash" || (right.kind === "file" && left.path === right.path));
}

function createInitialState(workspace: string): TaskState {
  return {
    version: 1,
    workspace,
    stage: "intake",
    requirementRevision: 0,
    confirmedRequirementIds: [],
    changedFiles: [],
    updatedAt: new Date().toISOString(),
  };
}

function createNotPreparedGitState(requirementRevision: number): GitPreparationState {
  return {
    requirementRevision,
    status: "not_prepared",
  };
}

function createQualityState(requirementRevision: number, changedFiles: string[]): QualityState {
  const updatedAt = new Date().toISOString();
  return {
    requirementRevision,
    review: {
      version: 1,
      requirementRevision,
      status: "not_run",
      summary: "尚未提交 Review 报告。",
      changedFiles: [...changedFiles],
      findings: [],
      updatedAt,
    },
    checks: {
      status: "not_run",
      selectedChecks: [],
      skippedChecks: [],
      diagnostics: [],
      updatedAt,
    },
    approval: "not_required",
    updatedAt,
  };
}

function sanitizeReviewReportForState(report: ReviewReport, requirementRevision: number): ReviewReport {
  if (report.version !== 1 || report.requirementRevision !== requirementRevision) {
    throw new Error("Review report must match the current requirement revision");
  }
  if (report.status === "clean" && report.findings.length > 0) {
    throw new Error("A clean Review report cannot contain findings");
  }
  if (report.status === "findings" && report.findings.length === 0) {
    throw new Error("A findings Review report must contain at least one finding");
  }
  if (report.status === "not_run") {
    throw new Error("Submit a completed Review report instead of not_run");
  }
  if (report.changedFiles.some((file) => !isSafeReviewPath(file)) || report.findings.some((finding) => !isSafeReviewPath(finding.file))) {
    throw new Error("Review paths must remain relative to the workspace");
  }
  return {
    version: 1,
    requirementRevision,
    status: report.status,
    summary: sanitizeText(report.summary),
    changedFiles: report.changedFiles.map(sanitizeText),
    findings: report.findings.map((finding) => ({
      id: finding.id,
      category: finding.category,
      severity: finding.severity,
      file: sanitizeText(finding.file),
      ...(finding.line === undefined ? {} : { line: finding.line }),
      title: sanitizeText(finding.title),
      reason: sanitizeText(finding.reason),
      impact: sanitizeText(finding.impact),
      suggestion: sanitizeText(finding.suggestion),
    })),
    updatedAt: sanitizeText(report.updatedAt),
  };
}

function isSafeReviewPath(value: string): boolean {
  return value.length > 0
    && !value.startsWith("/")
    && !value.startsWith("\\")
    && !/^[A-Za-z]:[\\/]/u.test(value)
    && !value.split(/[\\/]/u).includes("..");
}
