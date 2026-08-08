import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

import {
  TAVILY_API_KEYS_URL,
  TAVILY_API_URL,
  tavilySearchSetupMessage,
  fetchUrl,
  loadTavilyApiKey,
  saveTavilyApiKey,
  searchTavily,
} from "../src/network/client.js";
import { registerWebTools } from "../src/network/tool.js";

test("provides official Tavily setup guidance when search credentials are missing", () => {
  const message = tavilySearchSetupMessage();

  assert.equal(TAVILY_API_URL, "https://tavily.com/");
  assert.equal(TAVILY_API_KEYS_URL, "https://app.tavily.com");
  assert.match(message, /Tavily API Key/u);
  assert.match(message, new RegExp(TAVILY_API_URL.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  assert.match(message, new RegExp(TAVILY_API_KEYS_URL.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
});

test("persists a Tavily key inside Sakura's private agent directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-network-"));
  try {
    await saveTavilyApiKey(root, "tavily-secret");

    assert.equal(await loadTavilyApiKey(root), "tavily-secret");
    const path = join(root, "network.json");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
      version: 1,
      tavilyApiKey: "tavily-secret",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("prompts for a missing Tavily key once, persists it, and retries the search", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-network-prompt-"));
  const registered = new Map<string, ToolDefinition>();
  let inputCalls = 0;
  const notifications: string[] = [];
  const pi = {
    registerTool(tool: ToolDefinition) {
      registered.set(tool.name, tool);
    },
  };

  try {
    registerWebTools(pi as never, {
      agentDir: root,
      env: {},
      search: async (_query: string, options: { apiKey: string }) => ({
        query: "Sakura",
        results: [{ title: "Example", url: "https://example.com", description: options.apiKey }],
      }),
    });
    const context = {
      hasUI: true,
      mode: "tui",
      ui: {
        notify: (message: string) => notifications.push(message),
        input: async () => {
          inputCalls += 1;
          return "entered-tavily-key";
        },
      },
    };
    const searchTool = registered.get("web_search")!;
    const first = await searchTool.execute("search-1", { query: "Sakura" }, undefined, undefined, context as never);
    const second = await searchTool.execute("search-2", { query: "Sakura" }, undefined, undefined, context as never);

    assert.equal(inputCalls, 1);
    assert.equal(notifications.length, 2);
    assert.match(notifications[0] ?? "", /https:\/\/app\.tavily\.com/u);
    assert.equal((first.details as { results: Array<{ description: string }> }).results[0]?.description, "entered-tavily-key");
    assert.equal((second.details as { results: Array<{ description: string }> }).results[0]?.description, "entered-tavily-key");
    assert.equal(await loadTavilyApiKey(root), "entered-tavily-key");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("returns setup guidance without prompting in non-interactive mode", async () => {
  const registered = new Map<string, ToolDefinition>();
  registerWebTools({
    registerTool(tool: ToolDefinition) {
      registered.set(tool.name, tool);
    },
  } as never, { env: {} });

  const result = await registered.get("web_search")!.execute(
    "search-print",
    { query: "Sakura" },
    undefined,
    undefined,
    { hasUI: false } as never,
  );
  const text = result.content[0]?.type === "text" ? result.content[0].text : "";
  assert.equal((result as { isError?: boolean }).isError, true);
  assert.match(text, /SAKURA_TAVILY_API_KEY/u);
  assert.match(text, /app\.tavily\.com/u);
});

test("searchTavily sends the query and returns bounded source results", async () => {
  let requestedUrl = "";
  let requestedHeaders: HeadersInit | undefined;
  let requestedBody = "";
  const result = await searchTavily("Sakura coding agent", {
    apiKey: "secret-key",
    maxResults: 2,
    fetchImpl: async (input, init) => {
      requestedUrl = String(input);
      requestedHeaders = init?.headers;
      requestedBody = String(init?.body ?? "");
      return new Response(JSON.stringify({
        query: "Sakura coding agent",
        results: [
          { title: "First", url: "https://example.com/1", content: "one" },
          { title: "Second", url: "https://example.com/2", content: "two" },
          { title: "Ignored", url: "https://example.com/3", content: "three" },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });

  assert.equal(requestedUrl, "https://api.tavily.com/search");
  assert.equal(new Headers(requestedHeaders).get("Authorization"), "Bearer secret-key");
  assert.equal(new Headers(requestedHeaders).get("Content-Type"), "application/json");
  assert.deepEqual(JSON.parse(requestedBody), {
    query: "Sakura coding agent",
    search_depth: "basic",
    include_answer: false,
    include_raw_content: false,
    max_results: 2,
  });
  assert.deepEqual(result.results, [
    { title: "First", url: "https://example.com/1", description: "one" },
    { title: "Second", url: "https://example.com/2", description: "two" },
  ]);
});

test("searchTavily retries a transient upstream failure", async () => {
  let attempts = 0;
  const result = await searchTavily("retry", {
    apiKey: "secret-key",
    maxRetries: 1,
    sleep: async () => undefined,
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) return new Response("temporary", { status: 503 });
      return new Response(JSON.stringify({ query: "retry", results: [] }), { status: 200 });
    },
  });

  assert.equal(attempts, 2);
  assert.deepEqual(result.results, []);
});

test("searchTavily rejects missing credentials before making a request", async () => {
  await assert.rejects(searchTavily("query", { apiKey: "" }), /SAKURA_TAVILY_API_KEY[\s\S]*https:\/\/app\.tavily\.com/u);
});

test("fetchUrl extracts readable text, strips scripts, and preserves the source URL", async () => {
  const result = await fetchUrl("https://example.com/article", {
    fetchImpl: async () => new Response(
      "<html><head><title>Example title</title><script>ignore()</script></head><body><h1>Hello</h1><p>World</p></body></html>",
      { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
    ),
  });

  assert.equal(result.url, "https://example.com/article");
  assert.equal(result.title, "Example title");
  assert.match(result.text, /Hello\s+World/u);
  assert.doesNotMatch(result.text, /ignore/u);
});

test("fetchUrl rejects local and credential-bearing URLs", async () => {
  await assert.rejects(fetchUrl("http://127.0.0.1:8080/private"), /public HTTP\(S\) URL/u);
  await assert.rejects(fetchUrl("https://user:pass@example.com/private"), /public HTTP\(S\) URL/u);
});

test("fetchUrl enforces a response byte limit", async () => {
  const result = await fetchUrl("https://example.com/large", {
    maxResponseBytes: 10,
    fetchImpl: async () => new Response("12345678901234567890", { status: 200 }),
  });

  assert.equal(result.truncated, true);
  assert.ok(result.text.length <= 10);
});
