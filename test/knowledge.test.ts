import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  getWorkspaceKnowledgeStatus,
  indexWorkspaceKnowledge,
  loadWorkspaceKnowledge,
  searchWorkspaceKnowledge,
} from "../src/sakura/features/knowledge/index.js";

async function createKnowledgeFixture(prefix: string): Promise<{
  root: string;
  workspace: string;
  store: string;
}> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const workspace = join(root, "workspace");
  const store = join(root, "sakura-agent");
  await mkdir(join(workspace, "src"), { recursive: true });
  await mkdir(store, { recursive: true });
  return { root, workspace, store };
}

test("indexes safe project documents and returns line-addressable search results", async () => {
  const { root, workspace, store } = await createKnowledgeFixture("sakura-knowledge-");
  try {
    await writeFile(join(workspace, "README.md"), "# Sakura\n\n项目使用独立配置目录。\n");
    await writeFile(join(workspace, "src", "config.ts"), [
      "export const projectName = \"sakura\";",
      "export const configScope = \"独立配置目录\";",
      "export const authFile = \"auth.json\";",
    ].join("\n") + "\n");
    await writeFile(join(workspace, ".env"), "API_KEY=should-not-be-indexed\n");
    await writeFile(join(workspace, "auth.json"), JSON.stringify({ token: "should-not-be-indexed" }));
    await writeFile(join(workspace, "runtime-config.json"), JSON.stringify({ apiKey: "should-not-be-indexed" }));
    await mkdir(join(workspace, "node_modules", "hidden"), { recursive: true });
    await writeFile(join(workspace, "node_modules", "hidden", "index.ts"), "hidden dependency\n");
    await symlink(join(workspace, "src", "config.ts"), join(workspace, "linked-config.ts"));

    const indexed = await indexWorkspaceKnowledge(workspace, store);

    assert.equal(indexed.filesIndexed, 2);
    assert.equal(indexed.filesReused, 0);
    assert.equal(indexed.filesRemoved, 0);
    assert.ok(indexed.chunks >= 2);
    assert.match(indexed.indexPath, /knowledge/);

    const loaded = await loadWorkspaceKnowledge(workspace, store);
    assert.ok(loaded);
    assert.equal(loaded.workspace, await realpath(workspace));
    assert.equal(loaded.files.length, 2);
    assert.doesNotMatch(JSON.stringify(loaded), /should-not-be-indexed/);

    const search = await searchWorkspaceKnowledge(workspace, store, "auth.json 独立", { topK: 5 });
    assert.equal(search.indexed, true);
    assert.ok(search.results.length > 0);
    assert.equal(search.results[0]?.path, "src/config.ts");
    assert.equal(search.results[0]?.startLine, 1);
    assert.equal(search.results[0]?.endLine, 3);
    assert.match(search.results[0]?.excerpt ?? "", /独立配置目录/);
    assert.equal(search.updatedAt, loaded.updatedAt);
    assert.doesNotMatch(JSON.stringify(search.results), /should-not-be-indexed/);

    const status = await getWorkspaceKnowledgeStatus(workspace, store);
    assert.equal(status.indexed, true);
    assert.equal(status.indexPath, indexed.indexPath);
    assert.equal(status.fileCount, 2);
    assert.equal(status.chunkCount, indexed.chunks);
    assert.equal(status.updatedAt, loaded.updatedAt);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reuses unchanged file hashes and removes deleted documents", async () => {
  const { root, workspace, store } = await createKnowledgeFixture("sakura-knowledge-incremental-");
  try {
    const stablePath = join(workspace, "README.md");
    const changedPath = join(workspace, "src", "changed.ts");
    await writeFile(stablePath, "稳定文档内容\n");
    await writeFile(changedPath, "旧内容\n");
    const first = await indexWorkspaceKnowledge(workspace, store);
    assert.equal(first.filesIndexed, 2);

    await writeFile(changedPath, "新内容\n");
    await rm(stablePath);
    const second = await indexWorkspaceKnowledge(workspace, store);

    assert.equal(second.filesIndexed, 1);
    assert.equal(second.filesReused, 0);
    assert.equal(second.filesRemoved, 1);
    assert.equal((await loadWorkspaceKnowledge(workspace, store))?.files.length, 1);
    const removedSearch = await searchWorkspaceKnowledge(workspace, store, "稳定文档", { topK: 5 });
    assert.equal(removedSearch.results.length, 0);
    const changedSearch = await searchWorkspaceKnowledge(workspace, store, "新内容", { topK: 5 });
    assert.equal(changedSearch.results[0]?.path, "src/changed.ts");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("detects stale files and skips old chunks until the index is rebuilt", async () => {
  const { root, workspace, store } = await createKnowledgeFixture("sakura-knowledge-stale-");
  const changedPath = join(workspace, "src", "changed.ts");
  try {
    await writeFile(changedPath, "旧索引专用内容\n");
    await indexWorkspaceKnowledge(workspace, store);
    await writeFile(changedPath, "新实现已经替换旧内容\n");

    const stale = await searchWorkspaceKnowledge(workspace, store, "旧索引专用内容", { topK: 5 });
    assert.equal(stale.indexed, true);
    assert.equal(stale.needsReindex, true);
    assert.deepEqual(stale.stalePaths, ["src/changed.ts"]);
    assert.equal(stale.results.length, 0);
    assert.match(stale.message ?? "", /knowledge_index/u);
    const staleStatus = await getWorkspaceKnowledgeStatus(workspace, store);
    assert.equal(staleStatus.needsReindex, true);
    assert.deepEqual(staleStatus.stalePaths, ["src/changed.ts"]);

    await indexWorkspaceKnowledge(workspace, store);
    const fresh = await searchWorkspaceKnowledge(workspace, store, "新实现", { topK: 5 });
    assert.equal(fresh.needsReindex, false);
    assert.deepEqual(fresh.stalePaths, []);
    assert.equal(fresh.results[0]?.path, "src/changed.ts");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps knowledge indexes isolated by canonical workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-knowledge-isolation-"));
  const store = join(root, "sakura-agent");
  const workspaceA = join(root, "workspace-a");
  const workspaceB = join(root, "workspace-b");
  try {
    await mkdir(workspaceA, { recursive: true });
    await mkdir(workspaceB, { recursive: true });
    await writeFile(join(workspaceA, "README.md"), "只属于项目 A 的秘密词。\n");
    await writeFile(join(workspaceB, "README.md"), "只属于项目 B 的公开词。\n");
    await indexWorkspaceKnowledge(workspaceA, store);

    const searchB = await searchWorkspaceKnowledge(workspaceB, store, "秘密词", { topK: 5 });
    assert.equal(searchB.indexed, false);
    assert.equal(searchB.results.length, 0);
    assert.match(searchB.message ?? "", /先.*knowledge_index|未建立/u);
    assert.equal(await loadWorkspaceKnowledge(workspaceB, store), undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("limits search to a safe relative path prefix", async () => {
  const { root, workspace, store } = await createKnowledgeFixture("sakura-knowledge-scope-");
  try {
    await mkdir(join(workspace, "docs"), { recursive: true });
    await writeFile(join(workspace, "src", "runtime.ts"), "共享检索词只在源码目录。\n");
    await writeFile(join(workspace, "docs", "guide.md"), "共享检索词只在文档目录。\n");
    await indexWorkspaceKnowledge(workspace, store);

    const scoped = await searchWorkspaceKnowledge(workspace, store, "共享检索词", { pathPrefix: "src" });
    assert.equal(scoped.pathPrefix, "src");
    assert.deepEqual(scoped.results.map((result) => result.path), ["src/runtime.ts"]);

    await assert.rejects(
      searchWorkspaceKnowledge(workspace, store, "共享检索词", { pathPrefix: "../outside" }),
      /workspace|relative/u,
    );
    await assert.rejects(
      searchWorkspaceKnowledge(workspace, store, "共享检索词", { pathPrefix: "/tmp" }),
      /workspace|relative/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("persists the index with restrictive file permissions", async () => {
  const { root, workspace, store } = await createKnowledgeFixture("sakura-knowledge-permissions-");
  try {
    await writeFile(join(workspace, "README.md"), "可检索内容。\n");
    const indexed = await indexWorkspaceKnowledge(workspace, store);
    assert.equal((await stat(indexed.indexPath)).mode & 0o777, 0o600);
    assert.doesNotMatch(await readFile(indexed.indexPath, "utf8"), /API_KEY|token/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("builds incremental vectors and combines semantic results with keyword search", async () => {
  const { root, workspace, store } = await createKnowledgeFixture("sakura-knowledge-vector-");
  try {
    await mkdir(join(workspace, "docs"), { recursive: true });
    await writeFile(join(workspace, "docs", "auth.md"), "账户认证流程与会话续期。\n");
    await writeFile(join(workspace, "src", "cache.ts"), "缓存数据库连接池。\n");

    const calls: string[][] = [];
    const embedding = {
      model: "test/embedding",
      dimensions: 2,
      embed: async (texts: readonly string[]) => {
        calls.push([...texts]);
        return texts.map((text) => text.includes("账户") || text.includes("认证") ? [1, 0] : [0, 1]);
      },
    };

    const first = await indexWorkspaceKnowledge(workspace, store, { embedding });
    assert.equal(first.embedding.status, "ready");
    assert.equal(first.embedding.embeddedChunks, 2);
    assert.equal(calls.length, 1);

    const semantic = await searchWorkspaceKnowledge(workspace, store, "认证", { embedding, topK: 2 });
    assert.equal(semantic.retrieval, "hybrid");
    assert.equal(semantic.reranked, true);
    assert.equal(semantic.rerankStrategy, "local-mmr");
    assert.equal(semantic.results[0]?.rank, 1);
    assert.equal(semantic.results[0]?.path, "docs/auth.md");
    assert.ok((semantic.results[0]?.semanticScore ?? 0) > 0.9);

    const beforeReindexCalls = calls.length;
    const second = await indexWorkspaceKnowledge(workspace, store, { embedding });
    assert.equal(second.embedding.status, "ready");
    assert.equal(second.embedding.embeddedChunks, 0);
    assert.equal(second.embedding.reusedChunks, 2);
    assert.equal(calls.length, beforeReindexCalls);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("falls back to keyword retrieval when embedding fails", async () => {
  const { root, workspace, store } = await createKnowledgeFixture("sakura-knowledge-vector-fallback-");
  try {
    await writeFile(join(workspace, "README.md"), "关键词回退仍然可以找到这段文档。\n");
    const failingEmbedding = {
      model: "test/failing-embedding",
      embed: async () => {
        throw new Error("embedding provider unavailable");
      },
    };

    const indexed = await indexWorkspaceKnowledge(workspace, store, { embedding: failingEmbedding });
    assert.equal(indexed.embedding.status, "fallback");
    assert.equal(indexed.embedding.embeddedChunks, 0);

    const search = await searchWorkspaceKnowledge(workspace, store, "关键词", { embedding: failingEmbedding });
    assert.equal(search.retrieval, "keyword");
    assert.equal(search.embedding?.status, "fallback");
    assert.equal(search.results[0]?.path, "README.md");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects embedding vectors whose dimensions do not match", async () => {
  const { root, workspace, store } = await createKnowledgeFixture("sakura-knowledge-vector-dimension-");
  try {
    await writeFile(join(workspace, "README.md"), "维度校验内容。\n");
    const wrongDimensions = {
      model: "test/wrong-dimension",
      dimensions: 3,
      embed: async () => [[1, 0]],
    };

    const indexed = await indexWorkspaceKnowledge(workspace, store, { embedding: wrongDimensions });
    assert.equal(indexed.embedding.status, "fallback");
    assert.match(indexed.embedding.message ?? "", /dimension|维度/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
