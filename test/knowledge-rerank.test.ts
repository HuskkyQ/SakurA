import assert from "node:assert/strict";
import test from "node:test";

import { rerankKnowledgeResults } from "../src/sakura/features/knowledge/rerank.js";

test("local reranking prefers diverse sources over near-duplicate chunks", () => {
  const reranked = rerankKnowledgeResults([
    {
      path: "src/auth.ts",
      startLine: 1,
      endLine: 10,
      score: 1,
      excerpt: "账户认证流程会创建会话。",
    },
    {
      path: "src/auth.ts",
      startLine: 11,
      endLine: 20,
      score: 0.98,
      excerpt: "账户认证流程会创建会话，并继续处理令牌。",
    },
    {
      path: "docs/auth.md",
      startLine: 1,
      endLine: 8,
      score: 0.9,
      excerpt: "认证配置说明和故障排查步骤。",
    },
  ], "账户认证", { topK: 2 });

  assert.deepEqual(reranked.map((result) => result.path), ["src/auth.ts", "docs/auth.md"]);
  assert.deepEqual(reranked.map((result) => result.rank), [1, 2]);
  assert.ok((reranked[1]?.rerankScore ?? 0) > 0);
});

test("local reranking keeps enough results when every candidate comes from one source", () => {
  const reranked = rerankKnowledgeResults([
    { path: "README.md", startLine: 1, endLine: 2, score: 3, excerpt: "项目入口。" },
    { path: "README.md", startLine: 3, endLine: 4, score: 2, excerpt: "项目配置。" },
    { path: "README.md", startLine: 5, endLine: 6, score: 1, excerpt: "项目测试。" },
  ], "项目", { topK: 3 });

  assert.equal(reranked.length, 3);
  assert.deepEqual(reranked.map((result) => result.rank), [1, 2, 3]);
});
