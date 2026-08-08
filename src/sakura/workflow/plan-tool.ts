import { Type, type Static } from "typebox";

import type { SakuraToolRegistry } from "../core/ports/index.js";
import { createTaskPlanFromRequirements, renderTaskPlan } from "./plan/index.js";
import { TaskCoordinator } from "./coordinator.js";

const planItemParameters = Type.Object({
  id: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" }),
  title: Type.String({ minLength: 1 }),
  requirementIds: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
  dependsOn: Type.Array(Type.String({ minLength: 1 })),
  status: Type.Literal("pending"),
  milestoneId: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" })),
  kind: Type.Optional(Type.Union([
    Type.Literal("inspect"),
    Type.Literal("implement"),
    Type.Literal("test"),
    Type.Literal("review"),
  ])),
  scope: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  acceptanceCriteria: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
}, { additionalProperties: false });

const milestoneParameters = Type.Object({
  id: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" }),
  title: Type.String({ minLength: 1 }),
  requirementIds: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
  taskIds: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
  status: Type.Literal("pending"),
}, { additionalProperties: false });

const submitPlanParameters = Type.Object({
  items: Type.Array(planItemParameters, { minItems: 1 }),
  milestones: Type.Optional(Type.Array(milestoneParameters, { minItems: 1 })),
}, { additionalProperties: false });

const updatePlanParameters = Type.Object({
  id: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" }),
  status: Type.Union([Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed"), Type.Literal("blocked")]),
  note: Type.Optional(Type.String({ minLength: 1 })),
}, { additionalProperties: false });

const suggestPlanParameters = Type.Object({}, { additionalProperties: false });

export function registerPlanTools(registry: SakuraToolRegistry, coordinator: TaskCoordinator): void {
  registry.registerTool<Static<typeof suggestPlanParameters>>({
    name: "suggest_plan",
    label: "Suggest Task Plan",
    description: "Generate a deterministic milestone and subtask graph from confirmed Sakura requirements without persisting it.",
    parameters: suggestPlanParameters,
    executionMode: "sequential",
    async execute() {
      const snapshot = coordinator.snapshot;
      if (snapshot.stage !== "implementing" || !snapshot.requirements) {
        throw new Error("Task plan suggestions require confirmed requirements");
      }
      const plan = createTaskPlanFromRequirements(snapshot.requirements, snapshot.requirementRevision);
      return {
        content: [{ type: "text" as const, text: renderTaskPlan(plan) }],
        details: plan,
      };
    },
  });

  registry.registerTool<Static<typeof submitPlanParameters>>({
    name: "submit_plan",
    label: "Submit Task Plan",
    description: "Submit a dependency-ordered task plan after all requirements are confirmed.",
    parameters: submitPlanParameters,
    executionMode: "sequential",
    async execute({ params }) {
      const snapshot = coordinator.snapshot;
      await coordinator.submitPlan({
        version: 1,
        requirementRevision: snapshot.requirementRevision,
        items: params.items,
        ...(params.milestones === undefined ? {} : { milestones: params.milestones }),
        updatedAt: new Date().toISOString(),
      });
      const next = coordinator.snapshot;
      return {
        content: [{ type: "text" as const, text: renderTaskPlan(next.plan!) }],
        details: next.plan,
      };
    },
  });

  registry.registerTool<Static<typeof updatePlanParameters>>({
    name: "update_plan",
    label: "Update Task Plan",
    description: "Update one task plan item's status while enforcing dependency order.",
    parameters: updatePlanParameters,
    executionMode: "sequential",
    async execute({ params }) {
      await coordinator.updatePlan(params);
      const next = coordinator.snapshot;
      return {
        content: [{ type: "text" as const, text: renderTaskPlan(next.plan!) }],
        details: next.plan,
      };
    },
  });
}
