import { Type, type Static } from "typebox";

import type { SakuraToolRegistry } from "../../core/ports/index.js";
import { collectReviewSnapshot } from "../review/service.js";
import type { MultiAgentCoordinator } from "./coordinator.js";
import type { SubagentEvent, SubagentStatus, SubagentThinkingLevel } from "./types.js";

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

export function registerMultiAgentTool(
  registry: SakuraToolRegistry,
  workspace: string,
  workflow: { snapshot: { stage: "intake" | "awaiting_requirements_confirmation" | "implementing" | "blocked" | "completed"; changedFiles: string[] } },
  coordinator: MultiAgentCoordinator,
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
      const views = params.tasks.map((task) => ({ taskId: task.id, role: task.role, task: boundedText(task.task, 256), status: "queued" as SubagentStatus }));
      const publish = (event: SubagentEvent) => {
        const view = views.find((candidate) => candidate.taskId === event.taskId);
        if (view) {
          if (event.type === "started") Object.assign(view, { status: "running", selection: event.selection });
          else if (event.type === "progress") Object.assign(view, { status: "running", usage: event.usage, summary: boundedText(event.summary, 512) });
          else if (event.type === "completed") Object.assign(view, { status: event.result.status, usage: event.result.usage, selection: event.result.selection, summary: boundedText(event.result.summary, 512) });
          else if (event.type === "failed") Object.assign(view, { status: "failed", summary: boundedText(event.reason, 512) });
          else if (event.type === "blocked") Object.assign(view, { status: "blocked", summary: `Blocked by ${event.dependencyIds.join(", ")}` });
        }
        context.update({ content: [{ type: "text", text: `Subagents: ${views.filter((entry) => !["queued", "running"].includes(entry.status)).length}/${views.length} finished` }], details: { status: "running", tasks: structuredClone(views) } });
      };
      const parentModel = context.model.current;
      const parentThinking = asThinking(context.model.thinking);
      if (!parentModel || !parentThinking) return { content: [{ type: "text", text: "Sakura cannot run subagents before a parent model and thinking level are selected." }], isError: true };
      const result = await coordinator.run({
        source: "automatic",
        request: { tasks: params.tasks.map((task) => ({ ...task, dependsOn: task.dependsOn ?? [] })) },
        gate: { stage: workflow.snapshot.stage, hasDiff: snapshot?.status === "ready" && snapshot.changedFiles.length > 0, cancelled: false },
        ...(snapshot === undefined ? {} : { diffSnapshot: snapshot.diff }),
        modelContext: { parentModel, parentThinking, availableModels: context.model.available.map((reference) => ({ reference })) },
        ...(context.signal === undefined ? {} : { signal: context.signal }),
        onEvent: publish,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: {
          batchId: result.batchId,
          status: result.status,
          tasks: views,
          truncated: result.results.some((entry) => entry.truncated === true),
        },
      };
    },
  });
}

function boundedText(value: string, maximum: number): string {
  return value.length <= maximum ? value : `${value.slice(0, maximum - 1)}…`;
}

function asThinking(value: string | undefined): SubagentThinkingLevel | undefined {
  return value === "off" || value === "minimal" || value === "low" || value === "medium" || value === "high" || value === "xhigh" || value === "max" ? value : undefined;
}
