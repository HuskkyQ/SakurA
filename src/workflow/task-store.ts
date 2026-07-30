import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import type { RequirementDraft, RequirementItem, RequirementQuestion, TaskState } from "./types.js";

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

  async save(state: TaskState): Promise<void> {
    const filePath = this.pathFor(state.workspace);
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    await chmod(this.root, 0o700).catch(() => undefined);

    const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    const sanitizedState = sanitizeTaskState(state);
    if (!isTaskState(sanitizedState)) {
      throw new Error("Invalid task state");
    }
    try {
      await writeFile(temporaryPath, `${JSON.stringify(sanitizedState, null, 2)}\n`, { mode: 0o600 });
      await rename(temporaryPath, filePath);
      await chmod(filePath, 0o600).catch(() => undefined);
    } finally {
      await unlink(temporaryPath).catch(() => undefined);
    }
  }
}

export function sanitizeRequirementDraft(draft: RequirementDraft): RequirementDraft {
  return {
    ...draft,
    summary: sanitizeText(draft.summary),
    items: draft.items.map(sanitizeRequirementItem),
    questions: draft.questions.map(sanitizeRequirementQuestion),
  };
}

export function sanitizeTaskState(state: TaskState): TaskState {
  const sanitized = structuredClone(state);
  if (sanitized.requirements) {
    sanitized.requirements = sanitizeRequirementDraft(sanitized.requirements);
    sanitized.requirementsHash = hashRequirements(sanitized.requirements);
  } else {
    delete sanitized.requirementsHash;
  }
  if (sanitized.blockedReason !== undefined) {
    sanitized.blockedReason = sanitizeText(sanitized.blockedReason);
  }
  return sanitized;
}

export function hashRequirements(draft: RequirementDraft): string {
  return createHash("sha256").update(JSON.stringify(draft)).digest("hex");
}

function isErrnoException(error: unknown, code: string): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function isTaskState(value: unknown): value is TaskState {
  if (!isRecord(value)
    || value.version !== 1
    || typeof value.workspace !== "string"
    || !isWorkflowStage(value.stage)
    || !isNonNegativeInteger(value.requirementRevision)
    || !isStringArray(value.confirmedRequirementIds)
    || !isStringArray(value.changedFiles)
    || typeof value.updatedAt !== "string"
    || (hasOwn(value, "requirements") && !isRequirementDraft(value.requirements))
    || (hasOwn(value, "requirementsHash") && typeof value.requirementsHash !== "string")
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

function isRequirementDraft(value: unknown): value is RequirementDraft {
  return isRecord(value)
    && typeof value.summary === "string"
    && (value.source === "text" || value.source === "image" || value.source === "mixed")
    && Array.isArray(value.items)
    && value.items.length > 0
    && value.items.every(isRequirementItem)
    && hasUniqueRequirementIds(value.items)
    && Array.isArray(value.questions)
    && value.questions.every(isRequirementQuestion);
}

function isRequirementItem(value: unknown): value is RequirementItem {
  return isRecord(value)
    && typeof value.id === "string"
    && hasValidRequirementId(value.id, value.kind)
    && typeof value.title === "string"
    && optionalString(value, "currentBehavior")
    && optionalString(value, "expectedBehavior")
    && optionalString(value, "evidence")
    && isStringArray(value.scope)
    && isStringArray(value.acceptanceCriteria)
    && value.acceptanceCriteria.length > 0;
}

function isRequirementQuestion(value: unknown): value is RequirementQuestion {
  return isRecord(value)
    && typeof value.id === "string"
    && /^Q-[1-9][0-9]*$/.test(value.id)
    && typeof value.question === "string"
    && isStringArray(value.hypotheses)
    && value.hypotheses.length >= 2
    && value.hypotheses.length <= 3;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function optionalString(value: Record<string, unknown>, key: string): boolean {
  return !hasOwn(value, key) || typeof value[key] === "string";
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

function hasUniqueRequirementIds(items: RequirementItem[]): boolean {
  return new Set(items.map((item) => item.id)).size === items.length;
}

function hasExactRequirementIds(items: RequirementItem[], confirmedIds: string[]): boolean {
  const itemIds = new Set(items.map((item) => item.id));
  const confirmed = new Set(confirmedIds);
  return confirmedIds.length === itemIds.size
    && confirmed.size === itemIds.size
    && [...confirmed].every((id) => itemIds.has(id));
}

function hasValidRequirementId(id: string, kind: unknown): boolean {
  const match = /^(BUG|FEATURE|NFR)-[1-9][0-9]*$/.exec(id);
  return (match?.[1] === "BUG" && kind === "bug")
    || (match?.[1] === "FEATURE" && kind === "feature")
    || (match?.[1] === "NFR" && kind === "nfr");
}

function sanitizeRequirementItem(item: RequirementItem): RequirementItem {
  const sanitized: RequirementItem = {
    ...item,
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
    ...question,
    question: sanitizeText(question.question),
    hypotheses: question.hypotheses.map(sanitizeText),
  };
}

function sanitizeText(value: string): string {
  return value
    .replace(/(?:sk-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,})/g, "[REDACTED]")
    .replace(/\b(api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password)\s*([:=])\s*([^\s,;]+)/gi,
      (match, name: string, separator: string, candidate: string) => isCredentialValue(candidate) ? `${name}${separator}[REDACTED]` : match)
    .replace(/\bbearer\s+([^\s,;]+)/gi,
      (match, candidate: string) => isCredentialValue(candidate) ? "Bearer [REDACTED]" : match);
}

function isCredentialValue(value: string): boolean {
  if (/^(?:<[^>]+>|\$\{[^}]+\}|your[-_a-z]*key)$/i.test(value)) {
    return false;
  }
  if (/^(?:sk-|gh[pousr]_|github_pat_|glpat-)/.test(value)) {
    return true;
  }
  return value.length >= 12 && (
    (/[0-9]/.test(value) && /[-._~+/=]/.test(value))
    || (value.length >= 32 && /[A-Za-z]/.test(value) && /[0-9]/.test(value))
  );
}
