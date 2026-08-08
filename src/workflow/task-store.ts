import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { assertValidTaskPlan, isTaskPlan, sanitizeTaskPlan } from "./plan.js";
import type {
  ChangeImpactReport,
  CheckDiagnostic,
  DependencyEdge,
  GitApprovalOperation,
  GitApprovalState,
  GitDeliveryState,
  GitDeliveryInFlight,
  GitPullRequestState,
  GitPreparationState,
  InFlightMutation,
  QualityCheckReport,
  QualityState,
  RequirementDraft,
  RequirementItem,
  RequirementQuestion,
  ReviewFinding,
  ReviewEvidence,
  ReviewReport,
  ReviewRequirementCoverage,
  ReviewTestGap,
  SemanticReviewReport,
  TaskState,
} from "./types.js";

interface LockOptions {
  realpath: boolean;
  stale: number;
  update: number;
  retries: {
    retries: number;
    factor: number;
    minTimeout: number;
    maxTimeout: number;
    randomize: boolean;
  };
}

interface ProperLockfile {
  lock(path: string, options: LockOptions): Promise<() => Promise<void>>;
  check(path: string, options: Pick<LockOptions, "realpath">): Promise<boolean>;
}

const require = createRequire(import.meta.url);
const properLockfile = require("proper-lockfile") as ProperLockfile;

export class TaskStateConflictError extends Error {
  readonly code = "TASK_STATE_CONFLICT";

  constructor() {
    super("Task state changed since it was loaded");
    this.name = "TaskStateConflictError";
  }
}

export class TaskStore {
  readonly root: string;

  constructor(root = join(homedir(), ".sakura", "tasks")) {
    this.root = resolve(root);
  }

  pathFor(workspace: string): string {
    const hash = createHash("sha256").update(resolve(workspace)).digest("hex");
    return join(this.root, `${hash}.json`);
  }

  async load(workspace: string): Promise<TaskState | undefined> {
    const resolvedWorkspace = resolve(workspace);
    let contents: string;

    try {
      contents = await readFile(this.pathFor(resolvedWorkspace), "utf8");
    } catch (error: unknown) {
      if (isErrnoException(error, "ENOENT")) {
        return undefined;
      }
      throw error;
    }

    const state: unknown = JSON.parse(contents);
    if (!isTaskState(state)) {
      throw new Error("Invalid or unsupported task state");
    }
    if (state.workspace !== resolvedWorkspace) {
      throw new Error("Task state workspace mismatch");
    }

    return state;
  }

  async save(state: TaskState, expectedState: TaskState | undefined): Promise<void> {
    const filePath = this.pathFor(state.workspace);
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    await chmod(this.root, 0o700).catch(() => undefined);

    const sanitizedState = sanitizeTaskState(state);
    if (!isTaskState(sanitizedState)) {
      throw new Error("Invalid task state");
    }
    let committed = false;
    const release = await properLockfile.lock(filePath, {
      realpath: false,
      stale: 10_000,
      update: 2_000,
      retries: {
        retries: 20,
        factor: 1.2,
        minTimeout: 5,
        maxTimeout: 50,
        randomize: true,
      },
    });
    try {
      await lstat(`${filePath}.lock`);
      const currentState = await this.load(state.workspace);
      if (taskStateToken(currentState) !== taskStateToken(expectedState)) {
        throw new TaskStateConflictError();
      }

      const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporaryPath, `${JSON.stringify(sanitizedState, null, 2)}\n`, { mode: 0o600 });
        await rename(temporaryPath, filePath);
        committed = true;
        await chmod(filePath, 0o600).catch(() => undefined);
      } finally {
        await unlink(temporaryPath).catch(() => undefined);
      }
    } finally {
      try {
        await release();
      } catch (error) {
        let lockRemains: boolean;
        try {
          lockRemains = await properLockfile.check(filePath, { realpath: false });
        } catch {
          throw error;
        }
        if (lockRemains || !committed) throw error;
        let committedStateMatches = false;
        try {
          committedStateMatches = taskStateToken(await this.load(state.workspace)) === taskStateToken(sanitizedState);
        } catch {
          throw error;
        }
        if (!committedStateMatches) throw error;
      }
    }
  }
}

function taskStateToken(state: TaskState | undefined): string {
  if (!state) return "missing";
  const sanitized = sanitizeTaskState(state);
  return createHash("sha256").update(JSON.stringify(sanitized)).digest("hex");
}

export function sanitizeRequirementDraft(draft: RequirementDraft): RequirementDraft {
  assertValidRequirementDraft(draft);
  return {
    summary: sanitizeText(draft.summary),
    source: draft.source,
    items: draft.items.map(sanitizeRequirementItem),
    questions: draft.questions.map(sanitizeRequirementQuestion),
  };
}

export function sanitizeTaskState(state: TaskState): TaskState {
  const sanitized: TaskState = {
    version: state.version,
    workspace: state.workspace,
    stage: state.stage,
    requirementRevision: state.requirementRevision,
    confirmedRequirementIds: [...state.confirmedRequirementIds],
    changedFiles: [...state.changedFiles],
    updatedAt: state.updatedAt,
  };
  if (state.requirements !== undefined) {
    sanitized.requirements = sanitizeRequirementDraft(state.requirements);
    sanitized.requirementsHash = hashRequirements(sanitized.requirements);
    if (state.plan !== undefined) {
      assertValidTaskPlan(state.plan, sanitized.requirements, state.requirementRevision);
      sanitized.plan = sanitizeTaskPlan(state.plan);
    }
    if (state.quality !== undefined) {
      if (state.plan === undefined) throw new Error("Quality state requires a persisted task plan");
      assertValidQualityState(state.quality, sanitized.requirements, state.requirementRevision);
      sanitized.quality = sanitizeQualityState(state.quality);
    }
    if (state.git !== undefined) {
      if (state.plan === undefined) throw new Error("Git preparation state requires a persisted task plan");
      assertValidGitPreparationState(state.git, state.requirementRevision);
      sanitized.git = sanitizeGitPreparationState(state.git);
    }
  } else if (state.plan !== undefined) {
    throw new Error("Task plan requires persisted requirements");
  } else if (state.quality !== undefined) {
    throw new Error("Quality state requires persisted requirements");
  } else if (state.git !== undefined) {
    throw new Error("Git preparation state requires persisted requirements");
  }
  if (state.blockedReason !== undefined) {
    sanitized.blockedReason = sanitizeText(state.blockedReason);
  }
  if (state.inFlightMutation !== undefined) {
    sanitized.inFlightMutation = structuredClone(state.inFlightMutation);
  }
  return sanitized;
}

export function assertValidRequirementDraft(value: unknown): asserts value is RequirementDraft {
  const issues: string[] = [];
  if (!isRecord(value)) {
    throw new Error("Invalid requirements: must be an object");
  }

  assertOnlyKeys(value, ["summary", "source", "items", "questions"], "requirements", issues);
  assertNonEmptyString(value.summary, "summary", issues);
  if (value.source !== "text" && value.source !== "image" && value.source !== "mixed") {
    issues.push("source must be text, image, or mixed");
  }

  if (!Array.isArray(value.items) || value.items.length === 0) {
    issues.push("items must contain at least one item");
  } else {
    const ids = new Set<string>();
    value.items.forEach((item, index) => {
      const itemPath = `items[${index}]`;
      if (!isRecord(item)) {
        issues.push(`${itemPath} must be an object`);
        return;
      }
      assertOnlyKeys(item, ["id", "kind", "title", "currentBehavior", "expectedBehavior", "evidence", "scope", "acceptanceCriteria"], itemPath, issues);
      if (typeof item.id !== "string" || !/^(BUG|FEATURE|NFR)-[1-9][0-9]*$/.test(item.id)) {
        issues.push(`${itemPath}.id is invalid`);
      } else {
        if (ids.has(item.id)) issues.push(`duplicate item ID ${item.id}`);
        ids.add(item.id);
        const prefix = item.id.split("-", 1)[0];
        const expectedKind = prefix === "BUG" ? "bug" : prefix === "FEATURE" ? "feature" : "nfr";
        if (item.kind !== expectedKind) issues.push(`${itemPath} ID-kind mismatch`);
      }
      if (item.kind !== "bug" && item.kind !== "feature" && item.kind !== "nfr") {
        issues.push(`${itemPath}.kind is invalid`);
      }
      assertNonEmptyString(item.title, `${itemPath}.title`, issues);
      for (const key of ["currentBehavior", "expectedBehavior", "evidence"] as const) {
        if (hasOwn(item, key)) assertNonEmptyString(item[key], `${itemPath}.${key}`, issues);
      }
      assertStringArray(item.scope, `${itemPath}.scope`, issues);
      assertStringArray(item.acceptanceCriteria, `${itemPath}.acceptanceCriteria`, issues, 1);
    });
  }

  if (!Array.isArray(value.questions)) {
    issues.push("questions must be an array");
  } else {
    const ids = new Set<string>();
    value.questions.forEach((question, index) => {
      const questionPath = `questions[${index}]`;
      if (!isRecord(question)) {
        issues.push(`${questionPath} must be an object`);
        return;
      }
      assertOnlyKeys(question, ["id", "question", "hypotheses"], questionPath, issues);
      if (typeof question.id !== "string" || !/^Q-[1-9][0-9]*$/.test(question.id)) {
        issues.push(`${questionPath}.id is invalid`);
      } else {
        if (ids.has(question.id)) issues.push(`duplicate question ID ${question.id}`);
        ids.add(question.id);
      }
      assertNonEmptyString(question.question, `${questionPath}.question`, issues);
      assertStringArray(question.hypotheses, `${questionPath}.hypotheses`, issues, 2, 3);
    });
  }

  if (issues.length > 0) {
    throw new Error(`Invalid requirements: ${issues.join("; ")}`);
  }
}

export function hashRequirements(draft: RequirementDraft): string {
  return createHash("sha256").update(JSON.stringify(draft)).digest("hex");
}

function isErrnoException(error: unknown, code: string): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function isTaskState(value: unknown): value is TaskState {
  if (!isRecord(value)
    || !hasOnlyKeys(value, ["version", "workspace", "stage", "requirementRevision", "requirements", "requirementsHash", "confirmedRequirementIds", "changedFiles", "plan", "quality", "git", "inFlightMutation", "blockedReason", "updatedAt"])
    || value.version !== 1
    || typeof value.workspace !== "string"
    || !isWorkflowStage(value.stage)
    || !isNonNegativeInteger(value.requirementRevision)
    || !isStringArray(value.confirmedRequirementIds)
    || !isStringArray(value.changedFiles)
    || typeof value.updatedAt !== "string"
    || (hasOwn(value, "requirements") && !isRequirementDraft(value.requirements))
    || (hasOwn(value, "requirementsHash") && typeof value.requirementsHash !== "string")
    || (hasOwn(value, "plan") && !isTaskPlan(value.plan, isRequirementDraft(value.requirements) ? value.requirements : undefined, value.requirementRevision))
    || (hasOwn(value, "plan") && value.stage !== "implementing" && value.stage !== "blocked" && value.stage !== "completed")
    || (hasOwn(value, "quality") && (!hasOwn(value, "plan") || !isRequirementDraft(value.requirements) || !isQualityState(value.quality, value.requirementRevision)))
    || (hasOwn(value, "git") && (!hasOwn(value, "plan") || !isRequirementDraft(value.requirements) || !isGitPreparationState(value.git, value.requirementRevision)))
    || (hasOwn(value, "inFlightMutation") && !isInFlightMutation(value.inFlightMutation))
    || (hasOwn(value, "inFlightMutation") && value.stage !== "blocked")
    || (hasOwn(value, "blockedReason") && typeof value.blockedReason !== "string")) {
    return false;
  }

  if (typeof value.blockedReason === "string" && value.blockedReason !== sanitizeText(value.blockedReason)) {
    return false;
  }

  const requirements = value.requirements;
  const requirementsHash = value.requirementsHash;
  if (requirements !== undefined) {
    if (!isRequirementDraft(requirements)
      || JSON.stringify(requirements) !== JSON.stringify(sanitizeRequirementDraft(requirements))
      || requirementsHash !== hashRequirements(requirements)) {
      return false;
    }
    if (value.quality !== undefined) {
      if (!isQualityState(value.quality, value.requirementRevision)) return false;
      if (JSON.stringify(value.quality) !== JSON.stringify(sanitizeQualityState(value.quality))) return false;
    }
  } else if (requirementsHash !== undefined) {
    return false;
  }

  if (value.stage !== "implementing") {
    return true;
  }

  const requirementRevision = value.requirementRevision;
  const confirmedRequirementIds = value.confirmedRequirementIds;
  return isRequirementDraft(requirements)
    && typeof requirementsHash === "string"
    && requirementsHash === hashRequirements(requirements)
    && isNonNegativeInteger(requirementRevision)
    && requirementRevision > 0
    && isStringArray(confirmedRequirementIds)
    && requirements.questions.length === 0
    && hasExactRequirementIds(requirements.items, confirmedRequirementIds);
}

function assertValidQualityState(value: unknown, _requirements: RequirementDraft | undefined, requirementRevision: number): asserts value is QualityState {
  const issues: string[] = [];
  if (!isRecord(value)) {
    throw new Error("Invalid quality state: must be an object");
  }
  assertOnlyKeys(value, ["requirementRevision", "review", "checks", "impact", "approval", "updatedAt"], "quality", issues);
  if (value.requirementRevision !== requirementRevision) issues.push("quality.requirementRevision is stale");
  if (!isReviewReport(value.review, requirementRevision)) issues.push("quality.review is invalid");
  if (!isQualityCheckReport(value.checks)) issues.push("quality.checks is invalid");
  if (value.impact !== undefined && !isChangeImpactReport(value.impact)) issues.push("quality.impact is invalid");
  if (value.approval !== "not_required" && value.approval !== "required" && value.approval !== "approved") {
    issues.push("quality.approval is invalid");
  }
  const review = isReviewReport(value.review, requirementRevision) ? value.review : undefined;
  if (value.approval === "required" && review?.status !== "findings" && review?.status !== "incomplete") {
    issues.push("quality.approval requires unresolved Review findings");
  }
  if (value.approval === "approved" && review?.status !== "findings") {
    issues.push("quality.approval approved requires Review findings");
  }
  assertNonEmptyString(value.updatedAt, "quality.updatedAt", issues);
  if (issues.length > 0) throw new Error(`Invalid quality state: ${issues.join("; ")}`);
}

function sanitizeQualityState(state: QualityState): QualityState {
  assertValidQualityState(state, undefined, state.requirementRevision);
  return {
    requirementRevision: state.requirementRevision,
    review: sanitizeReviewReport(state.review),
    checks: sanitizeQualityCheckReport(state.checks),
    ...(state.impact === undefined ? {} : { impact: sanitizeChangeImpactReport(state.impact) }),
    approval: state.approval,
    updatedAt: sanitizeText(state.updatedAt),
  };
}

function assertValidChangeImpactReport(value: unknown): asserts value is ChangeImpactReport {
  const issues: string[] = [];
  if (!isRecord(value)) {
    throw new Error("Invalid change impact report: must be an object");
  }
  assertOnlyKeys(value, ["version", "status", "changedFiles", "affectedFiles", "affectedTests", "dependencyEdges", "risk", "confidence", "fullCheckRequired", "warnings", "updatedAt"], "quality.impact", issues);
  if (value.version !== 1) issues.push("quality.impact.version is invalid");
  if (value.status !== "ready" && value.status !== "not_available" && value.status !== "incomplete") issues.push("quality.impact.status is invalid");
  for (const [name, files] of [["changedFiles", value.changedFiles], ["affectedFiles", value.affectedFiles], ["affectedTests", value.affectedTests]] as const) {
    if (!isStringArray(files) || files.some((file) => !isSafeRelativePath(file))) issues.push(`quality.impact.${name} is invalid`);
  }
  if (!Array.isArray(value.dependencyEdges) || !value.dependencyEdges.every(isDependencyEdge)) issues.push("quality.impact.dependencyEdges is invalid");
  if (value.risk !== "high" && value.risk !== "medium" && value.risk !== "low") issues.push("quality.impact.risk is invalid");
  if (value.confidence !== "high" && value.confidence !== "medium" && value.confidence !== "low") issues.push("quality.impact.confidence is invalid");
  if (typeof value.fullCheckRequired !== "boolean") issues.push("quality.impact.fullCheckRequired is invalid");
  if (!isStringArray(value.warnings) || value.warnings.some((warning) => warning !== sanitizeText(warning))) issues.push("quality.impact.warnings is invalid");
  assertNonEmptyString(value.updatedAt, "quality.impact.updatedAt", issues);
  if (issues.length > 0) throw new Error(`Invalid change impact report: ${issues.join("; ")}`);
}

function isChangeImpactReport(value: unknown): value is ChangeImpactReport {
  try {
    assertValidChangeImpactReport(value);
    return true;
  } catch {
    return false;
  }
}

function isDependencyEdge(value: unknown): value is DependencyEdge {
  return isRecord(value)
    && hasOnlyKeys(value, ["from", "to"])
    && typeof value.from === "string"
    && isSafeRelativePath(value.from)
    && typeof value.to === "string"
    && isSafeRelativePath(value.to);
}

export function sanitizeChangeImpactReport(report: ChangeImpactReport): ChangeImpactReport {
  assertValidChangeImpactReport(report);
  return {
    version: 1,
    status: report.status,
    changedFiles: report.changedFiles.map(sanitizeText),
    affectedFiles: report.affectedFiles.map(sanitizeText),
    affectedTests: report.affectedTests.map(sanitizeText),
    dependencyEdges: report.dependencyEdges.map((edge) => ({ from: sanitizeText(edge.from), to: sanitizeText(edge.to) })),
    risk: report.risk,
    confidence: report.confidence,
    fullCheckRequired: report.fullCheckRequired,
    warnings: report.warnings.map(sanitizeText),
    updatedAt: sanitizeText(report.updatedAt),
  };
}

function isQualityState(value: unknown, requirementRevision: number): value is QualityState {
  try {
    assertValidQualityState(value, undefined, requirementRevision);
    return true;
  } catch {
    return false;
  }
}

function assertValidGitPreparationState(value: unknown, requirementRevision: number): asserts value is GitPreparationState {
  const issues: string[] = [];
  if (!isRecord(value)) {
    throw new Error("Invalid Git preparation state: must be an object");
  }
  assertOnlyKeys(value, ["requirementRevision", "status", "repositoryRoot", "remoteName", "defaultBranch", "developmentBranch", "syncedCommit", "preparedAt", "blockedReason", "delivery"], "git", issues);
  if (value.requirementRevision !== requirementRevision || !isNonNegativeInteger(value.requirementRevision)) {
    issues.push("git.requirementRevision is stale or invalid");
  }
  if (value.status !== "not_prepared" && value.status !== "prepared" && value.status !== "blocked") {
    issues.push("git.status is invalid");
  }

  const preparedFields = ["repositoryRoot", "remoteName", "defaultBranch", "developmentBranch", "syncedCommit", "preparedAt"] as const;
  if (value.status === "prepared") {
    if (typeof value.repositoryRoot !== "string" || !isAbsolute(value.repositoryRoot)) issues.push("git.repositoryRoot must be absolute");
    if (typeof value.remoteName !== "string" || !/^[A-Za-z0-9._-]+$/u.test(value.remoteName)) issues.push("git.remoteName is invalid");
    if (typeof value.defaultBranch !== "string" || !isSafeGitRef(value.defaultBranch)) issues.push("git.defaultBranch is invalid");
    if (typeof value.developmentBranch !== "string" || !/^sakura\/(?:fix|feat|task)\/[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value.developmentBranch)) {
      issues.push("git.developmentBranch is invalid");
    }
    if (typeof value.syncedCommit !== "string" || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(value.syncedCommit)) issues.push("git.syncedCommit is invalid");
    if (typeof value.preparedAt !== "string" || value.preparedAt.trim().length === 0) issues.push("git.preparedAt is invalid");
    if (value.blockedReason !== undefined) issues.push("prepared Git state cannot contain blockedReason");
    if (value.delivery !== undefined) {
      try {
        assertValidGitDeliveryState(value.delivery, requirementRevision);
      } catch (error) {
        issues.push(error instanceof Error ? error.message : "git.delivery is invalid");
      }
    }
  } else {
    for (const field of preparedFields) {
      if (value[field] !== undefined) issues.push(`git.${field} is only allowed for prepared state`);
    }
    if (value.status === "blocked" && (typeof value.blockedReason !== "string" || value.blockedReason.trim().length === 0)) {
      issues.push("blocked Git state requires blockedReason");
    }
    if (value.status === "not_prepared" && value.blockedReason !== undefined) {
      issues.push("not_prepared Git state cannot contain blockedReason");
    }
    if (value.delivery !== undefined) issues.push("git.delivery is only allowed for prepared state");
  }
  if (typeof value.blockedReason === "string" && value.blockedReason !== sanitizeText(value.blockedReason)) {
    issues.push("git.blockedReason contains unsafe text");
  }
  if (issues.length > 0) throw new Error(`Invalid Git preparation state: ${issues.join("; ")}`);
}

function sanitizeGitPreparationState(state: GitPreparationState): GitPreparationState {
  assertValidGitPreparationState(state, state.requirementRevision);
  if (state.status === "prepared") {
    return {
      requirementRevision: state.requirementRevision,
      status: "prepared",
      repositoryRoot: resolve(state.repositoryRoot!),
      remoteName: sanitizeText(state.remoteName!),
      defaultBranch: sanitizeText(state.defaultBranch!),
      developmentBranch: sanitizeText(state.developmentBranch!),
      syncedCommit: state.syncedCommit!,
      preparedAt: sanitizeText(state.preparedAt!),
      ...(state.delivery === undefined ? {} : { delivery: sanitizeGitDeliveryState(state.delivery) }),
    };
  }
  return {
    requirementRevision: state.requirementRevision,
    status: state.status,
    ...(state.blockedReason === undefined ? {} : { blockedReason: sanitizeText(state.blockedReason) }),
  };
}

function assertValidGitDeliveryState(value: unknown, requirementRevision: number): asserts value is GitDeliveryState {
  const issues: string[] = [];
  if (!isRecord(value)) throw new Error("Invalid Git delivery state: must be an object");
  assertOnlyKeys(value, ["status", "commitSha", "commitMessage", "changedFiles", "committedAt", "pushedAt", "pullRequest", "mergedAt", "rollbackTargetCommitSha", "rollbackCommitSha", "rollbackBranch", "blockedReason", "approval", "inFlight"], "git.delivery", issues);
  if (value.status !== "ready" && value.status !== "committed" && value.status !== "pushed" && value.status !== "pr_open" && value.status !== "merged" && value.status !== "rolled_back" && value.status !== "blocked") {
    issues.push("git.delivery.status is invalid");
  }
  for (const field of ["commitSha", "rollbackTargetCommitSha", "rollbackCommitSha"] as const) {
    if (value[field] !== undefined && (typeof value[field] !== "string" || !isCommitSha(value[field]))) {
      issues.push(`git.delivery.${field} is invalid`);
    }
  }
  if (value.commitMessage !== undefined && (typeof value.commitMessage !== "string" || value.commitMessage.trim().length === 0)) issues.push("git.delivery.commitMessage is invalid");
  if (value.changedFiles !== undefined && (!isStringArray(value.changedFiles) || value.changedFiles.some((file) => !isSafeRelativePath(file)))) issues.push("git.delivery.changedFiles is invalid");
  for (const field of ["committedAt", "pushedAt", "mergedAt"] as const) {
    if (value[field] !== undefined && (typeof value[field] !== "string" || value[field].trim().length === 0)) issues.push(`git.delivery.${field} is invalid`);
  }
  if (value.pullRequest !== undefined) {
    try {
      assertValidGitPullRequestState(value.pullRequest);
    } catch (error) {
      issues.push(error instanceof Error ? error.message : "git.delivery.pullRequest is invalid");
    }
  }
  if (value.rollbackBranch !== undefined && (typeof value.rollbackBranch !== "string" || !isSafeGitRef(value.rollbackBranch))) issues.push("git.delivery.rollbackBranch is invalid");
  if (value.blockedReason !== undefined && (typeof value.blockedReason !== "string" || value.blockedReason.trim().length === 0 || value.blockedReason !== sanitizeText(value.blockedReason))) issues.push("git.delivery.blockedReason is invalid");
  if (value.approval !== undefined) {
    try {
      assertValidGitApprovalState(value.approval, requirementRevision);
    } catch (error) {
      issues.push(error instanceof Error ? error.message : "git.delivery.approval is invalid");
    }
  }
  if (value.inFlight !== undefined) {
    try {
      assertValidGitDeliveryInFlight(value.inFlight);
    } catch (error) {
      issues.push(error instanceof Error ? error.message : "git.delivery.inFlight is invalid");
    }
  }
  if (value.status === "blocked" && value.blockedReason === undefined) issues.push("blocked Git delivery state requires blockedReason");
  if (issues.length > 0) throw new Error(`Invalid Git delivery state: ${issues.join("; ")}`);
}

function assertValidGitPullRequestState(value: unknown): asserts value is GitPullRequestState {
  if (!isRecord(value)
    || !hasOnlyKeys(value, ["number", "url", "title", "baseBranch", "headBranch", "status", "createdAt", "mergedAt"])
    || !Number.isSafeInteger(value.number)
    || (value.number as number) < 1
    || typeof value.url !== "string"
    || typeof value.title !== "string"
    || typeof value.baseBranch !== "string"
    || !isSafeGitRef(value.baseBranch)
    || typeof value.headBranch !== "string"
    || !isSafeGitRef(value.headBranch)
    || (value.status !== "open" && value.status !== "merged")
    || typeof value.createdAt !== "string"
    || (value.mergedAt !== undefined && typeof value.mergedAt !== "string")) {
    throw new Error("git.delivery.pullRequest is invalid");
  }
}

function assertValidGitApprovalState(value: unknown, requirementRevision: number): asserts value is GitApprovalState {
  if (!isRecord(value)
    || !hasOnlyKeys(value, ["operation", "requirementRevision", "approvedAt"])
    || !isGitApprovalOperation(value.operation)
    || value.requirementRevision !== requirementRevision
    || typeof value.approvedAt !== "string"
    || value.approvedAt.trim().length === 0) {
    throw new Error("git.delivery.approval is invalid");
  }
}

function assertValidGitDeliveryInFlight(value: unknown): asserts value is GitDeliveryInFlight {
  if (!isRecord(value)
    || !hasOnlyKeys(value, ["operation", "startedAt"])
    || !isGitApprovalOperation(value.operation)
    || typeof value.startedAt !== "string"
    || value.startedAt.trim().length === 0) {
    throw new Error("git.delivery.inFlight is invalid");
  }
}

function sanitizeGitDeliveryState(state: GitDeliveryState): GitDeliveryState {
  assertValidGitDeliveryState(state, state.approval?.requirementRevision ?? 0);
  return {
    status: state.status,
    ...(state.commitSha === undefined ? {} : { commitSha: state.commitSha }),
    ...(state.commitMessage === undefined ? {} : { commitMessage: sanitizeText(state.commitMessage) }),
    ...(state.changedFiles === undefined ? {} : { changedFiles: state.changedFiles.map(sanitizeText) }),
    ...(state.committedAt === undefined ? {} : { committedAt: sanitizeText(state.committedAt) }),
    ...(state.pushedAt === undefined ? {} : { pushedAt: sanitizeText(state.pushedAt) }),
    ...(state.pullRequest === undefined ? {} : { pullRequest: sanitizeGitPullRequestState(state.pullRequest) }),
    ...(state.mergedAt === undefined ? {} : { mergedAt: sanitizeText(state.mergedAt) }),
    ...(state.rollbackTargetCommitSha === undefined ? {} : { rollbackTargetCommitSha: state.rollbackTargetCommitSha }),
    ...(state.rollbackCommitSha === undefined ? {} : { rollbackCommitSha: state.rollbackCommitSha }),
    ...(state.rollbackBranch === undefined ? {} : { rollbackBranch: sanitizeText(state.rollbackBranch) }),
    ...(state.blockedReason === undefined ? {} : { blockedReason: sanitizeText(state.blockedReason) }),
    ...(state.approval === undefined ? {} : { approval: { ...state.approval, approvedAt: sanitizeText(state.approval.approvedAt) } }),
    ...(state.inFlight === undefined ? {} : { inFlight: { ...state.inFlight, startedAt: sanitizeText(state.inFlight.startedAt) } }),
  };
}

function sanitizeGitPullRequestState(state: GitPullRequestState): GitPullRequestState {
  return {
    number: state.number,
    url: sanitizeText(state.url),
    title: sanitizeText(state.title),
    baseBranch: sanitizeText(state.baseBranch),
    headBranch: sanitizeText(state.headBranch),
    status: state.status,
    createdAt: sanitizeText(state.createdAt),
    ...(state.mergedAt === undefined ? {} : { mergedAt: sanitizeText(state.mergedAt) }),
  };
}

function isGitApprovalOperation(value: unknown): value is GitApprovalOperation {
  return value === "commit" || value === "push" || value === "create_pr" || value === "merge" || value === "rollback";
}

function isCommitSha(value: string): boolean {
  return /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(value);
}

function isGitPreparationState(value: unknown, requirementRevision: number): value is GitPreparationState {
  try {
    assertValidGitPreparationState(value, requirementRevision);
    return true;
  } catch {
    return false;
  }
}

function isReviewReport(value: unknown, requirementRevision: number): value is ReviewReport {
  if (!isRecord(value)
    || !hasOnlyKeys(value, ["version", "requirementRevision", "status", "summary", "changedFiles", "findings", "evidence", "diffFingerprint", "coverage", "uncoveredRequirementIds", "updatedAt"])
    || value.version !== 1
    || value.requirementRevision !== requirementRevision
    || (value.status !== "not_run" && value.status !== "clean" && value.status !== "findings" && value.status !== "incomplete")
    || !isStringArray(value.changedFiles)
    || !Array.isArray(value.findings)
    || !value.findings.every(isReviewFinding)
    || (value.evidence !== undefined && !isReviewEvidence(value.evidence))
    || (value.diffFingerprint !== undefined && !isReviewFingerprint(value.diffFingerprint))
    || (value.coverage !== undefined && !isReviewCoverageArray(value.coverage))
    || (value.uncoveredRequirementIds !== undefined && !isRequirementIdArray(value.uncoveredRequirementIds))
    || typeof value.summary !== "string"
    || typeof value.updatedAt !== "string") {
    return false;
  }
  if (value.changedFiles.some((file) => !isSafeRelativePath(file))) return false;
  if (value.status === "not_run" && value.findings.length > 0) return false;
  if (value.status === "clean" && value.findings.length > 0) return false;
  if (value.status === "findings" && value.findings.length === 0) return false;
  return value.summary === sanitizeText(value.summary) && value.updatedAt === sanitizeText(value.updatedAt);
}

function isReviewFinding(value: unknown): value is ReviewFinding {
  return isRecord(value)
    && hasOnlyKeys(value, ["id", "category", "severity", "file", "line", "title", "reason", "impact", "suggestion", "requirementIds", "confidence", "evidence"])
    && typeof value.id === "string" && /^REV-[1-9][0-9]*$/u.test(value.id)
    && (value.category === "issue" || value.category === "style" || value.category === "uncertain")
    && (value.severity === "critical" || value.severity === "high" || value.severity === "medium" || value.severity === "low" || value.severity === "info")
    && typeof value.file === "string" && isSafeRelativePath(value.file)
    && (value.line === undefined || (typeof value.line === "number" && Number.isSafeInteger(value.line) && value.line > 0))
    && typeof value.title === "string" && value.title === sanitizeText(value.title)
    && typeof value.reason === "string" && value.reason === sanitizeText(value.reason)
    && typeof value.impact === "string" && value.impact === sanitizeText(value.impact)
    && typeof value.suggestion === "string" && value.suggestion === sanitizeText(value.suggestion)
    && (value.requirementIds === undefined || isRequirementIdArray(value.requirementIds))
    && (value.confidence === undefined || value.confidence === "high" || value.confidence === "medium" || value.confidence === "low")
    && (value.evidence === undefined || (typeof value.evidence === "string" && value.evidence === sanitizeText(value.evidence)));
}

function isReviewEvidence(value: unknown): value is ReviewEvidence {
  return isRecord(value)
    && hasOnlyKeys(value, ["requirementIds", "affectedFiles", "affectedTests", "selectedChecks", "checkStatus"])
    && isStringArray(value.requirementIds)
    && value.requirementIds.every((id) => id.length > 0 && id === sanitizeText(id))
    && isStringArray(value.affectedFiles)
    && value.affectedFiles.every(isSafeRelativePath)
    && isStringArray(value.affectedTests)
    && value.affectedTests.every(isSafeRelativePath)
    && isStringArray(value.selectedChecks)
    && value.selectedChecks.every((check) => check.length > 0 && check === sanitizeText(check))
    && (value.checkStatus === "not_run" || value.checkStatus === "passed" || value.checkStatus === "failed" || value.checkStatus === "not_configured" || value.checkStatus === "incomplete");
}

function isReviewFingerprint(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function isReviewCoverageArray(value: unknown): value is ReviewRequirementCoverage[] {
  return Array.isArray(value) && value.every(isReviewRequirementCoverage)
    && new Set(value.map((entry) => entry.requirementId)).size === value.length;
}

function isReviewRequirementCoverage(value: unknown): value is ReviewRequirementCoverage {
  return isRecord(value)
    && hasOnlyKeys(value, ["requirementId", "status", "evidence"])
    && isRequirementId(value.requirementId)
    && (value.status === "verified" || value.status === "not_verified" || value.status === "not_applicable")
    && typeof value.evidence === "string"
    && value.evidence.trim().length > 0
    && value.evidence === sanitizeText(value.evidence);
}

function isRequirementIdArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isRequirementId) && new Set(value).size === value.length;
}

function isRequirementId(value: unknown): value is string {
  return typeof value === "string" && /^(?:BUG|FEATURE|NFR)-[1-9][0-9]*$/u.test(value);
}

function sanitizeReviewEvidence(evidence: ReviewEvidence): ReviewEvidence {
  return {
    requirementIds: evidence.requirementIds.map(sanitizeText),
    affectedFiles: evidence.affectedFiles.map(sanitizeText),
    affectedTests: evidence.affectedTests.map(sanitizeText),
    selectedChecks: evidence.selectedChecks.map(sanitizeText),
    checkStatus: evidence.checkStatus,
  };
}

function sanitizeReviewReport(report: ReviewReport): ReviewReport {
  return {
    version: 1,
    requirementRevision: report.requirementRevision,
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
      ...(finding.requirementIds === undefined ? {} : { requirementIds: [...finding.requirementIds] }),
      ...(finding.confidence === undefined ? {} : { confidence: finding.confidence }),
      ...(finding.evidence === undefined ? {} : { evidence: sanitizeText(finding.evidence) }),
    })),
    ...(report.evidence === undefined ? {} : { evidence: sanitizeReviewEvidence(report.evidence) }),
    ...(report.diffFingerprint === undefined ? {} : { diffFingerprint: report.diffFingerprint }),
    ...(report.coverage === undefined ? {} : { coverage: report.coverage.map(sanitizeReviewRequirementCoverage) }),
    ...(report.uncoveredRequirementIds === undefined ? {} : { uncoveredRequirementIds: [...report.uncoveredRequirementIds] }),
    updatedAt: sanitizeText(report.updatedAt),
  };
}

function sanitizeReviewRequirementCoverage(entry: ReviewRequirementCoverage): ReviewRequirementCoverage {
  return {
    requirementId: entry.requirementId,
    status: entry.status,
    evidence: sanitizeText(entry.evidence),
  };
}

function isQualityCheckReport(value: unknown): value is QualityCheckReport {
  return isRecord(value)
    && hasOnlyKeys(value, ["status", "selectedChecks", "skippedChecks", "diagnostics", "testGaps", "semantic", "updatedAt"])
    && (value.status === "not_run" || value.status === "passed" || value.status === "failed" || value.status === "not_configured" || value.status === "incomplete")
    && isStringArray(value.selectedChecks)
    && isStringArray(value.skippedChecks)
    && Array.isArray(value.diagnostics)
    && value.diagnostics.every(isCheckDiagnostic)
    && (value.testGaps === undefined || (Array.isArray(value.testGaps) && value.testGaps.every(isReviewTestGap)))
    && (value.semantic === undefined || isSemanticReviewReport(value.semantic))
    && typeof value.updatedAt === "string"
    && value.updatedAt === sanitizeText(value.updatedAt);
}

function isReviewTestGap(value: unknown): value is ReviewTestGap {
  return isRecord(value)
    && hasOnlyKeys(value, ["file", "reason", "suggestedTests"])
    && typeof value.file === "string" && isSafeRelativePath(value.file)
    && typeof value.reason === "string" && value.reason === sanitizeText(value.reason)
    && isStringArray(value.suggestedTests)
    && value.suggestedTests.every(isSafeRelativePath);
}

function isCheckDiagnostic(value: unknown): value is CheckDiagnostic {
  return isRecord(value)
    && hasOnlyKeys(value, ["check", "category", "summary", "likelyCause", "nextStep", "file", "line", "column"])
    && typeof value.check === "string"
    && (value.category === "type_error" || value.category === "test_failure" || value.category === "lint" || value.category === "runtime" || value.category === "timeout" || value.category === "command" || value.category === "unknown")
    && typeof value.summary === "string" && value.summary === sanitizeText(value.summary)
    && typeof value.likelyCause === "string" && value.likelyCause === sanitizeText(value.likelyCause)
    && typeof value.nextStep === "string" && value.nextStep === sanitizeText(value.nextStep)
    && (value.file === undefined || (typeof value.file === "string" && isSafeRelativePath(value.file)))
    && (value.line === undefined || (typeof value.line === "number" && Number.isSafeInteger(value.line) && value.line > 0))
    && (value.column === undefined || (typeof value.column === "number" && Number.isSafeInteger(value.column) && value.column > 0));
}

function sanitizeQualityCheckReport(report: QualityCheckReport): QualityCheckReport {
  return {
    status: report.status,
    selectedChecks: report.selectedChecks.map(sanitizeText),
    skippedChecks: report.skippedChecks.map(sanitizeText),
    diagnostics: report.diagnostics.map((diagnostic) => ({
      check: sanitizeText(diagnostic.check),
      category: diagnostic.category,
      summary: sanitizeText(diagnostic.summary),
      likelyCause: sanitizeText(diagnostic.likelyCause),
      nextStep: sanitizeText(diagnostic.nextStep),
      ...(diagnostic.file === undefined ? {} : { file: sanitizeText(diagnostic.file) }),
      ...(diagnostic.line === undefined ? {} : { line: diagnostic.line }),
      ...(diagnostic.column === undefined ? {} : { column: diagnostic.column }),
    })),
    ...(report.testGaps === undefined ? {} : {
      testGaps: report.testGaps.map((gap) => ({
        file: sanitizeText(gap.file),
        reason: sanitizeText(gap.reason),
        suggestedTests: gap.suggestedTests.map(sanitizeText),
      })),
    }),
    ...(report.semantic === undefined ? {} : { semantic: sanitizeSemanticReviewReport(report.semantic) }),
    updatedAt: sanitizeText(report.updatedAt),
  };
}

function isSemanticReviewReport(value: unknown): value is SemanticReviewReport {
  return isRecord(value)
    && hasOnlyKeys(value, ["version", "status", "confidence", "changes", "warnings"])
    && value.version === 1
    && (value.status === "ready" || value.status === "not_available" || value.status === "incomplete")
    && (value.confidence === "high" || value.confidence === "medium" || value.confidence === "low")
    && Array.isArray(value.changes)
    && value.changes.every(isSemanticReviewChange)
    && isStringArray(value.warnings)
    && value.warnings.every((warning) => warning === sanitizeText(warning));
}

function isSemanticReviewChange(value: unknown): boolean {
  return isRecord(value)
    && hasOnlyKeys(value, ["kind", "file", "line", "name", "confidence", "summary", "evidence", "affectedFiles", "affectedTests"])
    && (value.kind === "signature_changed" || value.kind === "export_removed" || value.kind === "export_added")
    && typeof value.file === "string" && isSafeRelativePath(value.file)
    && typeof value.line === "number" && Number.isSafeInteger(value.line) && value.line > 0
    && typeof value.name === "string" && value.name === sanitizeText(value.name)
    && (value.confidence === "high" || value.confidence === "medium" || value.confidence === "low")
    && typeof value.summary === "string" && value.summary === sanitizeText(value.summary)
    && typeof value.evidence === "string" && value.evidence === sanitizeText(value.evidence)
    && isStringArray(value.affectedFiles) && value.affectedFiles.every(isSafeRelativePath)
    && isStringArray(value.affectedTests) && value.affectedTests.every(isSafeRelativePath);
}

function sanitizeSemanticReviewReport(report: SemanticReviewReport): SemanticReviewReport {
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

function isSafeRelativePath(value: string): boolean {
  return value.length > 0
    && !value.startsWith("/")
    && !value.startsWith("\\")
    && !/^[A-Za-z]:[\\/]/u.test(value)
    && !value.split(/[\\/]/u).includes("..");
}

function isSafeGitRef(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*[A-Za-z0-9]$/u.test(value)
    && !value.includes("..")
    && !value.includes("@{")
    && !value.split("/").some((part) => part === ".lock" || part.endsWith(".lock"));
}

function isRequirementDraft(value: unknown): value is RequirementDraft {
  try {
    assertValidRequirementDraft(value);
    return true;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isWorkflowStage(value: unknown): boolean {
  return value === "intake"
    || value === "awaiting_requirements_confirmation"
    || value === "implementing"
    || value === "blocked"
    || value === "completed";
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isInFlightMutation(value: unknown): value is InFlightMutation {
  return isRecord(value)
    && ((hasOnlyKeys(value, ["kind"]) && value.kind === "bash")
      || (hasOnlyKeys(value, ["kind", "path"]) && value.kind === "file" && typeof value.path === "string"));
}

function hasExactRequirementIds(items: RequirementItem[], confirmedIds: string[]): boolean {
  const itemIds = new Set(items.map((item) => item.id));
  const confirmed = new Set(confirmedIds);
  return confirmedIds.length === itemIds.size
    && confirmed.size === itemIds.size
    && [...confirmed].every((id) => itemIds.has(id));
}

function sanitizeRequirementItem(item: RequirementItem): RequirementItem {
  const sanitized: RequirementItem = {
    id: item.id,
    kind: item.kind,
    title: sanitizeText(item.title),
    scope: item.scope.map(sanitizeText),
    acceptanceCriteria: item.acceptanceCriteria.map(sanitizeText),
  };
  if (item.currentBehavior !== undefined) sanitized.currentBehavior = sanitizeText(item.currentBehavior);
  if (item.expectedBehavior !== undefined) sanitized.expectedBehavior = sanitizeText(item.expectedBehavior);
  if (item.evidence !== undefined) sanitized.evidence = sanitizeText(item.evidence);
  return sanitized;
}

function sanitizeRequirementQuestion(question: RequirementQuestion): RequirementQuestion {
  return {
    id: question.id,
    question: sanitizeText(question.question),
    hypotheses: question.hypotheses.map(sanitizeText),
  };
}

function assertOnlyKeys(value: Record<string, unknown>, allowed: readonly string[], path: string, issues: string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) issues.push(`${path} contains undeclared field ${key}`);
  }
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function assertNonEmptyString(value: unknown, path: string, issues: string[]): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    issues.push(`${path} must be a non-empty string`);
  }
}

function assertStringArray(value: unknown, path: string, issues: string[], minItems = 0, maxItems?: number): void {
  if (!Array.isArray(value)) {
    issues.push(`${path} must be an array`);
    return;
  }
  if (value.length < minItems || (maxItems !== undefined && value.length > maxItems)) {
    issues.push(`${path} must contain ${maxItems === undefined ? `at least ${minItems}` : `${minItems} to ${maxItems}`} values`);
  }
  value.forEach((entry, index) => assertNonEmptyString(entry, `${path}[${index}]`, issues));
}

export function sanitizeText(value: string): string {
  const sanitized = value
    .replace(/(?:sk-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,})/g, "[REDACTED]")
    .replace(/-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g, "[REDACTED PRIVATE KEY]");

  return sanitizeAbsolutePaths(sanitizeUrlsAndExplicitFields(sanitized)
    .replace(/\bbearer\s+([^\s,;'"{}]+)/gi,
      (match, candidate: string) => isCredentialPlaceholder(candidate) ? match : "Bearer [REDACTED]"));
}

// Keep real paths in internal state, but never expose local filesystem paths
// through model-visible text, tool output, or CLI diagnostics. The boundary
// checks avoid URL paths and shell-style KEY=value fields.
const UNIX_ABSOLUTE_PATH_PATTERN = /(?<![\w./:-])\/(?:[\p{L}\p{N}._~+@%\-]+\/){1,}[\p{L}\p{N}._~+@%\-]+(?![\p{L}\p{N}._~+@%\-=])/gu;
const WINDOWS_ABSOLUTE_PATH_PATTERN = /(?<![\w./:-])(?:[A-Za-z]:[\\/])(?:[\p{L}\p{N}._~+@%\-]+[\\/]){1,}[\p{L}\p{N}._~+@%\-]+(?![\p{L}\p{N}._~+@%\-=])/gu;

function sanitizeAbsolutePaths(value: string): string {
  return value
    .replace(UNIX_ABSOLUTE_PATH_PATTERN, "[PATH REDACTED]")
    .replace(WINDOWS_ABSOLUTE_PATH_PATTERN, "[PATH REDACTED]");
}

function sanitizeUrlsAndExplicitFields(value: string): string {
  const schemePattern = /\b[a-z][a-z0-9+.-]*:\/\//gi;
  const schemes = [...value.matchAll(schemePattern)];
  let result = "";
  let cursor = 0;

  for (let matchIndex = 0; matchIndex < schemes.length; matchIndex += 1) {
    const match = schemes[matchIndex]!;
    const index = match.index;
    if (index < cursor) continue;
    const nextSchemeIndex = schemes[matchIndex + 1]?.index ?? value.length;
    const candidateEnd = Math.min(findUrlCandidateEnd(value, index, match[0].length), nextSchemeIndex);
    result += sanitizeExplicitFields(value.slice(cursor, index));
    result += sanitizeUrl(value.slice(index, candidateEnd));
    cursor = candidateEnd;
  }

  return result + sanitizeExplicitFields(value.slice(cursor));
}

function findUrlCandidateEnd(value: string, start: number, schemeLength: number): number {
  const bodyStart = start + schemeLength;
  if (value[bodyStart] === "<") {
    const closingBracket = value.indexOf(">", bodyStart + 1);
    return closingBracket < 0 ? value.length : closingBracket + 1;
  }
  for (let index = bodyStart; index < value.length; index += 1) {
    if (/\s|["<>`]/u.test(value[index]!)) return index;
  }
  return value.length;
}

function sanitizeUrl(value: string): string {
  if (/^file:\/\//u.test(value)) return "file://[PATH REDACTED]";
  const schemeEnd = value.indexOf("://") + 3;
  const authorityEnd = findUrlAuthorityEnd(value, schemeEnd);
  let authority = value.slice(schemeEnd, authorityEnd);
  const userinfoEnd = authority.lastIndexOf("@");

  if (userinfoEnd >= 0) {
    const userinfo = authority.slice(0, userinfoEnd);
    authority = `${sanitizeUrlUserinfo(userinfo)}@${authority.slice(userinfoEnd + 1)}`;
  } else {
    authority = sanitizeExplicitFields(authority).replaceAll("[REDACTED]", "REDACTED");
  }

  const suffix = value.slice(authorityEnd)
    .split(/([/?#&])/u)
    .map((part) => /^[/?#&]$/u.test(part) ? part : sanitizeExplicitFields(part))
    .join("");
  return `${value.slice(0, schemeEnd)}${authority}${suffix}`;
}

function findUrlAuthorityEnd(value: string, schemeEnd: number): number {
  let componentEnd = value.length;
  for (let index = schemeEnd; index < value.length; index += 1) {
    if (value[index] === "/" || value[index] === "?" || value[index] === "#") {
      componentEnd = index;
      break;
    }
  }

  const userinfoEnd = value.lastIndexOf("@", componentEnd - 1);
  const hostStart = userinfoEnd >= schemeEnd ? userinfoEnd + 1 : schemeEnd;
  for (let index = hostStart; index < componentEnd; index += 1) {
    if (value[index] === "," || value[index] === ";" || value[index] === "'") {
      return index;
    }
  }
  return componentEnd;
}

function sanitizeUrlUserinfo(userinfo: string): string {
  const separator = userinfo.indexOf(":");
  const candidate = separator >= 0 ? userinfo.slice(separator + 1) : userinfo;
  if (isCredentialPlaceholder(candidate)) return userinfo;
  const username = separator >= 0 ? userinfo.slice(0, separator) : undefined;
  return `${username === undefined ? "" : `${username}:`}[REDACTED]`;
}

function sanitizeExplicitFields(value: string): string {
  return value.replace(
    /(?<![a-z0-9_-])(-{0,2})(["']?)((?:[a-z0-9]+[_-])*(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret(?:[_-]?access[_-]?key)?|password|token)(?:[_-][a-z0-9]+)*)\2(\s*[:=]\s*)(?:(["'])([^\r\n]*?)\5|(\$\{[^}\r\n]+\}|[^\r\n,;'"{}]+))/gi,
    (
      match,
      leadingDashes: string,
      nameQuote: string,
      name: string,
      separator: string,
      valueQuote: string | undefined,
      quotedCandidate: string | undefined,
      unquotedCandidate: string | undefined,
    ) => {
      const candidate = quotedCandidate ?? unquotedCandidate ?? "";
      return isCredentialPlaceholder(candidate)
        ? match
        : `${leadingDashes}${nameQuote}${name}${nameQuote}${separator}${valueQuote ?? ""}[REDACTED]${valueQuote ?? ""}`;
    },
  );
}

function isCredentialPlaceholder(value: string): boolean {
  return /^(?:<[^>]+>|\$\{[^}]+\}|your[-_](?:[a-z0-9]+[-_])*(?:key|password|secret|token)|demo|example|sample|changeme|string|number|boolean|integer|object|array|null|undefined|true|false|optional|required|token|authentication|credential|authenticationtoken|environmentvariable|optionalcredential)$/iu
    .test(value.trim());
}
