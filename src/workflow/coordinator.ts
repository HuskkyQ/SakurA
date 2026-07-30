import { createHash } from "node:crypto";
import { resolve } from "node:path";

import { TaskStore } from "./task-store.js";
import type { RequirementDraft, TaskState } from "./types.js";

export class TaskCoordinator {
  private constructor(
    private state: TaskState,
    private readonly store: TaskStore,
  ) {}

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

  snapshot(): TaskState {
    return structuredClone(this.state);
  }

  canMutate(): boolean {
    return this.state.stage === "implementing";
  }

  async submitRequirements(draft: RequirementDraft): Promise<void> {
    const requirements = structuredClone(draft);
    this.state = {
      ...this.state,
      stage: "awaiting_requirements_confirmation",
      requirementRevision: this.state.requirementRevision + 1,
      requirements,
      requirementsHash: hashRequirements(requirements),
      confirmedRequirementIds: [],
      updatedAt: new Date().toISOString(),
    };
    delete this.state.blockedReason;
    await this.store.save(this.state);
  }

  async confirm(input: string): Promise<{ confirmedIds: string[]; completed: boolean }> {
    const requirements = this.state.requirements;
    if (this.state.stage !== "awaiting_requirements_confirmation" || !requirements) {
      throw new Error("No requirements await confirmation");
    }
    if (requirements.questions.length > 0) {
      throw new Error("Cannot confirm with unresolved questions");
    }

    const itemIds = new Set(requirements.items.map((item) => item.id));
    const selectedIds = input === "全部确认" || input === "确认全部"
      ? requirements.items.map((item) => item.id)
      : [...new Set(input.match(/(?:BUG|FEATURE|NFR)-\d+/g) ?? [])].filter((id) => itemIds.has(id));
    if (selectedIds.length === 0) {
      throw new Error("No valid requirement IDs were confirmed");
    }

    const confirmed = new Set([...this.state.confirmedRequirementIds, ...selectedIds]);
    const confirmedIds = requirements.items.map((item) => item.id).filter((id) => confirmed.has(id));
    const completed = confirmedIds.length === requirements.items.length;
    this.state = {
      ...this.state,
      stage: completed ? "implementing" : "awaiting_requirements_confirmation",
      confirmedRequirementIds: confirmedIds,
      updatedAt: new Date().toISOString(),
    };
    await this.store.save(this.state);

    return { confirmedIds, completed };
  }

  async recordChangedFile(path: string): Promise<void> {
    this.state = {
      ...this.state,
      changedFiles: [...new Set([...this.state.changedFiles, path])].sort(),
      updatedAt: new Date().toISOString(),
    };
    await this.store.save(this.state);
  }
}

function hashRequirements(draft: RequirementDraft): string {
  return createHash("sha256").update(JSON.stringify(draft)).digest("hex");
}
