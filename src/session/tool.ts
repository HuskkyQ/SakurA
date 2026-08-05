import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { indexSakuraSessionHistory, readSakuraSessionHistory, renderSakuraSessionHistory, renderSakuraSessionTimeline } from "./history.js";

const sessionSearchParameters = Type.Object({
  query: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
  maxResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
}, { additionalProperties: false });

const sessionReadParameters = Type.Object({
  sessionId: Type.String({ minLength: 1, maxLength: 200, pattern: "^[^/\\\\]+$" }),
  maxMessages: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
}, { additionalProperties: false });

export function registerSessionSearchTool(pi: ExtensionAPI, workspace: string, sessionDirectory: string): void {
  pi.registerTool<typeof sessionSearchParameters>({
    name: "session_search",
    label: "Session Search",
    description: "Search bounded, workspace-isolated Sakura conversation history without changing session files.",
    parameters: sessionSearchParameters,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal) {
      const result = await indexSakuraSessionHistory(workspace, sessionDirectory, {
        ...(params.query === undefined ? {} : { query: params.query }),
        ...(params.maxResults === undefined ? {} : { maxResults: params.maxResults }),
        ...(signal ? { signal } : {}),
      });
      return {
        content: [{ type: "text" as const, text: renderSakuraSessionHistory(result) }],
        details: result,
        ...(result.status === "not_available" ? { isError: true } : {}),
      };
    },
  });
}

export function registerSessionReadTool(pi: ExtensionAPI, workspace: string, sessionDirectory: string): void {
  pi.registerTool<typeof sessionReadParameters>({
    name: "session_read",
    label: "Session Read",
    description: "Read a bounded, workspace-isolated Sakura conversation timeline without changing session files.",
    parameters: sessionReadParameters,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal) {
      const result = await readSakuraSessionHistory(workspace, sessionDirectory, params.sessionId, {
        ...(params.maxMessages === undefined ? {} : { maxMessages: params.maxMessages }),
        ...(signal ? { signal } : {}),
      });
      return {
        content: [{ type: "text" as const, text: renderSakuraSessionTimeline(result) }],
        details: result,
        ...(result.status === "not_available" ? { isError: true } : {}),
      };
    },
  });
}
