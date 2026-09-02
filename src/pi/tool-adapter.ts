import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";

import type {
  SakuraEmbeddingProvider,
  SakuraToolDefinition,
  SakuraToolRegistry,
  SakuraToolUiPort,
} from "../sakura/core/ports/index.js";

export interface PiToolAdapterOptions {
  resolveEmbeddings?: (context: ExtensionContext) => Promise<SakuraEmbeddingProvider | undefined>;
  renderers?: Record<string, Pick<ToolDefinition<any, any>, "renderCall" | "renderResult">>;
}

export function createPiToolRegistry(
  pi: ExtensionAPI,
  options: PiToolAdapterOptions = {},
): SakuraToolRegistry {
  return {
    registerTool<TParameters, TDetails>(definition: SakuraToolDefinition<TParameters, TDetails>): void {
      const tool = {
        name: definition.name,
        label: definition.label,
        description: definition.description,
        parameters: definition.parameters,
        ...(definition.executionMode === undefined ? {} : { executionMode: definition.executionMode }),
        ...(options.renderers?.[definition.name] ?? {}),
        async execute(
          toolCallId: string,
          params: TParameters,
          signal: AbortSignal | undefined,
          onUpdate: ((partial: unknown) => void) | undefined,
          context: ExtensionContext,
        ) {
          return definition.execute({
            toolCallId,
            params,
            context: {
              ...(signal === undefined ? {} : { signal }),
              ui: createPiUiPort(context),
              embeddings: {
                resolve: async () => options.resolveEmbeddings?.(context),
              },
              model: {
                current: context.model ? `${context.model.provider}/${context.model.id}` : undefined,
                thinking: context.thinkingLevel,
                available: context.modelRegistry?.getAvailable?.().map((model) => `${model.provider}/${model.id}`) ?? [],
              },
              update: (partial) => onUpdate?.(partial),
            },
          });
        },
      } as unknown as ToolDefinition<any, TDetails>;

      pi.registerTool(tool);
    },
  };
}

function createPiUiPort(context: ExtensionContext): SakuraToolUiPort {
  return {
    hasUI: context.hasUI,
    notify(message, level) {
      context.ui.notify(message, level);
    },
    async input(prompt, placeholder) {
      if (!context.hasUI) return undefined;
      return context.ui.input(prompt, placeholder);
    },
  };
}
