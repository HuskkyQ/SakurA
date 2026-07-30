import { createHash } from "node:crypto";
import { resolve } from "node:path";

import { sanitizeRequirementDraft, TaskStore } from "./task-store.js";
import type { RequirementDraft, TaskState } from "./types.js";

export class TaskCoordinator {
  private constructor(
    private state: TaskState,
    private readonly store: TaskStore,
  ) {}

  private mutationQueue: Promise<void> = Promise.resolve();

  static async load(workspace: string, store = new TaskStore()): Promise<TaskCoordinator> {
    const resolvedWorkspace = resolve(workspace);
    const state = await store.load(resolvedWorkspace) ?? {
      version: 1,
      workspace: resolvedWorkspace,
      stage: "intake",
      requirementRevision: 0,
      confirmedRequirementIds: [],
      changedFiles: [],
      updatedAt: new Date().toISOString(),
    };

    return new TaskCoordinator(state, store);
  }

  get snapshot(): TaskState {
    return structuredClone(this.state);
  }

  canMutate(): boolean {
    return this.state.stage === "implementing";
  }

  async submitRequirements(draft: RequirementDraft): Promise<void> {
    await this.enqueue(async () => {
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
      await this.store.save(nextState);
      this.state = nextState;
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
        : [...new Set(normalizedInput.match(/(?<![A-Z0-9_])(?:BUG|FEATURE|NFR)-\d+(?![A-Z0-9_])/g) ?? [])]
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
      await this.store.save(nextState);
      this.state = nextState;

      return { confirmedIds, completed };
    });
  }

  async recordChangedFile(path: string): Promise<void> {
    await this.enqueue(async () => {
      const nextState: TaskState = {
        ...this.state,
        changedFiles: [...new Set([...this.state.changedFiles, path])].sort(),
        updatedAt: new Date().toISOString(),
      };
      await this.store.save(nextState);
      this.state = nextState;
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationQueue.then(operation, operation);
    this.mutationQueue = result.then(() => undefined, () => undefined);
    return result;
  }
}

function hashRequirements(draft: RequirementDraft): string {
  return createHash("sha256").update(JSON.stringify(draft)).digest("hex");
}
