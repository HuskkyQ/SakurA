import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { UserMemoryStore } from "../src/memory/store.js";
import { registerUserMemoryTools } from "../src/memory/tool.js";

const NOW = new Date("2026-08-05T00:00:00.000Z");

test("persists user memory separately from project memory with private permissions", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-user-memory-"));
  const agentDir = join(root, "agent");

  try {
    await mkdir(agentDir, { recursive: true });
    const store = new UserMemoryStore(agentDir);
    const saved = await store.save({
      title: "回答偏好",
      content: "优先使用简洁的中文说明。",
      tags: ["language", "style"],
      source: "user-confirmed",
    }, NOW);

    assert.match(saved.id, /^umem-[0-9a-f-]{36}$/u);
    assert.equal((await stat(store.path())).mode & 0o777, 0o600);
    assert.equal((await stat(join(agentDir, "memory"))).mode & 0o777, 0o700);
    assert.deepEqual((await store.status(NOW)).entryCount, 1);
    assert.equal((await store.search("中文", {}, NOW))[0]?.id, saved.id);
    assert.doesNotMatch(await readFile(store.path(), "utf8"), /workspace/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("filters expired user memories and rejects tampered records", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-user-memory-tamper-"));

  try {
    const store = new UserMemoryStore(join(root, "agent"));
    await store.save({
      title: "当前偏好",
      content: "代码示例要带验证命令。",
      tags: ["quality"],
    }, NOW);
    await store.save({
      title: "旧偏好",
      content: "旧版本不再适用。",
      expiresAt: "2026-08-04T00:00:00.000Z",
    }, NOW);
    assert.equal((await store.search("偏好", {}, NOW)).length, 1);
    assert.equal((await store.status(NOW)).expiredCount, 1);

    const raw = JSON.parse(await readFile(store.path(), "utf8")) as { entries: Array<Record<string, unknown>> };
    raw.entries[0]!.unexpected = "tampered";
    await writeFile(store.path(), `${JSON.stringify(raw)}\n`);
    await assert.rejects(store.load(), /用户记忆文件无效/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("user memory tools expose read access and require explicit confirmation for writes", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-user-memory-tools-"));
  const registered = new Map<string, { execute: (...args: never[]) => Promise<{ content: Array<{ type: string; text?: string }>; details?: unknown }> }>();

  try {
    registerUserMemoryTools({
      registerTool(tool: { name: string; execute: (...args: never[]) => Promise<{ content: Array<{ type: string; text?: string }>; details?: unknown }> }) {
        registered.set(tool.name, tool);
      },
    } as never, join(root, "agent"));
    assert.deepEqual([...registered.keys()].sort(), ["user_memory_delete", "user_memory_save", "user_memory_search", "user_memory_status"]);
    const saveTool = registered.get("user_memory_save");
    assert.ok(saveTool);
    await assert.rejects(
      saveTool.execute(undefined as never, { title: "x", content: "y", confirmed: false } as never),
      /confirmed|确认/u,
    );
    const saved = await saveTool.execute(undefined as never, { title: "x", content: "y", confirmed: true } as never);
    assert.match(saved.content[0]?.text ?? "", /用户记忆/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
