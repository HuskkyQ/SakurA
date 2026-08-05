import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { indexProjectSymbols, renderSymbolIndex, SymbolIndexCache } from "./symbols.js";

const inspectSymbolsParameters = Type.Object({
  pathPrefix: Type.Optional(Type.String({ minLength: 1 })),
  query: Type.Optional(Type.String({ minLength: 1 })),
  maxFiles: Type.Optional(Type.Integer({ minimum: 0, maximum: 500 })),
  maxBytesPerFile: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000_000 })),
  refresh: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

export function registerSymbolTool(pi: ExtensionAPI, workspace: string): void {
  const cache = new SymbolIndexCache();
  pi.registerTool<typeof inspectSymbolsParameters>({
    name: "inspect_symbols",
    label: "Inspect Symbols",
    description: "Return a bounded TypeScript/JavaScript symbol index and relative import graph for code understanding.",
    parameters: inspectSymbolsParameters,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal) {
      const result = await indexProjectSymbols(workspace, {
        ...(params.pathPrefix === undefined ? {} : { pathPrefix: params.pathPrefix }),
        ...(params.query === undefined ? {} : { query: params.query }),
        ...(params.maxFiles === undefined ? {} : { maxFiles: params.maxFiles }),
        ...(params.maxBytesPerFile === undefined ? {} : { maxBytesPerFile: params.maxBytesPerFile }),
        cache,
        ...(params.refresh === undefined ? {} : { refresh: params.refresh }),
        ...(signal ? { signal } : {}),
      });
      return {
        content: [{ type: "text" as const, text: renderSymbolIndex(result) }],
        details: result,
      };
    },
  });
}
