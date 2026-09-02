import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createConfiguredKnowledgeEmbeddingProvider,
  createOpenAICompatibleEmbeddingProvider,
  loadKnowledgeEmbeddingConfig,
} from "../src/sakura/features/knowledge/embedding.js";

test("loads the Sakura-owned knowledge embedding configuration", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-knowledge-config-"));
  try {
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "knowledge.json"), JSON.stringify({
      embedding: {
        provider: "openai",
        model: "text-embedding-3-small",
        dimensions: 3,
        batchSize: 4,
      },
    }));

    assert.deepEqual(await loadKnowledgeEmbeddingConfig(root), {
      provider: "openai",
      model: "text-embedding-3-small",
      dimensions: 3,
      batchSize: 4,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("returns no provider when the Sakura embedding config is absent", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-knowledge-config-empty-"));
  try {
    assert.equal(await loadKnowledgeEmbeddingConfig(root), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolves the embedding model and credentials from Sakura's isolated provider catalog", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-knowledge-config-provider-"));
  const requests: RequestInit[] = [];
  try {
    await writeFile(join(root, "knowledge.json"), JSON.stringify({
      embedding: { provider: "sakura-provider", model: "embedding-model", dimensions: 2 },
    }));
    const model = {
      provider: "sakura-provider",
      id: "embedding-model",
      baseUrl: "https://embedding.example.test/v1",
      headers: { "X-Model": "configured" },
    };
    const provider = await createConfiguredKnowledgeEmbeddingProvider(root, {
      find: () => model,
      getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "sakura-key", headers: { "X-Auth": "resolved" } }),
    }, {
      fetchImpl: async (_input, init) => {
        requests.push(init ?? {});
        return new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }), { status: 200 });
      },
    });

    assert.ok(provider);
    await provider.embed(["text"]);
    assert.equal(new Headers(requests[0]?.headers).get("x-model"), "configured");
    assert.equal(new Headers(requests[0]?.headers).get("x-auth"), "resolved");
    assert.equal(new Headers(requests[0]?.headers).get("authorization"), "Bearer sakura-key");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sends OpenAI-compatible embedding batches and preserves response order", async () => {
  const requests: Array<{ url: string; body: unknown; headers: Headers }> = [];
  const provider = createOpenAICompatibleEmbeddingProvider({
    model: "text-embedding-3-small",
    baseUrl: "https://embedding.example.test/v1",
    apiKey: "test-key",
    dimensions: 2,
    fetchImpl: async (input, init) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      requests.push({ url: String(input), body, headers });
      return new Response(JSON.stringify({
        data: [
          { index: 1, embedding: [0, 1] },
          { index: 0, embedding: [1, 0] },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });

  assert.deepEqual(await provider.embed(["first", "second"]), [[1, 0], [0, 1]]);
  assert.equal(requests[0]?.url, "https://embedding.example.test/v1/embeddings");
  assert.deepEqual(requests[0]?.body, { model: "text-embedding-3-small", input: ["first", "second"], dimensions: 2 });
  assert.equal(requests[0]?.headers.get("authorization"), "Bearer test-key");
});

test("rejects malformed embedding responses before they enter the knowledge index", async () => {
  const provider = createOpenAICompatibleEmbeddingProvider({
    model: "text-embedding-3-small",
    baseUrl: "https://embedding.example.test/v1",
    dimensions: 2,
    fetchImpl: async () => new Response(JSON.stringify({ data: [{ index: 0, embedding: [1] }] }), { status: 200 }),
  });

  await assert.rejects(provider.embed(["one"]), /dimension|维度/u);
});
