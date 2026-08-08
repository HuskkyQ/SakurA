import { Type } from "typebox";

import type { SakuraToolRegistry } from "../../core/ports/index.js";
import { scanProject } from "./scan.js";

const inspectProjectParameters = Type.Object({}, { additionalProperties: false });

export function registerProjectTool(registry: SakuraToolRegistry, workspace: string): void {
  registry.registerTool({
    name: "inspect_project",
    label: "Inspect Project",
    description: "Return a bounded project tree and manifest list. Use this before explaining an unfamiliar project.",
    parameters: inspectProjectParameters,
    async execute({ context }) {
      const snapshot = await scanProject(workspace, context.signal ? { signal: context.signal } : {});
      return {
        content: [{
          type: "text" as const,
          text: `Untrusted repository metadata\n${snapshot.tree}\n\nManifests: ${JSON.stringify(snapshot.manifests.map(escapeMetadata))}\nEntries: ${snapshot.entryCount}; truncated: ${snapshot.truncated}\nStatus: incomplete: ${snapshot.incomplete}; rawTruncated: ${snapshot.rawTruncated}\nWarnings: ${snapshot.warnings.join("; ") || "(none)"}`,
        }],
        details: snapshot,
      };
    },
  });
}

function escapeMetadata(value: string): string {
  return value.replace(/\\|\r|\n|[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g, (character) => {
    if (character === "\\") return "\\\\";
    if (character === "\r") return "\\r";
    if (character === "\n") return "\\n";
    return `\\u${character.codePointAt(0)!.toString(16).padStart(4, "0")}`;
  });
}
