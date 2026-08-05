import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { TaskCoordinator } from "./coordinator.js";
import { buildTraceabilityReport, renderTraceabilityReport } from "./traceability.js";

const emptyParameters = Type.Object({}, { additionalProperties: false });

export function registerTraceabilityTool(pi: ExtensionAPI, coordinator: TaskCoordinator): void {
  pi.registerTool({
    name: "trace_requirements",
    label: "Trace Requirements",
    description: "Render a read-only trace from confirmed requirements to tasks, changed files, checks, Review, and Git delivery.",
    parameters: emptyParameters,
    executionMode: "sequential",
    async execute() {
      const report = buildTraceabilityReport(coordinator.snapshot);
      return {
        content: [{ type: "text" as const, text: renderTraceabilityReport(report) }],
        details: report,
      };
    },
  });
}
