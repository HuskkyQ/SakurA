import { Type, type Static } from "typebox";

import type { SakuraToolRegistry } from "../../core/ports/index.js";
import { collectReviewSnapshot } from "../review/service.js";
import type { MultiAgentCoordinator } from "./coordinator.js";
import type { SubagentBatchResult, SubagentEvent, SubagentTask, SubagentThinkingLevel } from "./types.js";

const role = Type.Union([Type.Literal("scout"), Type.Literal("planner"), Type.Literal("reviewer")]);
const tier = Type.Union([Type.Literal("light"), Type.Literal("standard"), Type.Literal("deep")]);
const taskSchema = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 100 }),
  role,
  task: Type.String({ minLength: 1, maxLength: 8_000 }),
  dependsOn: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 100 }), { maxItems: 6 })),
  scope: Type.Optional(Type.Object({
    paths: Type.Optional(Type.Array(Type.String(), { maxItems: 50 })),
    requirementIds: Type.Optional(Type.Array(Type.String(), { maxItems: 50 })),
    planStepId: Type.Optional(Type.String()),
  }, { additionalProperties: false })),
  suggestedTier: Type.Optional(tier),
}, { additionalProperties: false });
export const subagentsParameters = Type.Object({ tasks: Type.Array(taskSchema, { minItems: 1, maxItems: 6 }) }, { additionalProperties: false });

export interface MultiAgentProgressSession<TDetails> {
  onEvent(event: SubagentEvent): void;
  finish(result: SubagentBatchResult): TDetails;
  fail(reason: string): TDetails;
  dispose(): void;
}

export type MultiAgentProgressFactory<TDetails> = (
  tasks: readonly SubagentTask[],
  publish: (details: TDetails) => void,
) => MultiAgentProgressSession<TDetails>;

export function registerMultiAgentTool<TDetails>(
  registry: SakuraToolRegistry,
  workspace: string,
  workflow: { snapshot: { stage: "intake" | "awaiting_requirements_confirmation" | "implementing" | "blocked" | "completed"; changedFiles: string[] } },
  coordinator: MultiAgentCoordinator,
  createProgress: MultiAgentProgressFactory<TDetails>,
): void {
  registry.registerTool<Static<typeof subagentsParameters>>({
    name: "subagents",
    label: "Subagents",
    description: "Run a bounded read-only Scout, Planner, or Reviewer task graph with isolated contexts. Children cannot write or approve workflow state.",
    parameters: subagentsParameters,
    executionMode: "sequential",
    async execute({ params, context }) {
      const needsDiff = params.tasks.some((task) => task.role === "reviewer");
      const snapshot = needsDiff ? await collectReviewSnapshot(workspace, context.signal ? { signal: context.signal } : {}) : undefined;
      const parentModel = context.model.current;
      const parentThinking = asThinking(context.model.thinking);
      if (!parentModel || !parentThinking) return { content: [{ type: "text", text: "Sakura cannot run subagents before a parent model and thinking level are selected." }], isError: true };
      const normalizedTasks = params.tasks.map((task) => ({ ...task, dependsOn: task.dependsOn ?? [] }));
      const progress = createProgress(normalizedTasks, (details) => context.update({
        content: [{ type: "text", text: "Subagents are running" }],
        details,
      }));
      try {
        const result = await coordinator.run({
          source: "automatic",
          request: { tasks: normalizedTasks },
          gate: { stage: workflow.snapshot.stage, hasDiff: snapshot?.status === "ready" && snapshot.changedFiles.length > 0, cancelled: false },
          ...(snapshot === undefined ? {} : { diffSnapshot: snapshot.diff }),
          modelContext: { parentModel, parentThinking, availableModels: context.model.available.map((reference) => ({ reference })) },
          ...(context.signal === undefined ? {} : { signal: context.signal }),
          onEvent: progress.onEvent,
        });
        return { content: [{ type: "text", text: JSON.stringify(result) }], details: progress.finish(result) };
      } catch (error) {
        progress.fail(error instanceof Error ? error.message : String(error));
        throw error;
      } finally {
        progress.dispose();
      }
    },
  });
}

function asThinking(value: string | undefined): SubagentThinkingLevel | undefined {
  return value === "off" || value === "minimal" || value === "low" || value === "medium" || value === "high" || value === "xhigh" || value === "max" ? value : undefined;
}
