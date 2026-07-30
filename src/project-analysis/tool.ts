import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { scanProject } from "./scan.js";

const inspectProjectParameters = Type.Object({}, { additionalProperties: false });

export function registerProjectTool(pi: ExtensionAPI, workspace: string): void {
  pi.registerTool({
    name: "inspect_project",
    label: "Inspect Project",
    description: "Return a bounded project tree and manifest list. Use this before explaining an unfamiliar project.",
    parameters: inspectProjectParameters,
    async execute() {
      const snapshot = await scanProject(workspace);
      return {
        content: [{
          type: "text" as const,
          text: `${snapshot.tree}\n\nManifests: ${snapshot.manifests.join(", ") || "(none)"}\nEntries: ${snapshot.entryCount}; truncated: ${snapshot.truncated}`,
        }],
        details: snapshot,
      };
    },
  });
}
