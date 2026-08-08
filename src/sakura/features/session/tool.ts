import { Type, type Static } from "typebox";

import type { SakuraToolRegistry } from "../../core/ports/index.js";
import { indexSakuraSessionHistory, readSakuraSessionHistory, renderSakuraSessionHistory, renderSakuraSessionTimeline } from "./history.js";

const sessionSearchParameters = Type.Object({
  query: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
  maxResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
}, { additionalProperties: false });

const sessionReadParameters = Type.Object({
  sessionId: Type.String({ minLength: 1, maxLength: 200, pattern: "^[^/\\\\]+$" }),
  maxMessages: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
}, { additionalProperties: false });

export function registerSessionSearchTool(registry: SakuraToolRegistry, workspace: string, sessionDirectory: string): void {
  registry.registerTool<Static<typeof sessionSearchParameters>>({
    name: "session_search",
    label: "Session Search",
    description: "Search bounded, workspace-isolated Sakura conversation history without changing session files.",
    parameters: sessionSearchParameters,
    executionMode: "sequential",
    async execute({ params, context }) {
      const result = await indexSakuraSessionHistory(workspace, sessionDirectory, {
        ...(params.query === undefined ? {} : { query: params.query }),
        ...(params.maxResults === undefined ? {} : { maxResults: params.maxResults }),
        ...(context.signal ? { signal: context.signal } : {}),
      });
      return {
        content: [{ type: "text" as const, text: renderSakuraSessionHistory(result) }],
        details: result,
        ...(result.status === "not_available" ? { isError: true } : {}),
      };
    },
  });
}

export function registerSessionReadTool(registry: SakuraToolRegistry, workspace: string, sessionDirectory: string): void {
  registry.registerTool<Static<typeof sessionReadParameters>>({
    name: "session_read",
    label: "Session Read",
    description: "Read a bounded, workspace-isolated Sakura conversation timeline without changing session files.",
    parameters: sessionReadParameters,
    executionMode: "sequential",
    async execute({ params, context }) {
      const result = await readSakuraSessionHistory(workspace, sessionDirectory, params.sessionId, {
        ...(params.maxMessages === undefined ? {} : { maxMessages: params.maxMessages }),
        ...(context.signal ? { signal: context.signal } : {}),
      });
      return {
        content: [{ type: "text" as const, text: renderSakuraSessionTimeline(result) }],
        details: result,
        ...(result.status === "not_available" ? { isError: true } : {}),
      };
    },
  });
}
