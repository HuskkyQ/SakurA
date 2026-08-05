import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { validateToolArguments } from "@earendil-works/pi-ai";
import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

import { registerKnowledgeTools } from "../src/knowledge/tool.js";

test("registers safe knowledge index and search tools with source citations", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-knowledge-tools-"));
  const workspace = join(root, "workspace");
  const store = join(root, "agent");
  const registered = new Map<string, ToolDefinition>();
  const pi = {
    registerTool(tool: ToolDefinition) {
      registered.set(tool.name, tool);
    },
  };

  try {
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "README.md"), "Sakura 项目知识索引。\n");
    registerKnowledgeTools(pi as never, workspace, store);

    assert.deepEqual([...registered.keys()].sort(), ["knowledge_index", "knowledge_search", "knowledge_status"]);
    const indexTool = registered.get("knowledge_index")!;
    const searchTool = registered.get("knowledge_search")!;
    const statusTool = registered.get("knowledge_status")!;
    assert.equal(indexTool.executionMode, "sequential");
    assert.equal(searchTool.executionMode, "sequential");

    const invalidCall: ToolCall = {
      type: "toolCall",
      id: "invalid-search",
      name: "knowledge_search",
      arguments: { topK: 5 },
    };
    assert.throws(() => validateToolArguments(searchTool as Tool, invalidCall), /validation/i);

    const indexResult = await indexTool.execute("index", {}, undefined, undefined, {} as never);
    assert.equal(indexResult.content[0]?.type, "text");
    assert.match(indexResult.content[0]?.type === "text" ? indexResult.content[0].text : "", /filesIndexed/u);

    const searchResult = await searchTool.execute("search", { query: "项目知识", topK: 3 }, undefined, undefined, {} as never);
    assert.equal(searchResult.content[0]?.type, "text");
    assert.match(searchResult.content[0]?.type === "text" ? searchResult.content[0].text : "", /README\.md/u);
    assert.deepEqual((searchResult.details as { results: Array<{ path: string }> }).results[0]?.path, "README.md");

    const statusResult = await statusTool.execute("status", {}, undefined, undefined, {} as never);
    assert.equal(statusResult.content[0]?.type, "text");
    assert.match(statusResult.content[0]?.type === "text" ? statusResult.content[0].text : "", /updatedAt/u);
    assert.equal((statusResult.details as { fileCount: number }).fileCount, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("knowledge tools use a Sakura embedding resolver without requiring it when unconfigured", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-knowledge-tool-embedding-"));
  const workspace = join(root, "workspace");
  const store = join(root, "agent");
  const registered = new Map<string, ToolDefinition>();
  const pi = {
    registerTool(tool: ToolDefinition) {
      registered.set(tool.name, tool);
    },
  };

  try {
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "README.md"), "账户认证说明。\n");
    const embedding = {
      model: "test/embedding",
      dimensions: 2,
      embed: async () => [[1, 0]],
    };
    registerKnowledgeTools(pi as never, workspace, store, {
      resolveEmbedding: async () => embedding,
    });

    const context = {} as never;
    const indexResult = await registered.get("knowledge_index")!.execute("index", {}, undefined, undefined, context);
    assert.equal((indexResult.details as { embedding: { status: string } }).embedding.status, "ready");
    const searchResult = await registered.get("knowledge_search")!.execute("search", { query: "没有关键词的语义问题" }, undefined, undefined, context);
    assert.equal((searchResult.details as { retrieval: string }).retrieval, "hybrid");
    assert.equal((searchResult.details as { results: Array<{ path: string }> }).results[0]?.path, "README.md");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
