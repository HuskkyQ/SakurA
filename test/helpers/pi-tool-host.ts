import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";

import type { SakuraToolContent } from "../../src/sakura/core/ports/index.js";
import { createPiToolRegistry, type PiToolAdapterOptions } from "../../src/pi/tool-adapter.js";

export interface PiToolHarness {
  readonly tools: Map<string, ToolDefinition>;
  readonly registry: ReturnType<typeof createPiToolRegistry>;
}

export function createPiToolHarness(options: PiToolAdapterOptions = {}): PiToolHarness {
  const tools = new Map<string, ToolDefinition>();
  const pi = {
    registerTool(tool: ToolDefinition) {
      tools.set(tool.name, tool);
    },
  } as unknown as ExtensionAPI;
  return { tools, registry: createPiToolRegistry(pi, options) };
}

export function createPiToolContext(options: {
  hasUI?: boolean;
  notify?: (message: string, level: "info" | "warning" | "error") => void;
  input?: (prompt: string, placeholder?: string) => Promise<string | undefined>;
} = {}): ExtensionContext {
  return {
    hasUI: options.hasUI ?? false,
    model: { provider: "fake", id: "model" },
    thinkingLevel: "low",
    modelRegistry: { getAvailable: () => [{ provider: "fake", id: "model" }] },
    ui: {
      notify: options.notify ?? (() => undefined),
      input: options.input ?? (async () => undefined),
    },
  } as unknown as ExtensionContext;
}

export function toolText(result: { content: readonly SakuraToolContent[] }): string {
  const first = result.content[0];
  return first?.type === "text" ? first.text : "";
}
