import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
  braveSearchSetupMessage,
  fetchUrl,
  loadBraveSearchApiKey,
  saveBraveSearchApiKey,
  searchBrave,
} from "./client.js";

type SearchToolDetails = Awaited<ReturnType<typeof searchBrave>> | { error: string };
type FetchToolDetails = Awaited<ReturnType<typeof fetchUrl>> | { error: string };

const searchParameters = Type.Object({
  query: Type.String({ minLength: 1, maxLength: 400 }),
  maxResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
}, { additionalProperties: false });

const fetchParameters = Type.Object({
  url: Type.String({ minLength: 1, maxLength: 2048 }),
}, { additionalProperties: false });

export interface WebToolsOptions {
  agentDir?: string;
  env?: NodeJS.ProcessEnv;
  search?: typeof searchBrave;
  fetch?: typeof fetchUrl;
}

export function registerWebTools(pi: ExtensionAPI, options: WebToolsOptions = {}): void {
  let promptAttempted = false;
  let promptPromise: Promise<string | undefined> | undefined;
  const search = options.search ?? searchBrave;
  const fetch = options.fetch ?? fetchUrl;

  pi.registerTool<typeof searchParameters, SearchToolDetails>({
    name: "web_search",
    label: "Web Search",
    description: "Search the public web and return source titles, URLs, and snippets. Read-only.",
    parameters: searchParameters,
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      try {
        const apiKey = await resolveBraveSearchApiKey(options, ctx);
        const result = await search(params.query, {
          apiKey,
          ...(params.maxResults === undefined ? {} : { maxResults: params.maxResults }),
          ...(signal ? { signal } : {}),
        });
        return {
          content: [{ type: "text" as const, text: formatSearchResult(result) }],
          details: result,
        };
      } catch (error) {
        return webError(error);
      }
    },
  });

  pi.registerTool<typeof fetchParameters, FetchToolDetails>({
    name: "fetch_url",
    label: "Fetch URL",
    description: "Fetch a public HTTP(S) URL and return bounded readable text. Read-only.",
    parameters: fetchParameters,
    async execute(_toolCallId, params, signal) {
      try {
        const result = await fetch(params.url, signal ? { signal } : {});
        return {
          content: [{ type: "text" as const, text: formatFetchedUrl(result) }],
          details: result,
        };
      } catch (error) {
        return webError(error);
      }
    },
  });

  async function resolveBraveSearchApiKey(
    config: WebToolsOptions,
    context: ExtensionContext,
  ): Promise<string> {
    const env = config.env ?? process.env;
    const environmentKey = env.SAKURA_BRAVE_SEARCH_API_KEY ?? env.BRAVE_SEARCH_API_KEY;
    if (environmentKey?.trim()) return environmentKey.trim();

    if (config.agentDir) {
      const storedKey = await loadBraveSearchApiKey(config.agentDir);
      if (storedKey) return storedKey;
    }

    if (!promptAttempted) {
      promptAttempted = true;
      promptPromise = promptForBraveSearchKey(config, context);
    }
    const promptedKey = promptPromise ? await promptPromise : undefined;
    if (promptedKey) return promptedKey;
    throw new Error(braveSearchSetupMessage());
  }
}

async function promptForBraveSearchKey(
  options: WebToolsOptions,
  context: ExtensionContext,
): Promise<string | undefined> {
  if (!context.hasUI) return undefined;
  context.ui.notify(braveSearchSetupMessage(), "warning");
  const value = await context.ui.input("输入 Brave Search API Key", "粘贴 API Key 后按 Enter");
  const apiKey = value?.trim();
  if (!apiKey) return undefined;
  if (options.agentDir) {
    await saveBraveSearchApiKey(options.agentDir, apiKey);
    context.ui.notify("Brave Search API Key 已保存到 Sakura 私有配置。", "info");
  }
  return apiKey;
}

function formatSearchResult(result: Awaited<ReturnType<typeof searchBrave>>): string {
  const lines = [`Search query: ${result.query}`, "Sources:"];
  result.results.forEach((entry, index) => {
    lines.push(`[${index + 1}] ${entry.title}`, `URL: ${entry.url}`, `Snippet: ${entry.description}`);
  });
  if (result.results.length === 0) lines.push("(no results)");
  return lines.join("\n");
}

function formatFetchedUrl(result: Awaited<ReturnType<typeof fetchUrl>>): string {
  return [
    `URL: ${result.url}`,
    ...(result.title ? [`Title: ${result.title}`] : []),
    `Content-Type: ${result.contentType}`,
    `Truncated: ${result.truncated}`,
    "Content:",
    result.text,
  ].join("\n");
}

function webError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: "text" as const, text: `Web request failed: ${message}` }],
    details: { error: message },
    isError: true,
  };
}
