import assert from "node:assert/strict";
import test from "node:test";

import { fetchUrl, searchBrave } from "../src/network/client.js";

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
  await assert.rejects(searchBrave("query", { apiKey: "" }), /SAKURA_BRAVE_SEARCH_API_KEY/u);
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
