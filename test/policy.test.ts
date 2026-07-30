import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createWriteToolDefinition, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";

import { createSakuraExtension, isWithinWorkspace } from "../src/workflow/extension.js";
import { decideToolCall } from "../src/workflow/policy.js";

test("edit, write, bash, and unknown tools are blocked before requirement confirmation", () => {
  for (const stage of ["intake", "awaiting_requirements_confirmation", "blocked", "completed"] as const) {
    assert.equal(decideToolCall(stage, "edit", {}).allowed, false);
    assert.equal(decideToolCall(stage, "write", {}).allowed, false);
    assert.equal(decideToolCall(stage, "bash", { command: "pnpm test" }).allowed, false);
    assert.equal(decideToolCall(stage, "untrusted_writer", {}).allowed, false);
  }
});

test("read-only project tools remain available before confirmation", () => {
  for (const toolName of ["read", "grep", "find", "ls", "inspect_project", "submit_requirements"]) {
    assert.equal(decideToolCall("intake", toolName, {}).allowed, true);
  }
});

test("confirmed requirements permit normal mutation tools", () => {
  for (const toolName of ["edit", "write"]) {
    assert.equal(decideToolCall("implementing", toolName, {}).allowed, true);
  }
  assert.equal(decideToolCall("implementing", "bash", { command: "pnpm test" }).allowed, true);
});

test("all Git and ambiguous shell syntax are blocked after confirmation", () => {
  for (const command of ["git status --short", "git.exe commit", "C:/Git/bin/git.exe push", "pnpm test&git commit", "g''it commit", "git fsck --lost-found", "git -c core.fsmonitor=x status", "echo $HOME", "pnpm test > output", "pnpm *"]) {
    assert.equal(decideToolCall("implementing", "bash", { command }).allowed, false, command);
  }
  assert.equal(decideToolCall("implementing", "bash", { command: "pnpm check && pnpm build" }).allowed, true);
});

test("dangerous shell commands and every Git write are blocked through chains and prefixes", () => {
  for (const command of [
    "sudo pnpm test",
    "printf ok; RM -rf build",
    "git reset --hard",
    "git clean -fd",
    "GIT_EDITOR=true git commit -am bypass",
    "command git push origin main",
    "env FOO=1 git add src/a.ts",
    "pnpm test && git switch main",
    "pnpm test\ngit restore src/a.ts",
    "git push --force origin main",
    "git branch -D old",
    "git -C . commit -am bypass",
    "git -c core.hooksPath=/dev/null commit -am bypass",
    "git mv old.ts new.ts",
    "git notes add -m note",
    "git replace abc def",
    "git config user.name bypass",
  ]) {
    const decision = decideToolCall("implementing", "bash", { command });
    assert.equal(decision.allowed, false, command);
  }
  assert.match(
    decideToolCall("implementing", "bash", { command: "git commit -am bypass" }).reason ?? "",
    /Git calls or ambiguous shell syntax/,
  );
});

test("extension rejects external and symlink-escaping paths but permits new internal write targets", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-policy-workspace-"));
  const outside = await mkdtemp(join(tmpdir(), "sakura-policy-outside-"));
  await mkdir(join(workspace, "src"));
  await mkdir(join(workspace, "..safe"));
  await writeFile(join(workspace, "src", "safe.ts"), "export {};\n");
  await symlink(outside, join(workspace, "escape"));

  try {
    const harness = createExtensionHarness(workspace);
    const toolCall = harness.handlers.get("tool_call") as ((event: { toolName: string; input: Record<string, unknown> }) => Promise<{ block?: boolean; reason?: string } | undefined>);
    assert.ok(toolCall);

    for (const [toolName, input] of [
      ["read", { path: join(outside, "secret.txt") }],
      ["read", { path: "../outside/secret.txt" }],
      ["read", { path: "escape/secret.txt" }],
    ] as const) {
      const result = await toolCall!({ toolName, input });
      assert.equal(result?.block, true);
      assert.match(result?.reason ?? "", /workspace/i);
    }

    const allowed = await toolCall!({ toolName: "write", input: { path: "src/new-file.ts", content: "" } });
    assert.equal(allowed, undefined);
    assert.equal(await toolCall!({ toolName: "write", input: { path: "..safe/new-file.ts", content: "" } }), undefined);
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("extension registers Sakura tools, preserves confirmation images, and records successful changes", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-policy-extension-"));
  const changedFiles: string[] = [];
  const images = [{ type: "image", data: "image-data", mimeType: "image/png" }];
  const harness = createExtensionHarnessWithCoordinator(workspace, {
    confirm: async () => ({ confirmedIds: ["FEATURE-1"], completed: true }),
    recordChangedFile: async (path: string) => { changedFiles.push(path); },
  });

  try {
    assert.deepEqual(harness.tools.sort(), ["inspect_project", "submit_requirements"]);
    assert.deepEqual(harness.commands, ["sakura-status"]);

    const input = harness.handlers.get("input") as ((event: { text: string; images?: typeof images; source: "interactive" | "rpc" | "extension" }) => Promise<{ action: string; images?: typeof images }>);
    assert.deepEqual(await input({ text: "确认 FEATURE-1", images, source: "interactive" }), {
      action: "transform",
      text: "确认 FEATURE-1\n\n[Sakura 已确认全部需求，可以开始修改代码。]",
      images,
    });

    const result = harness.handlers.get("tool_result") as ((event: { toolName: string; isError: boolean; input: Record<string, unknown> }) => Promise<void>);
    await result({ toolName: "write", isError: false, input: { path: "src/new.ts" } });
    await result({ toolName: "edit", isError: true, input: { path: "src/failed.ts" } });
    assert.deepEqual(changedFiles, ["src/new.ts"]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("extension-originated confirmation is handled without changing workflow state", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-policy-origin-"));
  let confirmations = 0;
  const harness = createExtensionHarnessWithCoordinator(workspace, {
    confirm: async () => {
      confirmations += 1;
      return { confirmedIds: ["FEATURE-1"], completed: true };
    },
  });

  try {
    const input = harness.handlers.get("input") as ((event: { text: string; source: "interactive" | "rpc" | "extension" }) => Promise<{ action: string }>);
    assert.deepEqual(await input({ text: "全部确认", source: "extension" }), { action: "handled" });
    assert.equal(confirmations, 0);
    assert.equal((await input({ text: "全部确认", source: "rpc" })).action, "transform");
    assert.equal(confirmations, 1);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("workspace containment accepts dot-prefixed descendants without accepting siblings", () => {
  assert.equal(isWithinWorkspace("/workspace", "/workspace/..safe/file.ts"), true);
  assert.equal(isWithinWorkspace("/workspace", "/workspace-copy/file.ts"), false);
  assert.equal(isWithinWorkspace("/workspace", "/elsewhere/file.ts"), false);
});

test("workspace aliases permit absolute internal paths and record normalized changes", { skip: process.platform === "win32" }, async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-policy-real-workspace-"));
  const alias = `${workspace}-alias`;
  const changedFiles: string[] = [];
  await mkdir(join(workspace, "src"));
  await writeFile(join(workspace, "src", "existing.ts"), "export {};\n");
  await symlink(workspace, alias);

  try {
    const harness = createExtensionHarnessWithCoordinator(alias, {
      recordChangedFile: async (path: string) => { changedFiles.push(path); },
    });
    const toolCall = harness.handlers.get("tool_call") as ((event: { toolName: string; input: Record<string, unknown> }) => Promise<{ block?: boolean; reason?: string } | undefined>);
    const toolResult = harness.handlers.get("tool_result") as ((event: { toolName: string; isError: boolean; input: Record<string, unknown> }) => Promise<void>);

    assert.equal(await toolCall({ toolName: "read", input: { path: join(alias, "src", "existing.ts") } }), undefined);
    const newFile = join(alias, "src", "new.ts");
    assert.equal(await toolCall({ toolName: "write", input: { path: newFile, content: "" } }), undefined);
    await toolResult({ toolName: "write", isError: false, input: { path: newFile } });
    assert.deepEqual(changedFiles, ["src/new.ts"]);
  } finally {
    await rm(alias, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});

test("Pi path normalization is guarded and internal paths are rewritten before real write execution", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-policy-pi-workspace-"));
  const outside = await mkdtemp(join(tmpdir(), "sakura-policy-pi-outside-"));
  const harness = createExtensionHarness(workspace);
  const toolCall = harness.handlers.get("tool_call") as ((event: { toolName: string; input: Record<string, unknown> }) => Promise<{ block?: boolean } | undefined>);
  const write = createWriteToolDefinition(workspace);
  try {
    for (const path of [`@${join(outside, "at.ts")}`, "~/outside.ts", `file://${join(outside, "url.ts")}`, `@${join(outside, "unicode\u00a0space.ts")}`]) {
      assert.equal((await toolCall({ toolName: "write", input: { path, content: "outside" } }))?.block, true, path);
    }
    const event = { toolName: "write", input: { path: `@${join(workspace, "internal.ts")}`, content: "inside" } };
    assert.equal(await toolCall(event), undefined);
    assert.equal(event.input.path, join(await realpath(workspace), "internal.ts"));
    await write.execute("test", event.input as { path: string; content: string }, undefined, undefined, undefined as never);
    assert.equal(await readFile(join(workspace, "internal.ts"), "utf8"), "inside");
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

function createExtensionHarness(workspace: string): {
  handlers: Map<string, unknown>;
  tools: string[];
  commands: string[];
} {
  return createExtensionHarnessWithCoordinator(workspace, {});
}

function createExtensionHarnessWithCoordinator(
  workspace: string,
  coordinatorOverrides: { confirm?: () => Promise<{ confirmedIds: string[]; completed: boolean }>; recordChangedFile?: (path: string) => Promise<void> },
): { handlers: Map<string, unknown>; tools: string[]; commands: string[] } {
  const handlers = new Map<string, unknown>();
  const tools: string[] = [];
  const commands: string[] = [];
  const pi = {
    registerTool(tool: ToolDefinition) { tools.push(tool.name); },
    registerCommand(name: string) { commands.push(name); },
    on(event: string, handler: unknown) {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI;
  createSakuraExtension(workspace, {
    snapshot: { stage: "implementing" },
    ...coordinatorOverrides,
  } as never)(pi);
  return { handlers, tools, commands };
}
