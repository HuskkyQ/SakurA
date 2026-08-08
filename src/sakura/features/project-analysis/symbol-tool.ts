import { Type, type Static } from "typebox";

import type { SakuraToolRegistry } from "../../core/ports/index.js";
import { indexProjectSymbols, renderSymbolIndex, SymbolIndexCache } from "./symbols.js";

const inspectSymbolsParameters = Type.Object({
  pathPrefix: Type.Optional(Type.String({ minLength: 1 })),
  query: Type.Optional(Type.String({ minLength: 1 })),
  maxFiles: Type.Optional(Type.Integer({ minimum: 0, maximum: 500 })),
  maxBytesPerFile: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000_000 })),
  refresh: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

export function registerSymbolTool(registry: SakuraToolRegistry, workspace: string): void {
  const cache = new SymbolIndexCache();
  registry.registerTool<Static<typeof inspectSymbolsParameters>>({
    name: "inspect_symbols",
    label: "Inspect Symbols",
    description: "Return a bounded TypeScript/JavaScript symbol index and relative import graph for code understanding.",
    parameters: inspectSymbolsParameters,
    executionMode: "sequential",
    async execute({ params, context }) {
      const result = await indexProjectSymbols(workspace, {
        ...(params.pathPrefix === undefined ? {} : { pathPrefix: params.pathPrefix }),
        ...(params.query === undefined ? {} : { query: params.query }),
        ...(params.maxFiles === undefined ? {} : { maxFiles: params.maxFiles }),
        ...(params.maxBytesPerFile === undefined ? {} : { maxBytesPerFile: params.maxBytesPerFile }),
        cache,
        ...(params.refresh === undefined ? {} : { refresh: params.refresh }),
        ...(context.signal ? { signal: context.signal } : {}),
      });
      return {
        content: [{ type: "text" as const, text: renderSymbolIndex(result) }],
        details: result,
      };
    },
  });
}
