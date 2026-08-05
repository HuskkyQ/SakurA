import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { validateToolArguments } from "@earendil-works/pi-ai";
import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

import { ProjectMemoryStore } from "../src/memory/store.js";
import { registerProjectMemoryTools } from "../src/memory/tool.js";

const NOW = new Date("2026-08-04T00:00:00.000Z");

test("persists project memory with workspace-scoped metadata and private permissions", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-memory-"));
  const workspace = join(root, "workspace");
  const storeDir = join(root, "agent");

  try {
    await mkdir(workspace, { recursive: true });
    const store = new ProjectMemoryStore(storeDir);
    const saved = await store.save(workspace, {
      title: "分支约定",
      content: "所有代码修改都先进入 Sakura 开发分支。",
      tags: ["git", "workflow"],
      source: "user-confirmed",
      expiresAt: "2026-09-04T00:00:00.000Z",
    }, NOW);

    assert.match(saved.id, /^mem-/u);
    assert.equal("workspace" in saved, false);
    assert.deepEqual(await store.load(workspace), {
      version: 1,
      workspace: await realpath(workspace),
      workspaceKey: store.workspaceKey(await realpath(workspace)),
      updatedAt: NOW.toISOString(),
      entries: [saved],
    });
    const memoryPath = store.pathFor(await realpath(workspace));
    assert.equal((await stat(memoryPath)).mode & 0o777, 0o600);
    assert.equal((await stat(join(storeDir, "memory"))).mode & 0o777, 0o700);
    assert.match(await readFile(memoryPath, "utf8"), /Sakura/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("searches active project memory, filters expired entries, and reports status", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-memory-search-"));
  const workspace = join(root, "workspace");

  try {
    await mkdir(workspace, { recursive: true });
    const store = new ProjectMemoryStore(join(root, "agent"));
    await store.save(workspace, {
      title: "当前测试策略",
      content: "提交前运行 pnpm test 和 pnpm check。",
      tags: ["quality"],
    }, NOW);
    await store.save(workspace, {
      title: "旧测试策略",
      content: "旧版本只运行单元测试。",
      tags: ["legacy"],
      expiresAt: "2026-08-03T00:00:00.000Z",
    }, NOW);

    const results = await store.search(workspace, "测试", { tag: "quality", topK: 5 }, NOW);
    assert.equal(results.length, 1);
    assert.equal(results[0]?.title, "当前测试策略");
    assert.ok((results[0]?.score ?? 0) > 0);

    const status = await store.status(workspace, NOW);
    assert.equal(status.entryCount, 2);
    assert.equal(status.activeCount, 1);
    assert.equal(status.expiredCount, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("isolates memory by workspace and supports explicit deletion", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-memory-isolation-"));
  const workspaceA = join(root, "workspace-a");
  const workspaceB = join(root, "workspace-b");

  try {
    await mkdir(workspaceA, { recursive: true });
    await mkdir(workspaceB, { recursive: true });
    const store = new ProjectMemoryStore(join(root, "agent"));
    const entryA = await store.save(workspaceA, { title: "A 项目", content: "仅属于 A 项目。" }, NOW);
    await store.save(workspaceB, { title: "B 项目", content: "仅属于 B 项目。" }, NOW);

    assert.equal((await store.search(workspaceA, "项目", {}, NOW)).map((entry) => entry.id).includes(entryA.id), true);
    assert.equal((await store.search(workspaceA, "B 项目", {}, NOW)).length, 0);
    assert.equal(await store.delete(workspaceA, "mem-00000000-0000-4000-8000-000000000000", NOW), false);
    assert.equal(await store.delete(workspaceA, entryA.id, NOW), true);
    assert.equal((await store.search(workspaceA, "项目", {}, NOW)).length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects credential-shaped memory content before writing it", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-memory-secret-"));
  const workspace = join(root, "workspace");

  try {
    await mkdir(workspace, { recursive: true });
    const store = new ProjectMemoryStore(join(root, "agent"));
    await assert.rejects(
      store.save(workspace, {
        title: "本地配置",
        content: "OPENAI_API_KEY=real-secret-value",
      }, NOW),
      /敏感|credential|secret/i,
    );
    assert.equal((await store.status(workspace, NOW)).entryCount, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects tampered project memory records before returning them", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-memory-tamper-"));
  const workspace = join(root, "workspace");

  try {
    await mkdir(workspace, { recursive: true });
    const store = new ProjectMemoryStore(join(root, "agent"));
    await store.save(workspace, { title: "安全记录", content: "只允许声明的字段。" }, NOW);
    const memoryPath = store.pathFor(await realpath(workspace));
    const raw = JSON.parse(await readFile(memoryPath, "utf8")) as { entries: Array<Record<string, unknown>> };
    raw.entries[0]!.unexpected = "tampered";
    await writeFile(memoryPath, `${JSON.stringify(raw)}\n`);
    await assert.rejects(store.load(workspace), /无效|工作区/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("registers memory tools and requires confirmed durable writes", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-memory-tools-"));
  const workspace = join(root, "workspace");
  const registered = new Map<string, ToolDefinition>();
  const pi = {
    registerTool(tool: ToolDefinition) {
      registered.set(tool.name, tool);
    },
  };

  try {
    await mkdir(workspace, { recursive: true });
    registerProjectMemoryTools(pi as never, workspace, join(root, "agent"));
    assert.deepEqual([...registered.keys()].sort(), ["memory_delete", "memory_save", "memory_search", "memory_status"]);

    const saveTool = registered.get("memory_save")!;
    const invalidCall: ToolCall = {
      type: "toolCall",
      id: "memory-invalid",
      name: "memory_save",
      arguments: { title: "x", content: "y" },
    };
    assert.throws(() => validateToolArguments(saveTool as Tool, invalidCall), /validation/i);
    await assert.rejects(
      saveTool.execute("save", { title: "x", content: "y", confirmed: false }, undefined, undefined, {} as never),
      /confirmed|确认/i,
    );
    const saved = await saveTool.execute("save", { title: "x", content: "y", confirmed: true }, undefined, undefined, {} as never);
    assert.match(saved.content[0]?.type === "text" ? saved.content[0].text : "", /memory|记忆/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
