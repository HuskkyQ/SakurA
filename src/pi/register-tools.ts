import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  createConfiguredKnowledgeEmbeddingProvider,
  type KnowledgeEmbeddingModelRegistry,
} from "../knowledge/embedding.js";
import { registerKnowledgeTools } from "../knowledge/tool.js";
import { registerProjectMemoryTools, registerUserMemoryTools } from "../memory/tool.js";
import { registerWebTools } from "../network/tool.js";
import { registerProjectTool } from "../project-analysis/tool.js";
import { registerSymbolTool } from "../project-analysis/symbol-tool.js";
import { registerRequirementsTool } from "../requirements/tool.js";
import { registerReviewTools } from "../review/tool.js";
import { registerSessionReadTool, registerSessionSearchTool } from "../session/tool.js";
import { registerGitTools } from "../git/tool.js";
import { registerPlanTools } from "../workflow/plan-tool.js";
import { registerTaskReadinessTool } from "../workflow/task-readiness-tool.js";
import { registerTraceabilityTool } from "../workflow/traceability-tool.js";
import type { SakuraPiExtensionContext } from "./types.js";

/** Register Sakura tools in the same stable order as the legacy extension. */
export function registerSakuraTools(pi: ExtensionAPI, context: SakuraPiExtensionContext): void {
  const { workspacePath, coordinator, options } = context;
  registerProjectTool(pi, workspacePath);
  registerSymbolTool(pi, workspacePath);
  if (options.sessionHistory) {
    registerSessionSearchTool(pi, workspacePath, options.sessionHistoryDirectory ?? "");
    registerSessionReadTool(pi, workspacePath, options.sessionHistoryDirectory ?? "");
  }
  if (options.knowledgeStoreDir) {
    registerKnowledgeTools(pi, workspacePath, options.knowledgeStoreDir, {
      resolveEmbedding: (ctx) => createConfiguredKnowledgeEmbeddingProvider(
        options.knowledgeStoreDir!,
        ctx.modelRegistry as unknown as KnowledgeEmbeddingModelRegistry,
      ),
    });
    registerProjectMemoryTools(pi, workspacePath, options.knowledgeStoreDir);
    registerUserMemoryTools(pi, options.knowledgeStoreDir);
  }
  registerRequirementsTool(pi, coordinator);
  registerPlanTools(pi, coordinator);
  registerTraceabilityTool(pi, coordinator);
  registerTaskReadinessTool(pi, coordinator);
  registerWebTools(pi, options.networkAgentDir === undefined ? {} : { agentDir: options.networkAgentDir });
  registerReviewTools(pi, workspacePath, coordinator);
  registerGitTools(pi, coordinator, context.gitService);
}
