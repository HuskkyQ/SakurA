import { resolve } from "node:path";

import {
  assertValidRequirementDraft,
  hashRequirements,
  sanitizeRequirementDraft,
  TaskStateConflictError,
  TaskStore,
} from "./task-store.js";
import type { RequirementDraft, TaskState } from "./types.js";

export class TaskCoordinator {
  private constructor(
    private state: TaskState,
    private readonly store: TaskStore,
    private persistedState: TaskState | undefined,
  ) {}

  private mutationQueue: Promise<void> = Promise.resolve();
  private localBlockReason: string | undefined;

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
    return this.state.stage === "implementing";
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
      await this.persist(nextState);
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

  async recordChangedFile(path: string): Promise<void> {
    await this.enqueue(async () => {
      const nextState: TaskState = {
        ...this.state,
        changedFiles: [...new Set([...this.state.changedFiles, path])].sort(),
        updatedAt: new Date().toISOString(),
      };
      try {
        await this.persist(nextState);
      } catch (error) {
        this.localBlockReason = "Changed-file tracking failed; further mutations are blocked";
        this.state = this.applyLocalBlock(this.state);
        throw error;
      }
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
    this.state = this.applyLocalBlock(nextState);
  }

  private async reload(): Promise<void> {
    const persistedState = await this.store.load(this.state.workspace);
    this.persistedState = persistedState;
    this.state = this.applyLocalBlock(persistedState ?? createInitialState(this.state.workspace));
  }

  private applyLocalBlock(state: TaskState): TaskState {
    if (!this.localBlockReason || state.stage !== "implementing") return state;
    return {
      ...state,
      stage: "blocked",
      blockedReason: this.localBlockReason,
      updatedAt: new Date().toISOString(),
    };
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationQueue.then(operation, operation);
    this.mutationQueue = result.then(() => undefined, () => undefined);
    return result;
  }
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
