import { resolve } from "node:path";

import type {
  GitCommitResult,
  GitMergeResult,
  GitPreparationResult,
  GitPullRequestResult,
  GitPushResult,
  GitRollbackResult,
} from "../features/git/service.js";
import {
  assertValidRequirementDraft,
  hashRequirements,
  sanitizeChangeImpactReport,
  sanitizeRequirementDraft,
  sanitizeText,
  TaskStateConflictError,
  TaskStore,
} from "./state/index.js";
import { assertValidTaskPlan, getTaskPlanReadiness, sanitizeTaskPlan, updateTaskPlanItem, type TaskPlanUpdate } from "./plan/index.js";
import { collectReviewSnapshot } from "../features/review/service.js";
import type { CheckRunResult } from "../features/review/service.js";
import type { GitApprovalOperation, GitDeliveryState, GitPreparationState, InFlightMutation, MultiAgentLease, QualityCheckReport, QualityState, RequirementDraft, ReviewEvidence, ReviewReport, ReviewRequirementCoverage, ReviewTestGap, TaskPlan, TaskState } from "./types.js";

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
      && this.state.multiAgentLease === undefined
      && this.state.plan !== undefined
      && this.state.git?.status === "prepared"
      && (this.state.git.delivery === undefined || (this.state.git.delivery.status === "ready" && this.state.git.delivery.inFlight === undefined))
      && this.state.quality?.approval !== "required";
  }

  /**
   * Typed Sakura plans must advance their current implementation/test step
   * before a mutating Pi tool can run. Legacy plans without `kind` remain
   * compatible with the existing workflow state format.
   */
  canExecuteMutation(kind: InFlightMutation["kind"]): boolean {
    if (!this.canMutate()) return false;
    const plan = this.state.plan;
    if (!plan || !plan.items.some((item) => item.kind !== undefined)) return true;
    const current = getTaskPlanReadiness(plan).current;
    if (!current) return false;
    return kind === "file"
      ? current.kind === "implement"
      : current.kind === "implement" || current.kind === "test";
  }

  canUpdatePlan(): boolean {
    return this.state.stage === "implementing"
      && this.state.multiAgentLease === undefined
      && this.state.plan !== undefined
      && this.state.quality?.approval !== "required";
  }

  async acquireMultiAgentLease(batchId: string, ownerId: string, taskIds: string[]): Promise<MultiAgentLease> {
    return this.enqueue(async () => {
      if (this.state.multiAgentLease !== undefined) throw new Error(`Multi-agent batch is already active: ${this.state.multiAgentLease.batchId}`);
      if (this.state.stage === "completed" || this.state.stage === "blocked") throw new Error("Inactive or blocked tasks cannot acquire a multi-agent lease");
      const normalizedTaskIds = [...new Set(taskIds.map((taskId) => sanitizeText(taskId.trim())).filter(Boolean))];
      if (!batchId.trim() || !ownerId.trim() || normalizedTaskIds.length !== taskIds.length || normalizedTaskIds.length === 0) {
        throw new Error("Multi-agent lease requires a batch, owner, and unique task IDs");
      }
      const lease: MultiAgentLease = {
        version: 1,
        batchId: sanitizeText(batchId.trim()),
        ownerId: sanitizeText(ownerId.trim()),
        taskIds: normalizedTaskIds,
        status: "active",
        acquiredAt: new Date().toISOString(),
      };
      await this.persist({ ...this.state, multiAgentLease: lease, updatedAt: new Date().toISOString() });
      return structuredClone(lease);
    });
  }

  async releaseMultiAgentLease(batchId: string, ownerId: string): Promise<void> {
    await this.enqueue(async () => {
      const lease = this.state.multiAgentLease;
      if (!lease || lease.status !== "active") throw new Error("No matching active multi-agent lease");
      if (lease.batchId !== batchId || lease.ownerId !== ownerId) throw new Error("No matching active multi-agent lease");
      const nextState = { ...this.state, updatedAt: new Date().toISOString() };
      delete nextState.multiAgentLease;
      await this.persist(nextState);
    });
  }

  async markMultiAgentLeaseStale(): Promise<MultiAgentLease | undefined> {
    return this.enqueue(async () => {
      const lease = this.state.multiAgentLease;
      if (!lease) return undefined;
      if (lease.status === "stale") return structuredClone(lease);
      const stale: MultiAgentLease = { ...lease, status: "stale", staleAt: new Date().toISOString() };
      await this.persist({ ...this.state, multiAgentLease: stale, updatedAt: new Date().toISOString() });
      return structuredClone(stale);
    });
  }

  async recoverMultiAgentLease(batchId: string): Promise<void> {
    await this.enqueue(async () => {
      const lease = this.state.multiAgentLease;
      if (!lease || lease.status !== "stale" || lease.batchId !== batchId) throw new Error("No matching stale multi-agent lease");
      const nextState = { ...this.state, updatedAt: new Date().toISOString() };
      delete nextState.multiAgentLease;
      await this.persist(nextState);
    });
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
        delivery: { status: "ready" },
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

  async approveGitDelivery(operation: GitApprovalOperation): Promise<void> {
    await this.enqueue(async () => {
      if (this.state.stage !== "implementing" || !this.state.plan || this.state.git?.status !== "prepared") {
        throw new Error("Git delivery approval requires a prepared development branch and task plan");
      }
      const delivery = this.state.git.delivery ?? { status: "ready" as const };
      const updatedAt = new Date().toISOString();
      const nextDelivery: GitDeliveryState = {
        ...delivery,
        approval: {
          operation,
          requirementRevision: this.state.requirementRevision,
          approvedAt: updatedAt,
        },
      };
      await this.persist({
        ...this.state,
        git: { ...this.state.git, delivery: nextDelivery },
        updatedAt,
      });
    });
  }

  async assertGitDeliveryReady(operation: GitApprovalOperation): Promise<void> {
    await this.enqueue(async () => {
      assertGitDeliveryPreconditions(this.state, operation);
      if (operation === "commit") await assertCurrentReviewFingerprint(this.state);
    });
  }

  async beginGitDelivery(operation: GitApprovalOperation): Promise<void> {
    await this.enqueue(async () => {
      assertGitDeliveryPreconditions(this.state, operation);
      if (operation === "commit") await assertCurrentReviewFingerprint(this.state);
      assertGitApproval(this.state, operation);
      const delivery = this.state.git!.delivery ?? { status: "ready" as const };
      const updatedAt = new Date().toISOString();
      const nextDelivery: GitDeliveryState = {
        ...delivery,
        inFlight: { operation, startedAt: updatedAt },
      };
      await this.persist({ ...this.state, git: { ...this.state.git!, delivery: nextDelivery }, updatedAt });
    });
  }

  async failGitDelivery(reason: string): Promise<void> {
    await this.enqueue(async () => {
      const delivery = this.state.git?.delivery;
      if (!delivery?.inFlight) return;
      const updatedAt = new Date().toISOString();
      const nextDelivery: GitDeliveryState = {
        ...delivery,
        status: "blocked",
        blockedReason: sanitizeText(reason),
      };
      delete nextDelivery.approval;
      delete nextDelivery.inFlight;
      await this.persist({ ...this.state, git: { ...this.state.git!, delivery: nextDelivery }, updatedAt });
    });
  }

  async recordGitCommit(result: GitCommitResult): Promise<void> {
    await this.enqueue(async () => {
      assertGitDeliveryPreconditions(this.state, "commit", true);
      assertGitInFlight(this.state, "commit");
      assertGitApproval(this.state, "commit");
      const updatedAt = result.committedAt;
      const delivery: GitDeliveryState = {
        status: "committed",
        commitSha: result.commitSha,
        commitMessage: sanitizeText(result.message),
        changedFiles: result.changedFiles.map(sanitizeText),
        committedAt: updatedAt,
      };
      await this.persist({ ...this.state, git: { ...this.state.git!, delivery }, updatedAt });
    });
  }

  async recordGitPush(result: GitPushResult): Promise<void> {
    await this.enqueue(async () => {
      assertGitDeliveryPreconditions(this.state, "push", true);
      assertGitInFlight(this.state, "push");
      assertGitApproval(this.state, "push");
      const current = this.state.git!.delivery!;
      const updatedAt = result.pushedAt;
      const delivery: GitDeliveryState = {
        ...current,
        status: "pushed",
        commitSha: result.commitSha,
        pushedAt: updatedAt,
      };
      delete delivery.approval;
      delete delivery.inFlight;
      await this.persist({ ...this.state, git: { ...this.state.git!, delivery }, updatedAt });
    });
  }

  async recordGitPullRequest(result: GitPullRequestResult): Promise<void> {
    await this.enqueue(async () => {
      assertGitDeliveryPreconditions(this.state, "create_pr", true);
      assertGitInFlight(this.state, "create_pr");
      assertGitApproval(this.state, "create_pr");
      const updatedAt = result.createdAt;
      const delivery: GitDeliveryState = {
        ...this.state.git!.delivery!,
        status: "pr_open",
        pullRequest: {
          number: result.number,
          url: sanitizeText(result.url),
          title: sanitizeText(result.title),
          baseBranch: sanitizeText(result.baseBranch),
          headBranch: sanitizeText(result.headBranch),
          status: "open",
          createdAt: updatedAt,
        },
      };
      delete delivery.approval;
      delete delivery.inFlight;
      await this.persist({ ...this.state, git: { ...this.state.git!, delivery }, updatedAt });
    });
  }

  async recordGitMerge(result: GitMergeResult): Promise<void> {
    await this.enqueue(async () => {
      assertGitDeliveryPreconditions(this.state, "merge", true);
      assertGitInFlight(this.state, "merge");
      assertGitApproval(this.state, "merge");
      const current = this.state.git!.delivery!;
      if (current.pullRequest?.number !== result.number) throw new Error("Merged Pull Request does not match the persisted PR");
      const updatedAt = result.mergedAt;
      const delivery: GitDeliveryState = {
        ...current,
        status: "merged",
        mergedAt: updatedAt,
        pullRequest: { ...current.pullRequest, status: "merged", mergedAt: updatedAt },
      };
      delete delivery.approval;
      delete delivery.inFlight;
      await this.persist({ ...this.state, git: { ...this.state.git!, delivery }, updatedAt });
    });
  }

  async recordGitRollback(result: GitRollbackResult): Promise<void> {
    await this.enqueue(async () => {
      assertGitDeliveryPreconditions(this.state, "rollback", true);
      assertGitInFlight(this.state, "rollback");
      assertGitApproval(this.state, "rollback");
      const updatedAt = result.createdAt;
      const delivery: GitDeliveryState = {
        ...this.state.git!.delivery!,
        status: "rolled_back",
        rollbackTargetCommitSha: result.revertedCommitSha,
        rollbackCommitSha: result.rollbackCommitSha,
        rollbackBranch: sanitizeText(result.branch),
      };
      delete delivery.approval;
      delete delivery.inFlight;
      await this.persist({ ...this.state, git: { ...this.state.git!, delivery }, updatedAt });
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
      const sanitizedReport = sanitizeReviewReportForState(report, this.state.requirementRevision, this.state.changedFiles, this.state.requirements);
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
        ...(result.testGaps === undefined ? {} : { testGaps: result.testGaps.map(sanitizeReviewTestGap) }),
        ...(result.semantic === undefined ? {} : { semantic: sanitizeSemanticReviewReport(result.semantic) }),
        updatedAt: new Date().toISOString(),
      };
      const nextQuality: QualityState = {
        ...quality,
        ...(result.impact === undefined ? {} : { impact: sanitizeChangeImpactReport(result.impact) }),
        checks,
        updatedAt: checks.updatedAt,
      };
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
      if (!this.canExecuteMutation(mutation.kind)) {
        throw new Error("当前任务步骤未就绪：请先将当前实现或测试步骤更新为 in_progress");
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
        ...(this.state.git?.status === "prepared"
          ? { git: { ...this.state.git, delivery: { status: "ready" as const } } }
          : {}),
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

function assertGitDeliveryPreconditions(state: TaskState, operation: GitApprovalOperation, allowInFlight = false): void {
  if (state.stage !== "implementing" || !state.requirements || !state.plan || state.git?.status !== "prepared") {
    throw new Error("Git delivery requires confirmed requirements, a task plan, and a prepared development branch");
  }
  const delivery = state.git.delivery ?? { status: "ready" as const };
  if (delivery.inFlight !== undefined && (!allowInFlight || delivery.inFlight.operation !== operation)) {
    throw new Error(`Git ${delivery.inFlight.operation} is already in progress`);
  }
  if (operation === "commit") {
    if (state.plan.items.some((item) => item.status !== "completed")) throw new Error("Git commit requires every task plan item to be completed");
    if (state.quality?.review.status !== "clean" && !(state.quality?.review.status === "findings" && state.quality.approval === "approved")) {
      throw new Error("Git commit requires a clean or approved Review report");
    }
    if (state.quality.checks.status !== "passed") throw new Error("Git commit requires passed automated checks");
    if (delivery.status !== "ready") throw new Error(`Git commit requires delivery status ready, current status is ${delivery.status}`);
  } else if (operation === "push") {
    if (delivery.status !== "committed") throw new Error("Git push requires a committed development branch");
  } else if (operation === "create_pr") {
    if (delivery.status !== "pushed") throw new Error("Creating a Pull Request requires a pushed development branch");
  } else if (operation === "merge") {
    if (delivery.status !== "pr_open" || delivery.pullRequest?.status !== "open") throw new Error("Merging requires an open Pull Request");
  } else if (operation === "rollback") {
    if (delivery.status !== "merged" || delivery.pullRequest?.status !== "merged") throw new Error("Rollback requires a merged Pull Request");
  }
}

function assertGitInFlight(state: TaskState, operation: GitApprovalOperation): void {
  if (state.git?.delivery?.inFlight?.operation !== operation) {
    throw new Error(`Git ${operation} has no persisted in-flight operation`);
  }
}

function assertGitApproval(state: TaskState, operation: GitApprovalOperation): void {
  const approval = state.git?.delivery?.approval;
  if (!approval || approval.operation !== operation || approval.requirementRevision !== state.requirementRevision) {
    throw new Error(`Git ${operation} requires explicit user confirmation`);
  }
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
      testGaps: [],
      updatedAt,
    },
    approval: "not_required",
    updatedAt,
  };
}

function sanitizeReviewReportForState(report: ReviewReport, requirementRevision: number, expectedChangedFiles: string[], requirements: RequirementDraft): ReviewReport {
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
  if (expectedChangedFiles.length > 0 && !samePathSet(report.changedFiles, expectedChangedFiles)) {
    throw new Error("Review changed-file scope is stale or incomplete; rerun Review for the current changed files");
  }
  if (report.changedFiles.some((file) => !isSafeReviewPath(file)) || report.findings.some((finding) => !isSafeReviewPath(finding.file))) {
    throw new Error("Review paths must remain relative to the workspace");
  }
  if (report.diffFingerprint !== undefined && !isReviewFingerprint(report.diffFingerprint)) {
    throw new Error("Review diff fingerprint is invalid");
  }
  const coverage = report.coverage === undefined ? undefined : sanitizeReviewCoverage(report.coverage, requirements);
  const uncoveredRequirementIds = coverage === undefined
    ? undefined
    : requirements.items.map((item) => item.id).filter((id) => !coverage.some((entry) => entry.requirementId === id));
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
      ...(finding.requirementIds === undefined ? {} : { requirementIds: sanitizeReviewRequirementIds(finding.requirementIds, requirements, "Review finding") }),
      ...(finding.confidence === undefined ? {} : { confidence: finding.confidence }),
      ...(finding.evidence === undefined ? {} : { evidence: sanitizeText(finding.evidence) }),
    })),
    ...(report.evidence === undefined ? {} : { evidence: sanitizeReviewEvidence(report.evidence) }),
    ...(report.diffFingerprint === undefined ? {} : { diffFingerprint: report.diffFingerprint }),
    ...(coverage === undefined ? {} : { coverage }),
    ...(uncoveredRequirementIds === undefined ? {} : { uncoveredRequirementIds }),
    updatedAt: sanitizeText(report.updatedAt),
  };
}

function sanitizeReviewCoverage(coverage: ReviewRequirementCoverage[], requirements: RequirementDraft): ReviewRequirementCoverage[] {
  const requirementIds = new Set<string>();
  return coverage.map((entry) => {
    if (!requirements.items.some((item) => item.id === entry.requirementId)) {
      throw new Error(`Review coverage references unknown requirement ${entry.requirementId}`);
    }
    if (requirementIds.has(entry.requirementId)) {
      throw new Error(`Review coverage contains duplicate requirement ${entry.requirementId}`);
    }
    requirementIds.add(entry.requirementId);
    if (entry.evidence.trim().length === 0) {
      throw new Error(`Review coverage evidence is required for ${entry.requirementId}`);
    }
    return {
      requirementId: entry.requirementId,
      status: entry.status,
      evidence: sanitizeText(entry.evidence),
    };
  });
}

function sanitizeReviewRequirementIds(ids: string[], requirements: RequirementDraft, label: string): string[] {
  const knownIds = new Set(requirements.items.map((item) => item.id));
  const uniqueIds = new Set<string>();
  for (const id of ids) {
    if (!knownIds.has(id)) throw new Error(`${label} references unknown requirement ${id}`);
    if (uniqueIds.has(id)) throw new Error(`${label} contains duplicate requirement ${id}`);
    uniqueIds.add(id);
  }
  return [...uniqueIds];
}

function sanitizeReviewEvidence(evidence: ReviewEvidence): ReviewEvidence {
  if (evidence.affectedFiles.some((file) => !isSafeReviewPath(file)) || evidence.affectedTests.some((file) => !isSafeReviewPath(file))) {
    throw new Error("Review evidence paths must remain relative to the workspace");
  }
  return {
    requirementIds: evidence.requirementIds.map(sanitizeText),
    affectedFiles: evidence.affectedFiles.map(sanitizeText),
    affectedTests: evidence.affectedTests.map(sanitizeText),
    selectedChecks: evidence.selectedChecks.map(sanitizeText),
    checkStatus: evidence.checkStatus,
  };
}

function sanitizeReviewTestGap(gap: ReviewTestGap): ReviewTestGap {
  if (!isSafeReviewPath(gap.file) || gap.suggestedTests.some((file) => !isSafeReviewPath(file))) {
    throw new Error("Review test-gap paths must remain relative to the workspace");
  }
  return {
    file: sanitizeText(gap.file),
    reason: sanitizeText(gap.reason),
    suggestedTests: gap.suggestedTests.map(sanitizeText),
  };
}

function sanitizeSemanticReviewReport(report: QualityCheckReport["semantic"]): NonNullable<QualityCheckReport["semantic"]> {
  if (report === undefined) throw new Error("Semantic Review report is missing");
  return {
    version: 1,
    status: report.status,
    confidence: report.confidence,
    changes: report.changes.map((change) => ({
      kind: change.kind,
      file: sanitizeText(change.file),
      line: change.line,
      name: sanitizeText(change.name),
      confidence: change.confidence,
      summary: sanitizeText(change.summary),
      evidence: sanitizeText(change.evidence),
      affectedFiles: change.affectedFiles.map(sanitizeText),
      affectedTests: change.affectedTests.map(sanitizeText),
    })),
    warnings: report.warnings.map(sanitizeText),
  };
}

function samePathSet(left: string[], right: string[]): boolean {
  const normalize = (paths: string[]) => [...new Set(paths)].sort();
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));
}

function isReviewFingerprint(value: string): boolean {
  return /^[0-9a-f]{64}$/u.test(value);
}

async function assertCurrentReviewFingerprint(state: TaskState): Promise<void> {
  const expected = state.quality?.review.diffFingerprint;
  if (expected === undefined) return;
  const snapshot = await collectReviewSnapshot(state.workspace);
  if (snapshot.status === "not_available") {
    throw new Error("Git commit requires a readable current Review diff; rerun Review after restoring the Git workspace");
  }
  if (snapshot.fingerprint !== expected) {
    throw new Error("Review diff fingerprint is stale; rerun Review and automated checks before committing");
  }
}

function isSafeReviewPath(value: string): boolean {
  return value.length > 0
    && !value.startsWith("/")
    && !value.startsWith("\\")
    && !/^[A-Za-z]:[\\/]/u.test(value)
    && !value.split(/[\\/]/u).includes("..");
}
