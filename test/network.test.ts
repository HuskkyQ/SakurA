import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

import {
  BRAVE_SEARCH_API_KEYS_URL,
  BRAVE_SEARCH_API_URL,
  braveSearchSetupMessage,
  fetchUrl,
  loadBraveSearchApiKey,
  saveBraveSearchApiKey,
  searchBrave,
} from "../src/network/client.js";
import { registerWebTools } from "../src/network/tool.js";

test("provides official Brave setup guidance when search credentials are missing", () => {
  const message = braveSearchSetupMessage();

  assert.equal(BRAVE_SEARCH_API_URL, "https://brave.com/search/api/");
  assert.equal(BRAVE_SEARCH_API_KEYS_URL, "https://api-dashboard.search.brave.com/app/keys");
  assert.match(message, /Brave Search API Key/u);
  assert.match(message, new RegExp(BRAVE_SEARCH_API_URL.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  assert.match(message, new RegExp(BRAVE_SEARCH_API_KEYS_URL.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
});

test("persists a Brave Search key inside Sakura's private agent directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-network-"));
  try {
    await saveBraveSearchApiKey(root, "brave-secret");

    assert.equal(await loadBraveSearchApiKey(root), "brave-secret");
    const path = join(root, "network.json");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
      version: 1,
      braveSearchApiKey: "brave-secret",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("prompts for a missing Brave key once, persists it, and retries the search", async () => {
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
          return "entered-brave-key";
        },
      },
    };
    const searchTool = registered.get("web_search")!;
    const first = await searchTool.execute("search-1", { query: "Sakura" }, undefined, undefined, context as never);
    const second = await searchTool.execute("search-2", { query: "Sakura" }, undefined, undefined, context as never);

    assert.equal(inputCalls, 1);
    assert.equal(notifications.length, 2);
    assert.match(notifications[0] ?? "", /https:\/\/brave\.com\/search\/api\//u);
    assert.equal((first.details as { results: Array<{ description: string }> }).results[0]?.description, "entered-brave-key");
    assert.equal((second.details as { results: Array<{ description: string }> }).results[0]?.description, "entered-brave-key");
    assert.equal(await loadBraveSearchApiKey(root), "entered-brave-key");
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
  assert.match(text, /SAKURA_BRAVE_SEARCH_API_KEY/u);
  assert.match(text, /api-dashboard\.search\.brave\.com\/app\/keys/u);
});

test("searchBrave sends the query and returns bounded source results", async () => {
  let requestedUrl = "";
  let requestedHeaders: HeadersInit | undefined;
  const result = await searchBrave("Sakura coding agent", {
    apiKey: "secret-key",
    maxResults: 2,
    fetchImpl: async (input, init) => {
      requestedUrl = String(input);
      requestedHeaders = init?.headers;
      return new Response(JSON.stringify({
        web: {
          results: [
            { title: "First", url: "https://example.com/1", description: "one" },
            { title: "Second", url: "https://example.com/2", description: "two" },
            { title: "Ignored", url: "https://example.com/3", description: "three" },
          ],
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });

  assert.match(requestedUrl, /q=Sakura(?:\+|%20)coding(?:\+|%20)agent/u);
  assert.equal(new Headers(requestedHeaders).get("X-Subscription-Token"), "secret-key");
  assert.deepEqual(result.results, [
    { title: "First", url: "https://example.com/1", description: "one" },
    { title: "Second", url: "https://example.com/2", description: "two" },
  ]);
});

test("searchBrave retries a transient upstream failure", async () => {
  let attempts = 0;
  const result = await searchBrave("retry", {
    apiKey: "secret-key",
    maxRetries: 1,
    sleep: async () => undefined,
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) return new Response("temporary", { status: 503 });
      return new Response(JSON.stringify({ web: { results: [] } }), { status: 200 });
    },
  });

  assert.equal(attempts, 2);
  assert.deepEqual(result.results, []);
});

test("searchBrave rejects missing credentials before making a request", async () => {
  await assert.rejects(searchBrave("query", { apiKey: "" }), /SAKURA_BRAVE_SEARCH_API_KEY[\s\S]*https:\/\/brave\.com\/search\/api\//u);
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
