import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  type AgentSessionEvent,
  type InlineExtension,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";

import { registerKnowledgeTools } from "../sakura/features/knowledge/tool.js";
import { registerProjectTool } from "../sakura/features/project-analysis/tool.js";
import { registerSymbolTool } from "../sakura/features/project-analysis/symbol-tool.js";
import { formatTaskEnvelope, ROLE_PROMPTS } from "../sakura/features/multi-agent/prompts.js";
import { normalizeSubagentResult } from "../sakura/features/multi-agent/normalize.js";
import type { SubagentResult, SubagentRunInput, SubagentRunner, SubagentUsage } from "../sakura/features/multi-agent/types.js";
import { describeSubagentActivity } from "./multi-agent-activity.js";
import { createPiToolRegistry } from "./tool-adapter.js";

interface PiSubagentSdk {
  createServices(options: Parameters<typeof createAgentSessionServices>[0]): Promise<any>;
  createSession(options: Parameters<typeof createAgentSessionFromServices>[0]): Promise<any>;
}

export interface PiSubagentRunnerOptions {
  workspace: string;
  agentDir: string;
  modelRuntime?: SubagentModelRuntime;
  knowledgeStoreDir?: string;
  sdk?: PiSubagentSdk;
}

export interface SubagentModelRuntime {
  getModel(provider: string, modelId: string): Model<Api> | undefined;
}

const BASE_TOOLS = ["read", "grep", "find", "ls", "inspect_project", "inspect_symbols"] as const;

export class PiSubagentRunner implements SubagentRunner {
  private readonly sdk: PiSubagentSdk;

  constructor(private readonly options: PiSubagentRunnerOptions) {
    this.sdk = options.sdk ?? { createServices: createAgentSessionServices, createSession: createAgentSessionFromServices };
  }

  async run(input: SubagentRunInput): Promise<SubagentResult> {
    const safeExtension: InlineExtension = {
      name: `sakura-${input.task.role}-readonly`,
      factory: (pi) => {
        const registry = createPiToolRegistry(pi);
        registerProjectTool(registry, this.options.workspace);
        registerSymbolTool(registry, this.options.workspace);
        if (this.options.knowledgeStoreDir) registerKnowledgeTools(registry, this.options.workspace, this.options.knowledgeStoreDir);
      },
    };
    const services = await this.sdk.createServices({
      cwd: this.options.workspace,
      agentDir: this.options.agentDir,
      ...(this.options.modelRuntime === undefined ? {} : { modelRuntime: this.options.modelRuntime as NonNullable<Parameters<typeof createAgentSessionServices>[0]["modelRuntime"]> }),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        extensionFactories: [safeExtension],
        systemPromptOverride: () => ROLE_PROMPTS[input.task.role],
        appendSystemPromptOverride: () => [],
      },
    });
    const model = resolveModel(services.modelRuntime, input.selection.model);
    const tools = [...BASE_TOOLS, ...(this.options.knowledgeStoreDir ? ["knowledge_search"] : [])];
    const sessionResult = await this.sdk.createSession({
      services,
      sessionManager: SessionManager.inMemory(this.options.workspace),
      model,
      thinkingLevel: input.selection.thinking,
      tools,
    });
    const session = sessionResult.session;
    const startedAt = Date.now();
    let turns = 0;
    let unsubscribe = () => undefined;
    const abort = () => { void session.abort(); };
    try {
      if (!session.getAvailableThinkingLevels().includes(input.selection.thinking)) {
        throw new Error(`Thinking level is not supported by ${input.selection.model}: ${input.selection.thinking}`);
      }
      unsubscribe = session.subscribe((event: AgentSessionEvent) => {
        if (event.type === "turn_end") {
          turns += 1;
          input.onProgress({ summary: `已完成第 ${turns} 轮`, usage: usageOf(session, turns, startedAt) });
          return;
        }
        const summary = describeSubagentActivity(event, this.options.workspace);
        if (summary) input.onProgress({ summary, usage: usageOf(session, turns, startedAt) });
      });
      if (input.signal.aborted) abort();
      else input.signal.addEventListener("abort", abort, { once: true });
      await session.prompt(formatTaskEnvelope(input.task, input.priorResults, input.limits, input.diffSnapshot), { expandPromptTemplates: false, source: "extension" });
      await session.waitForIdle();
      const usage = usageOf(session, turns, startedAt);
      return await normalizeSubagentResult({
        rawText: finalAssistantText(session.messages),
        task: input.task,
        selection: input.selection,
        usage,
        workspace: this.options.workspace,
      });
    } finally {
      input.signal.removeEventListener("abort", abort);
      unsubscribe();
      session.dispose();
    }
  }
}

function resolveModel(runtime: SubagentModelRuntime, reference: string): Model<Api> {
  const separator = reference.indexOf("/");
  if (separator <= 0 || separator === reference.length - 1) throw new Error(`Invalid subagent model reference: ${reference}`);
  const model = runtime.getModel(reference.slice(0, separator), reference.slice(separator + 1));
  if (!model) throw new Error(`Configured subagent model is not available: ${reference}`);
  return model;
}

function usageOf(session: { getSessionStats(): { tokens: { total: number } } }, turns: number, startedAt: number): SubagentUsage {
  return { turns, tokens: session.getSessionStats().tokens.total, elapsedMs: Math.max(0, Date.now() - startedAt) };
}

function finalAssistantText(messages: readonly any[]): string {
  const message = [...messages].reverse().find((entry) => entry?.role === "assistant");
  if (!message || !Array.isArray(message.content)) throw new Error("Subagent produced no final assistant result");
  const text = message.content.filter((entry: any) => entry?.type === "text" && typeof entry.text === "string").map((entry: any) => entry.text).join("\n").trim();
  if (!text) throw new Error("Subagent produced no final assistant result");
  return text;
}
