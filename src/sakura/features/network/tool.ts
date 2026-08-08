import { Type, type Static } from "typebox";

import type { SakuraToolRegistry, SakuraToolUiPort } from "../../core/ports/index.js";
import {
  tavilySearchSetupMessage,
  fetchUrl,
  loadTavilyApiKey,
  saveTavilyApiKey,
  searchTavily,
} from "./client.js";

type SearchToolDetails = Awaited<ReturnType<typeof searchTavily>> | { error: string };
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
  search?: typeof searchTavily;
  fetch?: typeof fetchUrl;
}

export function registerWebTools(registry: SakuraToolRegistry, options: WebToolsOptions = {}): void {
  let promptAttempted = false;
  let promptPromise: Promise<string | undefined> | undefined;
  const search = options.search ?? searchTavily;
  const fetch = options.fetch ?? fetchUrl;

  registry.registerTool<Static<typeof searchParameters>, SearchToolDetails>({
    name: "web_search",
    label: "Web Search",
    description: "Search the public web and return source titles, URLs, and snippets. Read-only.",
    parameters: searchParameters,
    executionMode: "sequential",
    async execute({ params, context }) {
      try {
        const apiKey = await resolveTavilyApiKey(options, context.ui);
        const result = await search(params.query, {
          apiKey,
          ...(params.maxResults === undefined ? {} : { maxResults: params.maxResults }),
          ...(context.signal ? { signal: context.signal } : {}),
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

  registry.registerTool<Static<typeof fetchParameters>, FetchToolDetails>({
    name: "fetch_url",
    label: "Fetch URL",
    description: "Fetch a public HTTP(S) URL and return bounded readable text. Read-only.",
    parameters: fetchParameters,
    async execute({ params, context }) {
      try {
        const result = await fetch(params.url, context.signal ? { signal: context.signal } : {});
        return {
          content: [{ type: "text" as const, text: formatFetchedUrl(result) }],
          details: result,
        };
      } catch (error) {
        return webError(error);
      }
    },
  });

  async function resolveTavilyApiKey(
    config: WebToolsOptions,
    ui: SakuraToolUiPort,
  ): Promise<string> {
    const env = config.env ?? process.env;
    const environmentKey = env.SAKURA_TAVILY_API_KEY ?? env.TAVILY_API_KEY;
    if (environmentKey?.trim()) return environmentKey.trim();

    if (config.agentDir) {
      const storedKey = await loadTavilyApiKey(config.agentDir);
      if (storedKey) return storedKey;
    }

    if (!promptAttempted) {
      promptAttempted = true;
      promptPromise = promptForTavilyApiKey(config, ui);
    }
    const promptedKey = promptPromise ? await promptPromise : undefined;
    if (promptedKey) return promptedKey;
    throw new Error(tavilySearchSetupMessage());
  }
}

async function promptForTavilyApiKey(
  options: WebToolsOptions,
  ui: SakuraToolUiPort,
): Promise<string | undefined> {
  if (!ui.hasUI) return undefined;
  ui.notify(tavilySearchSetupMessage(), "warning");
  const value = await ui.input("输入 Tavily API Key", "粘贴 API Key 后按 Enter");
  const apiKey = value?.trim();
  if (!apiKey) return undefined;
  if (options.agentDir) {
    await saveTavilyApiKey(options.agentDir, apiKey);
    ui.notify("Tavily API Key 已保存到 Sakura 私有配置。", "info");
  }
  return apiKey;
}

function formatSearchResult(result: Awaited<ReturnType<typeof searchTavily>>): string {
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
