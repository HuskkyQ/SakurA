import { Type, type Static } from "typebox";

import type { SakuraToolRegistry } from "../../core/ports/index.js";
import { renderRequirements } from "./render.js";
import { TaskCoordinator } from "../../workflow/coordinator.js";

const requirementParameters = Type.Object({
  summary: Type.String({ minLength: 1 }),
  source: Type.Union([Type.Literal("text"), Type.Literal("image"), Type.Literal("mixed")]),
  items: Type.Array(Type.Object({
    id: Type.String({ pattern: "^(BUG|FEATURE|NFR)-[1-9][0-9]*$" }),
    kind: Type.Union([Type.Literal("bug"), Type.Literal("feature"), Type.Literal("nfr")]),
    title: Type.String({ minLength: 1 }),
    currentBehavior: Type.Optional(Type.String()),
    expectedBehavior: Type.Optional(Type.String()),
    evidence: Type.Optional(Type.String()),
    scope: Type.Array(Type.String()),
    acceptanceCriteria: Type.Array(Type.String(), { minItems: 1 }),
  }, { additionalProperties: false }), { minItems: 1 }),
  questions: Type.Array(Type.Object({
    id: Type.String({ pattern: "^Q-[1-9][0-9]*$" }),
    question: Type.String({ minLength: 1 }),
    hypotheses: Type.Array(Type.String(), { minItems: 2, maxItems: 3 }),
  }, { additionalProperties: false })),
}, { additionalProperties: false });

export function registerRequirementsTool(registry: SakuraToolRegistry, coordinator: TaskCoordinator): void {
  registry.registerTool<Static<typeof requirementParameters>>({
    name: "submit_requirements",
    label: "Submit Requirements",
    description: "Submit the complete current requirement list before editing. Resubmitting creates a new revision and invalidates confirmation.",
    parameters: requirementParameters,
    executionMode: "sequential",
    async execute({ params }) {
      await coordinator.submitRequirements(params);
      const snapshot = coordinator.snapshot;

      return {
        content: [{ type: "text", text: renderRequirements(snapshot.requirements!) }],
        details: {
          requirementRevision: snapshot.requirementRevision,
          requirementsHash: snapshot.requirementsHash,
        },
      };
    },
  });
}
