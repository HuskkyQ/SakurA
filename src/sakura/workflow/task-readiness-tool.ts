import { Type } from "typebox";

import type { SakuraToolRegistry } from "../core/ports/index.js";
import { TaskCoordinator } from "./coordinator.js";
import { getTaskPlanReadiness, renderTaskPlanReadiness } from "./plan/index.js";

const emptyParameters = Type.Object({}, { additionalProperties: false });

export function registerTaskReadinessTool(registry: SakuraToolRegistry, coordinator: TaskCoordinator): void {
  registry.registerTool({
    name: "task_readiness",
    label: "Task Readiness",
    description: "Report the current task, serial next task, dependency blockers, and scope-disjoint parallel preview without changing workflow state.",
    parameters: emptyParameters,
    executionMode: "sequential",
    async execute() {
      const readiness = getTaskPlanReadiness(coordinator.snapshot.plan);
      return {
        content: [{ type: "text" as const, text: renderTaskPlanReadiness(readiness) }],
        details: readiness,
      };
    },
  });
}
