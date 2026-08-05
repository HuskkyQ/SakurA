import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { indexSakuraSessionHistory, readSakuraSessionHistory, renderSakuraSessionHistory, renderSakuraSessionTimeline } from "../src/session/history.js";
import { registerSessionReadTool, registerSessionSearchTool } from "../src/session/tool.js";

function sessionLine(type: string, value: Record<string, unknown>): string {
  return JSON.stringify({ type, ...value });
}

test("searches only current-workspace Sakura sessions and redacts excerpts", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-session-history-"));
  const workspace = join(root, "workspace");
  const otherWorkspace = join(root, "other");
  const sessions = join(root, "sessions");
  await mkdir(workspace, { recursive: true });
  await mkdir(otherWorkspace, { recursive: true });
  await mkdir(sessions, { recursive: true });
  await writeFile(join(sessions, "current.jsonl"), [
    sessionLine("session", { version: 3, id: "current", timestamp: "2026-08-05T01:00:00.000Z", cwd: workspace }),
    sessionLine("message", { id: "u1", parentId: null, timestamp: "2026-08-05T01:01:00.000Z", message: { role: "user", content: "请修复 Sakura 登录流程" } }),
    sessionLine("message", { id: "a1", parentId: "u1", timestamp: "2026-08-05T01:02:00.000Z", message: { role: "assistant", content: "已定位 token sk-this-is-a-secret" } }),
  ].join("\n") + "\n");
  await writeFile(join(sessions, "other.jsonl"), [
    sessionLine("session", { version: 3, id: "other", timestamp: "2026-08-05T02:00:00.000Z", cwd: otherWorkspace }),
    sessionLine("message", { id: "u2", parentId: null, timestamp: "2026-08-05T02:01:00.000Z", message: { role: "user", content: "Sakura 登录流程" } }),
  ].join("\n") + "\n");
  try {
    const result = await indexSakuraSessionHistory(workspace, sessions, { query: "登录", maxResults: 5 });
    assert.equal(result.status, "ready");
    assert.equal(result.results.length, 1);
    assert.equal(result.results[0]?.sessionId, "current");
    assert.match(result.results[0]?.excerpt ?? "", /登录/);
    assert.doesNotMatch(result.results[0]?.excerpt ?? "", /sk-this-is-a-secret/u);
    const renderedHistory = renderSakuraSessionHistory(result);
    assert.match(renderedHistory, /当前工作区会话：<workspace>/u);
    assert.doesNotMatch(renderedHistory, /\/Users\/|\/tmp\/|\/home\//u);
    const timeline = await readSakuraSessionHistory(workspace, sessions, "current", { maxMessages: 1 });
    assert.equal(timeline.status, "ready");
    assert.equal(timeline.messages.length, 1);
    assert.equal(timeline.messages[0]?.role, "user");
    const renderedTimeline = renderSakuraSessionTimeline(timeline);
    assert.doesNotMatch(renderedTimeline, /sk-this-is-a-secret/u);
    assert.doesNotMatch(renderedTimeline, /\/Users\/|\/tmp\/|\/home\//u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("bounds session scanning and skips symlinked or malformed files", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-session-history-"));
  const workspace = join(root, "workspace");
  const sessions = join(root, "sessions");
  const outside = join(root, "outside.jsonl");
  await mkdir(workspace, { recursive: true });
  await mkdir(sessions, { recursive: true });
  await writeFile(outside, "not a session\n");
  await symlink(outside, join(sessions, "linked.jsonl"));
  await writeFile(join(sessions, "broken.jsonl"), "{broken\n");
  try {
    const result = await indexSakuraSessionHistory(workspace, sessions, { query: "anything", maxSessions: 2 });
    assert.ok(["ready", "incomplete", "not_available"].includes(result.status));
    assert.equal(result.results.length, 0);
    assert.ok(result.warnings.length > 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("session_search is a read-only bounded tool", async () => {
  const registered = new Map<string, { execute: (...args: never[]) => Promise<{ content: Array<{ type: string; text?: string }>; details?: unknown }> }>();
  registerSessionSearchTool({
    registerTool(tool: { name: string; execute: (...args: never[]) => Promise<{ content: Array<{ type: string; text?: string }>; details?: unknown }> }) {
      registered.set(tool.name, tool);
    },
  } as never, "/workspace", "/sessions");
  registerSessionReadTool({
    registerTool(tool: { name: string; execute: (...args: never[]) => Promise<{ content: Array<{ type: string; text?: string }>; details?: unknown }> }) {
      registered.set(tool.name, tool);
    },
  } as never, "/workspace", "/sessions");
  const tool = registered.get("session_search");
  assert.ok(tool);
  const result = await tool.execute(undefined as never, { query: "Sakura" } as never);
  assert.match(result.content[0]?.text ?? "", /会话/);
  assert.equal((result.details as { status: string }).status, "not_available");
  const readTool = registered.get("session_read");
  assert.ok(readTool);
  const timeline = await readTool.execute(undefined as never, { sessionId: "missing" } as never);
  assert.match(timeline.content[0]?.text ?? "", /时间线/);
  assert.equal((timeline.details as { status: string }).status, "not_available");
});
