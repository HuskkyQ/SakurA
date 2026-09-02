import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  createConfiguredKnowledgeEmbeddingProvider,
  type KnowledgeEmbeddingModelRegistry,
} from "../sakura/features/knowledge/embedding.js";
import { registerKnowledgeTools } from "../sakura/features/knowledge/tool.js";
import { registerProjectMemoryTools, registerUserMemoryTools } from "../sakura/features/memory/tool.js";
import { registerWebTools } from "../sakura/features/network/tool.js";
import { registerProjectTool } from "../sakura/features/project-analysis/tool.js";
import { registerSymbolTool } from "../sakura/features/project-analysis/symbol-tool.js";
import { registerRequirementsTool } from "../sakura/features/requirements/tool.js";
import { registerReviewTools } from "../sakura/features/review/tool.js";
import { registerSessionReadTool, registerSessionSearchTool } from "../sakura/features/session/tool.js";
import { registerGitTools } from "../sakura/features/git/tool.js";
import { registerMultiAgentTool } from "../sakura/features/multi-agent/tool.js";
import { registerPlanTools } from "../sakura/workflow/plan-tool.js";
import { registerTaskReadinessTool } from "../sakura/workflow/task-readiness-tool.js";
import { registerTraceabilityTool } from "../sakura/workflow/traceability-tool.js";
import { createPiToolRegistry } from "./tool-adapter.js";
import { createMultiAgentRenderer } from "./multi-agent-render.js";
import { createMultiAgentProgress } from "./multi-agent-progress.js";
import type { SakuraPiExtensionContext } from "./types.js";

/** Register Sakura tools in the same stable order as the legacy extension. */
export function registerSakuraTools(pi: ExtensionAPI, context: SakuraPiExtensionContext): void {
  const { workspacePath, coordinator, options } = context;
  const registry = createPiToolRegistry(pi, {
    renderers: { subagents: createMultiAgentRenderer() },
    resolveEmbeddings: async (extensionContext) => {
      if (!options.knowledgeStoreDir) return undefined;
      return createConfiguredKnowledgeEmbeddingProvider(
        options.knowledgeStoreDir,
        extensionContext.modelRegistry as unknown as KnowledgeEmbeddingModelRegistry,
      );
    },
  });
  registerProjectTool(registry, workspacePath);
  registerSymbolTool(registry, workspacePath);
  if (options.sessionHistory) {
    registerSessionSearchTool(registry, workspacePath, options.sessionHistoryDirectory ?? "");
    registerSessionReadTool(registry, workspacePath, options.sessionHistoryDirectory ?? "");
  }
  if (options.knowledgeStoreDir) {
    registerKnowledgeTools(registry, workspacePath, options.knowledgeStoreDir);
    registerProjectMemoryTools(registry, workspacePath, options.knowledgeStoreDir);
    registerUserMemoryTools(registry, options.knowledgeStoreDir);
  }
  if (context.multiAgent) registerMultiAgentTool(registry, workspacePath, coordinator, context.multiAgent, createMultiAgentProgress);
  registerRequirementsTool(registry, coordinator);
  registerPlanTools(registry, coordinator);
  registerTraceabilityTool(registry, coordinator);
  registerTaskReadinessTool(registry, coordinator);
  registerWebTools(registry, options.networkAgentDir === undefined ? {} : { agentDir: options.networkAgentDir });
  registerReviewTools(registry, workspacePath, coordinator);
  registerGitTools(registry, coordinator, context.gitService);
}
