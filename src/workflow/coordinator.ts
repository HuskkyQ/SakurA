import { resolve } from "node:path";

import {
  assertValidRequirementDraft,
  hashRequirements,
  sanitizeRequirementDraft,
  TaskStateConflictError,
  TaskStore,
} from "./task-store.js";
import type { InFlightMutation, RequirementDraft, TaskState } from "./types.js";

const MUTATION_IN_FLIGHT_REASON = "Mutation completion is not durably confirmed; verify the change and resubmit requirements to recover before further mutations";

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
      delete nextState.inFlightMutation;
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
      if (this.state.stage !== "implementing") {
        throw new Error("Mutation requires confirmed requirements");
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
