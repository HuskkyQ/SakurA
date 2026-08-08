import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createExtensionRuntime,
  createWriteToolDefinition,
  ExtensionRunner,
  type Extension,
  type ExtensionAPI,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import { TaskCoordinator } from "../src/sakura/workflow/coordinator.js";
import { GitPreparationError, type GitPreparationResult, type GitWorkspaceService } from "../src/sakura/features/git/service.js";
import { createSakuraExtension, isWithinWorkspace } from "../src/pi/compatibility.js";
import { decideToolCall } from "../src/sakura/workflow/policy.js";
import { sanitizeText, TaskStore } from "../src/sakura/workflow/task-store.js";
import type { GitPreparationState, RequirementDraft, TaskPlan, TaskState } from "../src/sakura/workflow/types.js";

class FailingTaskStore extends TaskStore {
  failSaves = false;

  override async save(state: TaskState, expectedState: TaskState | undefined): Promise<void> {
    if (this.failSaves) throw new Error("storage unavailable");
    await super.save(state, expectedState);
  }
}

const completeDraft: RequirementDraft = {
  summary: "Implement the confirmed change.",
  source: "text",
  items: [{
    id: "BUG-1",
    kind: "bug",
    title: "Fix the requested behavior.",
    scope: ["src"],
    acceptanceCriteria: ["The change is implemented."],
  }],
  questions: [],
};

const completePlan: TaskPlan = {
  version: 1,
  requirementRevision: 1,
  items: [{
    id: "implement",
    title: "Implement the confirmed change.",
    requirementIds: ["BUG-1"],
    dependsOn: [],
    status: "pending",
  }],
  updatedAt: "2026-08-02T00:00:00.000Z",
};

const preparedGitResult = (workspace: string): GitPreparationResult => ({
  repositoryRoot: workspace,
  remoteName: "origin",
  remoteUrl: "https://example.test/sakura.git",
  defaultBranch: "main",
  developmentBranch: "sakura/feat/test-task",
  previousDefaultCommit: "0123456789012345678901234567890123456789",
  syncedCommit: "0123456789012345678901234567890123456789",
  currentBranch: "sakura/feat/test-task",
  preparedAt: "2026-08-02T00:00:00.000Z",
});

async function allowCoordinatorMutations(coordinator: TaskCoordinator): Promise<void> {
  await coordinator.beginGitPreparation();
  await coordinator.completeGitPreparation(preparedGitResult(coordinator.snapshot.workspace));
}

test("edit, write, bash, and unknown tools are blocked before requirement confirmation", () => {
  for (const stage of ["intake", "awaiting_requirements_confirmation", "blocked", "completed"] as const) {
    assert.equal(decideToolCall(stage, "edit", {}).allowed, false);
    assert.equal(decideToolCall(stage, "write", {}).allowed, false);
    assert.equal(decideToolCall(stage, "bash", { command: "pnpm test" }).allowed, false);
    assert.equal(decideToolCall(stage, "untrusted_writer", {}).allowed, false);
  }
});

test("task plan tools require confirmed requirements while read-only tools remain open", () => {
  for (const stage of ["intake", "awaiting_requirements_confirmation", "blocked", "completed"] as const) {
    assert.equal(decideToolCall(stage, "submit_plan", {}).allowed, false);
    assert.equal(decideToolCall(stage, "update_plan", {}).allowed, false);
  }
  assert.equal(decideToolCall("implementing", "submit_plan", {}).allowed, true);
  assert.equal(decideToolCall("implementing", "update_plan", {}).allowed, true);
  assert.equal(decideToolCall("implementing", "suggest_plan", {}).allowed, true);
  assert.equal(decideToolCall("intake", "suggest_plan", {}).allowed, false);
});

test("project memory writes require an explicit confirmation flag while reads remain available", () => {
  assert.equal(decideToolCall("intake", "memory_status", {}).allowed, true);
  assert.equal(decideToolCall("intake", "memory_search", { query: "约定" }).allowed, true);
  assert.equal(decideToolCall("intake", "memory_save", { title: "x", content: "y" }).allowed, false);
  assert.match(
    decideToolCall("intake", "memory_save", { title: "x", content: "y" }).reason ?? "",
    /确认/u,
  );
  assert.equal(decideToolCall("intake", "memory_save", { title: "x", content: "y", confirmed: true }).allowed, true);
  assert.equal(decideToolCall("completed", "memory_delete", { id: "mem-1", confirmed: true }).allowed, true);
});

test("user memory writes require an explicit confirmation flag while reads remain available", () => {
  assert.equal(decideToolCall("intake", "user_memory_status", {}).allowed, true);
  assert.equal(decideToolCall("intake", "user_memory_search", { query: "偏好" }).allowed, true);
  assert.equal(decideToolCall("intake", "user_memory_save", { title: "x", content: "y" }).allowed, false);
  assert.match(decideToolCall("intake", "user_memory_save", { title: "x", content: "y" }).reason ?? "", /确认/u);
  assert.equal(decideToolCall("intake", "user_memory_save", { title: "x", content: "y", confirmed: true }).allowed, true);
  assert.equal(decideToolCall("completed", "user_memory_delete", { id: "umem-1", confirmed: true }).allowed, true);
});

test("mutation tools require a submitted task plan after requirements are confirmed", () => {
  assert.equal(decideToolCall("implementing", "edit", {}, false).allowed, false);
  assert.equal(decideToolCall("implementing", "write", {}, false).allowed, false);
  assert.equal(decideToolCall("implementing", "bash", { command: "pnpm test" }, false).allowed, false);
  assert.equal(decideToolCall("implementing", "edit", {}, true, "not_required", "prepared").allowed, true);
  assert.equal(decideToolCall("implementing", "bash", { command: "pnpm test" }, true, "not_required", "prepared").allowed, true);
  assert.equal(decideToolCall("implementing", "run_checks", {}, false).allowed, false);
  assert.equal(decideToolCall("implementing", "run_checks", {}, true).allowed, true);
  assert.equal(decideToolCall("intake", "run_checks", {}, true).allowed, false);
});

test("Review findings require explicit approval before mutation while review tools remain available", () => {
  assert.equal(decideToolCall("implementing", "edit", {}, true, "required").allowed, false);
  assert.match(
    decideToolCall("implementing", "edit", {}, true, "required").reason ?? "",
    /Review.*confirmation|approval/i,
  );
  assert.equal(decideToolCall("implementing", "bash", { command: "pnpm check" }, true, "required").allowed, false);
  assert.equal(decideToolCall("implementing", "review_changes", {}, true, "required").allowed, true);
  assert.equal(decideToolCall("implementing", "run_checks", {}, true, "required").allowed, true);
  assert.equal(decideToolCall("implementing", "submit_review", {}, true, "required").allowed, true);
});

test("allows Git preparation only after the plan and blocks code mutation before preparation", () => {
  assert.equal(decideToolCall("implementing", "prepare_git_workspace", {}, true, "not_required", "not_prepared").allowed, true);
  assert.equal(decideToolCall("implementing", "edit", { path: "src/a.ts" }, true, "not_required", "not_prepared").allowed, false);
  assert.match(
    decideToolCall("implementing", "edit", { path: "src/a.ts" }, true, "not_required", "not_prepared").reason ?? "",
    /Git.*prepared|development branch/i,
  );
  assert.equal(decideToolCall("implementing", "prepare_git_workspace", {}, true, "required", "not_prepared").allowed, false);
  assert.equal(decideToolCall("intake", "prepare_git_workspace", {}, false).allowed, false);
  assert.equal(decideToolCall("implementing", "edit", {}, true, "not_required", "prepared").allowed, true);
});

test("allows Git delivery tools only at their persisted lifecycle stage", () => {
  assert.equal(decideToolCall("intake", "git_status", {}).allowed, true);
  assert.equal(decideToolCall("implementing", "git_commit", {}, true, "not_required", "prepared", "ready").allowed, true);
  assert.equal(decideToolCall("implementing", "git_push", {}, true, "not_required", "prepared", "committed").allowed, true);
  assert.equal(decideToolCall("implementing", "git_create_pr", {}, true, "not_required", "prepared", "pushed").allowed, true);
  assert.equal(decideToolCall("implementing", "git_merge_pr", {}, true, "not_required", "prepared", "pr_open").allowed, true);
  assert.equal(decideToolCall("implementing", "git_rollback", {}, true, "not_required", "prepared", "merged").allowed, true);
  assert.equal(decideToolCall("implementing", "git_push", {}, true, "not_required", "prepared", "ready").allowed, false);
  assert.equal(decideToolCall("implementing", "git_merge_pr", {}, true, "not_required", "prepared", "pushed").allowed, false);
  assert.equal(decideToolCall("implementing", "git_commit", {}, true, "required", "prepared", "ready").allowed, false);
  assert.equal(decideToolCall("implementing", "git_commit", {}, true, "not_required", "prepared", "ready", true).allowed, false);
});

test("extension turns the explicit Review approval input into a workflow approval", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-policy-review-approval-"));
  let approvals = 0;
  const harness = createExtensionHarnessWithCoordinator(workspace, {
    approveReview: async () => { approvals += 1; },
    snapshot: { stage: "implementing", plan: {}, quality: { approval: "required" } },
  });

  try {
    const input = harness.handlers.get("input") as ((event: { text: string; source: "interactive" | "rpc" | "extension" }) => Promise<{ action: string; text?: string }>);
    const result = await input({ text: "确认修复", source: "interactive" });
    assert.equal(result.action, "transform");
    assert.match(result.text ?? "", /已确认 Review 修复/);
    assert.equal(approvals, 1);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("extension turns each Git delivery confirmation into a persisted approval", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-policy-git-approval-"));
  const approved: string[] = [];
  const harness = createExtensionHarnessWithCoordinator(workspace, {
    approveGitDelivery: async (operation: string) => { approved.push(operation); },
  });

  try {
    const input = harness.handlers.get("input") as ((event: { text: string; source: "interactive" | "rpc" | "extension" }) => Promise<{ action: string; text?: string }>);
    for (const [text, operation] of [["确认提交", "commit"], ["确认推送", "push"], ["确认创建 PR", "create_pr"], ["确认合并", "merge"], ["确认回滚", "rollback"]] as const) {
      const result = await input({ text, source: "interactive" });
      assert.equal(result.action, "transform");
      assert.match(result.text ?? "", /已确认 Git/u);
      assert.equal(approved.at(-1), operation);
    }
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("extension blocks source mutations when the implementing state has no task plan", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-policy-plan-gate-"));
  const harness = createExtensionHarnessWithCoordinator(workspace, {
    snapshot: { stage: "implementing" },
  });

  try {
    const toolCall = harness.handlers.get("tool_call") as ((event: {
      toolCallId: string;
      toolName: string;
      input: Record<string, unknown>;
    }) => Promise<{ block?: boolean; reason?: string } | undefined>);
    const result = await toolCall({
      toolCallId: "write-without-plan",
      toolName: "write",
      input: { path: "src/a.ts", content: "" },
    });
    assert.equal(result?.block, true);
    assert.match(result?.reason ?? "", /task plan/i);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("read-only project tools remain available before confirmation", () => {
  for (const toolName of ["read", "grep", "find", "ls", "inspect_project", "inspect_symbols", "knowledge_index", "knowledge_search", "knowledge_status", "memory_search", "memory_status", "user_memory_search", "user_memory_status", "session_search", "session_read", "submit_requirements", "web_search", "fetch_url", "review_changes", "trace_requirements", "task_readiness"]) {
    assert.equal(decideToolCall("intake", toolName, {}).allowed, true);
  }
});

test("confirmed requirements permit normal mutation tools", () => {
  for (const toolName of ["edit", "write"]) {
    assert.equal(decideToolCall("implementing", toolName, {}, true, "not_required", "prepared").allowed, true);
  }
  assert.equal(decideToolCall("implementing", "bash", { command: "pnpm test" }, true, "not_required", "prepared").allowed, true);
});

test("all Git and ambiguous shell syntax are blocked after confirmation", () => {
  for (const command of [
    "git status --short",
    "git.exe commit",
    "C:/Git/bin/git.exe push",
    "git-commit -am bypass",
    "/usr/lib/git-core/git-add src/a.ts",
    "C:/Git/bin/git-checkout.exe main",
    "pnpm test&git commit",
    "g''it commit",
    "git fsck --lost-found",
    "git -c core.fsmonitor=x status",
    "echo $HOME",
    "pnpm test > output",
    "pnpm *",
  ]) {
    assert.equal(decideToolCall("implementing", "bash", { command }).allowed, false, command);
  }
  assert.equal(decideToolCall("implementing", "bash", { command: "pnpm check && pnpm build" }, true, "not_required", "prepared").allowed, true);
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
    "env -S git status",
    "env --split-string git status",
    "env --split-string=git status",
    "env -S -- /usr/bin/git status",
    "/usr/bin/env -S /usr/bin/git status",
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
    "npx --yes git-commit -am bypass",
    "pnpm exec git-add src/a.ts",
    "pnpm dlx git-checkout main",
    "npm exec -- git-add src/a.ts",
    "xargs -n 1 git-commit",
    "nice git status",
    "nice -n 5 -- git status",
    "nohup -- git-add src/a.ts",
    "time -p -- git-checkout main",
    "exec -- git status",
    "xcrun git status",
    "xcrun --sdk macosx git status",
    "xcrun -toolchain default --run /usr/bin/git status",
    "xcrun --find git",
  ]) {
    const decision = decideToolCall("implementing", "bash", { command });
    assert.equal(decision.allowed, false, command);
  }
  assert.match(
    decideToolCall("implementing", "bash", { command: "git commit -am bypass" }).reason ?? "",
    /Git calls or ambiguous shell syntax/,
  );
});

test("Git-like ordinary arguments are allowed when they are not executable positions", () => {
  for (const command of [
    "pnpm test git-hooks",
    "echo git-add",
    "rg git-checkout docs",
    "pnpm exec prettier git-hooks",
    "env DOC_NAME=git-commit pnpm test",
    "echo git push --force",
    "printf git clean -fd",
    "command -v git",
    "command -V git",
    "xcrun --find clang",
    "xcrun --sdk macosx swift --version",
  ]) {
    assert.equal(decideToolCall("implementing", "bash", { command }, true, "not_required", "prepared").allowed, true, command);
  }
});

test("secret redaction preserves JSON and leaves demo database credentials unchanged", () => {
  const bearerJson = "{\"authorization\":\"Bearer bearer-secret-12345\",\"ok\":true}";
  const sanitizedJson = sanitizeText(bearerJson);
  assert.equal(sanitizedJson, "{\"authorization\":\"Bearer [REDACTED]\",\"ok\":true}");
  assert.deepEqual(JSON.parse(sanitizedJson), {
    authorization: "Bearer [REDACTED]",
    ok: true,
  });

  assert.equal(
    sanitizeText("DATABASE_URL=postgresql://app:database-secret-12345@localhost:5432/app"),
    "DATABASE_URL=postgresql://app:[REDACTED]@localhost:5432/app",
  );
  for (const value of [
    "DATABASE_URL=postgresql://app:supersafepassword@localhost:5432/app",
    "DATABASE_URL=postgresql://app:correct-horse-battery-staple@localhost:5432/app",
  ]) {
    assert.equal(
      sanitizeText(value),
      "DATABASE_URL=postgresql://app:[REDACTED]@localhost:5432/app",
    );
  }
  for (const value of [
    "DATABASE_URL=postgresql://app:demo@localhost:5432/app",
    "DATABASE_URL=postgresql://app:<placeholder>@localhost:5432/app",
  ]) {
    assert.equal(sanitizeText(value), value);
  }
});

test("explicit credential fields redact low-entropy secrets but preserve explicit placeholders", () => {
  const sanitized = sanitizeText([
    "OPENAI_API_KEY=alphabeticsecret",
    "PASSWORD='correct horse battery staple'",
    "Authorization: Bearer alphabetictoken",
    "OPENAI_API_KEY=<placeholder>",
    "PASSWORD=YOUR_PASSWORD",
    "ACCESS_TOKEN=${ACCESS_TOKEN}",
    "token: string",
    "Authorization: Bearer demo",
  ].join("\n"));

  for (const secret of ["alphabeticsecret", "correct horse battery staple", "alphabetictoken"]) {
    assert.doesNotMatch(sanitized, new RegExp(secret));
  }
  for (const placeholder of [
    "OPENAI_API_KEY=<placeholder>",
    "PASSWORD=YOUR_PASSWORD",
    "ACCESS_TOKEN=${ACCESS_TOKEN}",
    "token: string",
    "Authorization: Bearer demo",
  ]) {
    assert.match(sanitized, new RegExp(placeholder.replace(/[${}]/gu, "\\$&")));
  }
});

test("unquoted password phrases are redacted without leaking trailing words", () => {
  assert.equal(
    sanitizeText("PASSWORD=correct horse battery staple"),
    "PASSWORD=[REDACTED]",
  );
});

test("ordinary sensitive fields remain strictly redacted outside URLs", () => {
  for (const [value, expected] of [
    ["TOKEN=secret", "TOKEN=[REDACTED]"],
    ["prefix/TOKEN=secret", "prefix/TOKEN=[REDACTED]"],
    ["/tmp/PASSWORD=secret", "/tmp/PASSWORD=[REDACTED]"],
  ] as const) {
    assert.equal(sanitizeText(value), expected, value);
  }
});

test("absolute local paths are redacted while web URLs remain usable", () => {
  for (const [value, expected] of [
    [
      "打开 /Users/tester/ai-tasks/pi-agent/sakura/src/main.ts",
      "打开 [PATH REDACTED]",
    ],
    [
      "错误发生在 /home/sevan/projects/sakura/src/main.ts",
      "错误发生在 [PATH REDACTED]",
    ],
    [
      "Windows 路径 C:\\Users\\sevan\\projects\\sakura\\src\\main.ts",
      "Windows 路径 [PATH REDACTED]",
    ],
    [
      "查看 https://example.com/Users/tester/projects/sakura 和 file:///Users/tester/projects/sakura",
      "查看 https://example.com/Users/tester/projects/sakura 和 file://[PATH REDACTED]",
    ],
  ] as const) {
    assert.equal(sanitizeText(value), expected, value);
  }
});

test("URL userinfo credentials are redacted while preserving parseable URL structure", () => {
  for (const [value, expected] of [
    ["https://example.com/token=secret", "https://example.com/token=[REDACTED]"],
    ["https://user:secret;part@example.com/path", "https://user:[REDACTED]@example.com/path"],
    ["https://user:secret,part@example.com/path", "https://user:[REDACTED]@example.com/path"],
    ["https://user:secret'part@example.com/path", "https://user:[REDACTED]@example.com/path"],
    ["https://user:!$&()*+,-.;=_~'secret@example.com/path", "https://user:[REDACTED]@example.com/path"],
    ["https://token:alphabeticsecret@example.com/path", "https://token:[REDACTED]@example.com/path"],
    ["https://token:demo@example.com/path", "https://token:demo@example.com/path"],
    ["https://my_token:demo@example.com/path", "https://my_token:demo@example.com/path"],
    ["https://user:secret:part@example.com/path", "https://user:[REDACTED]@example.com/path"],
    ["https://alphabeticsecret@example.com/path", "https://[REDACTED]@example.com/path"],
    ["https://:alphabeticsecret@example.com/path", "https://:[REDACTED]@example.com/path"],
    ["rediss://app:redispassword@cache.example/0", "rediss://app:[REDACTED]@cache.example/0"],
    ["mssql://sa:correct-horse-battery-staple@db.example/app", "mssql://sa:[REDACTED]@db.example/app"],
    ["amqp://worker:alphabeticpassword@mq.example/vhost", "amqp://worker:[REDACTED]@mq.example/vhost"],
    ["custom+tls://user:secret@service.example/path", "custom+tls://user:[REDACTED]@service.example/path"],
    ["https://demo@example.com/path", "https://demo@example.com/path"],
    ["https://${ENV_VAR}@example.com/path", "https://${ENV_VAR}@example.com/path"],
    ["https://:${ENV_VAR}@example.com/path", "https://:${ENV_VAR}@example.com/path"],
    ["https://user:${PASSWORD}@example.com/path", "https://user:${PASSWORD}@example.com/path"],
    ["rediss://app:changeme@cache.example/0", "rediss://app:changeme@cache.example/0"],
    ["mssql://sa:YOUR_PASSWORD@db.example/app", "mssql://sa:YOUR_PASSWORD@db.example/app"],
    ["amqp://worker:<placeholder>@mq.example/vhost", "amqp://worker:<placeholder>@mq.example/vhost"],
  ] as const) {
    assert.equal(sanitizeText(value), expected, value);
  }
});

test("URL scanning preserves trailing punctuation and sanitizes following prose", () => {
  assert.equal(
    sanitizeText("See https://user:secret@example.com/path, then TOKEN=secret"),
    "See https://user:[REDACTED]@example.com/path, then TOKEN=[REDACTED]",
  );
});

test("URL authority punctuation returns to ordinary text after host parsing", () => {
  for (const [value, expected] of [
    [
      "https://user:secret@example.com,TOKEN=secret",
      "https://user:[REDACTED]@example.com,TOKEN=[REDACTED]",
    ],
    [
      "https://user:secret@example.com;PASSWORD=secret",
      "https://user:[REDACTED]@example.com;PASSWORD=[REDACTED]",
    ],
    [
      "https://example.com,TOKEN=secret",
      "https://example.com,TOKEN=[REDACTED]",
    ],
  ] as const) {
    assert.equal(sanitizeText(value), expected, value);
  }
});

test("URL path retains legal comma and semicolon characters", () => {
  assert.equal(
    sanitizeText("https://example.com/a,b;c"),
    "https://example.com/a,b;c",
  );
});

test("URL scanning redacts nested, adjacent, and authority credential fields independently", () => {
  for (const [value, expected] of [
    [
      "https://example.com/?redirect=https://user:inner-secret@example.net/path",
      "https://example.com/?redirect=https://user:[REDACTED]@example.net/path",
    ],
    [
      "https://example.com/path,https://user:second-secret@example.net/path",
      "https://example.com/path,https://user:[REDACTED]@example.net/path",
    ],
    ["https://TOKEN=top-secret", "https://TOKEN=REDACTED"],
  ] as const) {
    const sanitized = sanitizeText(value);
    assert.equal(sanitized, expected, value);
    assert.doesNotThrow(() => new URL(sanitized), value);
  }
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
    beginFileMutation: async (path: string) => { changedFiles.push(path); },
  });

  try {
    assert.deepEqual(harness.tools.sort(), ["fetch_url", "git_commit", "git_commit_preview", "git_create_pr", "git_merge_pr", "git_push", "git_rollback", "git_status", "inspect_project", "inspect_symbols", "prepare_git_workspace", "review_changes", "run_checks", "submit_plan", "submit_requirements", "submit_review", "suggest_plan", "task_readiness", "trace_requirements", "update_plan", "web_search"]);
    assert.deepEqual(harness.commands, ["sakura-status", "theme"]);

    const input = harness.handlers.get("input") as ((event: { text: string; images?: typeof images; source: "interactive" | "rpc" | "extension" }) => Promise<{ action: string; images?: typeof images }>);
    assert.deepEqual(await input({ text: "确认 FEATURE-1", images, source: "interactive" }), {
      action: "transform",
      text: "确认 FEATURE-1\n\n[Sakura 已确认全部需求，可以开始修改代码。]",
      images,
    });

    const toolCall = harness.handlers.get("tool_call") as ((event: {
      toolCallId: string;
      toolName: string;
      input: Record<string, unknown>;
    }) => Promise<{ block?: boolean } | undefined>);
    const result = harness.handlers.get("tool_result") as ((event: {
      toolCallId: string;
      toolName: string;
      isError: boolean;
      input: Record<string, unknown>;
      content: Array<{ type: "text"; text: string }>;
    }) => Promise<void>);
    const writeInput = { path: "src/new.ts", content: "" };
    assert.equal(await toolCall({ toolCallId: "write-new", toolName: "write", input: writeInput }), undefined);
    await result({
      toolCallId: "write-new",
      toolName: "write",
      isError: false,
      input: writeInput,
      content: [{ type: "text", text: "done" }],
    });
    await result({
      toolCallId: "failed-without-begin",
      toolName: "edit",
      isError: true,
      input: { path: "src/failed.ts" },
      content: [{ type: "text", text: "failed" }],
    });
    assert.deepEqual(changedFiles, ["src/new.ts"]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("extension durably marks a file before mutation and restores implementing only after success", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-policy-durable-marker-"));
  const workspace = join(root, "workspace");
  const storeRoot = join(root, "tasks");
  await mkdir(workspace);
  const coordinator = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
  await coordinator.submitRequirements(completeDraft);
  await coordinator.confirm("确认全部");
  await coordinator.submitPlan(completePlan);
  await allowCoordinatorMutations(coordinator);
  const harness = createExtensionHarnessForCoordinator(workspace, coordinator);

  try {
    const toolCall = harness.handlers.get("tool_call") as ((event: {
      toolCallId: string;
      toolName: string;
      input: Record<string, unknown>;
    }) => Promise<{ block?: boolean } | undefined>);
    const toolResult = harness.handlers.get("tool_result") as ((event: {
      toolCallId: string;
      toolName: string;
      input: Record<string, unknown>;
      content: Array<{ type: "text"; text: string }>;
      isError: boolean;
    }) => Promise<{ isError?: boolean } | undefined>);

    const firstCall = {
      toolCallId: "write-one",
      toolName: "write",
      input: { path: "src/a.ts", content: "export {};\n" },
    };
    assert.equal(await toolCall(firstCall), undefined);

    const interrupted = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    assert.equal(interrupted.snapshot.stage, "blocked");
    assert.equal(interrupted.canMutate(), false);
    assert.deepEqual(interrupted.snapshot.changedFiles, ["src/a.ts"]);

    const secondCall = await toolCall({
      toolCallId: "edit-two",
      toolName: "edit",
      input: { path: "src/b.ts", oldText: "a", newText: "b" },
    });
    assert.equal(secondCall?.block, true);

    const completion = await toolResult({
      toolCallId: "write-one",
      toolName: "write",
      input: firstCall.input,
      content: [{ type: "text", text: "Wrote src/a.ts" }],
      isError: false,
    });
    assert.notEqual(completion?.isError, true);

    const completed = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    assert.equal(completed.snapshot.stage, "implementing");
    assert.equal(completed.snapshot.blockedReason, undefined);
    assert.deepEqual(completed.snapshot.changedFiles, ["src/a.ts"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("extension leaves the durable marker blocked when completion cannot be saved", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-policy-durable-failure-"));
  const workspace = join(root, "workspace");
  const storeRoot = join(root, "tasks");
  await mkdir(workspace);
  const store = new FailingTaskStore(storeRoot);
  const coordinator = await TaskCoordinator.load(workspace, store);
  await coordinator.submitRequirements(completeDraft);
  await coordinator.confirm("确认全部");
  await coordinator.submitPlan(completePlan);
  await allowCoordinatorMutations(coordinator);
  const harness = createExtensionHarnessForCoordinator(workspace, coordinator);

  try {
    const toolCall = harness.handlers.get("tool_call") as ((event: {
      toolCallId: string;
      toolName: string;
      input: Record<string, unknown>;
    }) => Promise<{ block?: boolean } | undefined>);
    const toolResult = harness.handlers.get("tool_result") as ((event: {
      toolCallId: string;
      toolName: string;
      input: Record<string, unknown>;
      content: Array<{ type: "text"; text: string }>;
      isError: boolean;
    }) => Promise<{ content?: Array<{ type: "text"; text: string }>; isError?: boolean } | undefined>);

    const input = { path: "src/a.ts", content: "export {};\n" };
    assert.equal(await toolCall({ toolCallId: "write-fails", toolName: "write", input }), undefined);
    store.failSaves = true;
    const completion = await toolResult({
      toolCallId: "write-fails",
      toolName: "write",
      input,
      content: [{ type: "text", text: "Wrote src/a.ts" }],
      isError: false,
    });

    assert.equal(completion?.isError, true);
    assert.match(completion?.content?.[0]?.text ?? "", /completion|blocked/i);
    const restarted = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    assert.equal(restarted.snapshot.stage, "blocked");
    assert.equal(restarted.canMutate(), false);
    assert.match(restarted.snapshot.blockedReason ?? "", /persist|durabl/i);
    assert.match(restarted.snapshot.blockedReason ?? "", /verify|resubmit|recover/i);
    assert.deepEqual(restarted.snapshot.changedFiles, ["src/a.ts"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("extension cannot complete an old mutation over a newer requirements revision", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-policy-stale-completion-"));
  const workspace = join(root, "workspace");
  const storeRoot = join(root, "tasks");
  await mkdir(workspace);
  const coordinatorA = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
  await coordinatorA.submitRequirements(completeDraft);
  await coordinatorA.confirm("确认全部");
  await coordinatorA.submitPlan(completePlan);
  await allowCoordinatorMutations(coordinatorA);
  const harness = createExtensionHarnessForCoordinator(workspace, coordinatorA);

  try {
    const toolCall = harness.handlers.get("tool_call") as ((event: {
      toolCallId: string;
      toolName: string;
      input: Record<string, unknown>;
    }) => Promise<{ block?: boolean } | undefined>);
    const toolResult = harness.handlers.get("tool_result") as ((event: {
      toolCallId: string;
      toolName: string;
      input: Record<string, unknown>;
      content: Array<{ type: "text"; text: string }>;
      isError: boolean;
    }) => Promise<{ isError?: boolean } | undefined>);

    const input = { path: "src/a.ts", content: "export {};\n" };
    assert.equal(await toolCall({ toolCallId: "write-stale", toolName: "write", input }), undefined);
    const coordinatorB = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    await coordinatorB.submitRequirements({ ...completeDraft, summary: "Revision two." });

    const completion = await toolResult({
      toolCallId: "write-stale",
      toolName: "write",
      input,
      content: [{ type: "text", text: "Wrote src/a.ts" }],
      isError: false,
    });
    assert.equal(completion?.isError, true);

    const latest = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    assert.equal(latest.snapshot.requirementRevision, 2);
    assert.equal(latest.snapshot.stage, "awaiting_requirements_confirmation");
    assert.deepEqual(latest.snapshot.changedFiles, ["src/a.ts"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("extension persists a bash barrier across restart and clears it only after success", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-policy-bash-success-"));
  const workspace = join(root, "workspace");
  const storeRoot = join(root, "tasks");
  await mkdir(workspace);
  const coordinator = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
  await coordinator.submitRequirements(completeDraft);
  await coordinator.confirm("确认全部");
  await coordinator.submitPlan(completePlan);
  await allowCoordinatorMutations(coordinator);
  const harness = createExtensionHarnessForCoordinator(workspace, coordinator);

  try {
    const toolCall = harness.handlers.get("tool_call") as ((event: {
      toolCallId: string;
      toolName: string;
      input: Record<string, unknown>;
    }) => Promise<{ block?: boolean } | undefined>);
    const toolResult = harness.handlers.get("tool_result") as ((event: {
      toolCallId: string;
      toolName: string;
      input: Record<string, unknown>;
      content: Array<{ type: "text"; text: string }>;
      isError: boolean;
    }) => Promise<{ isError?: boolean } | undefined>);
    const call = {
      toolCallId: "bash-success",
      toolName: "bash",
      input: { command: "pnpm test" },
    };

    assert.equal(await toolCall(call), undefined);
    const interrupted = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    assert.equal(interrupted.snapshot.stage, "blocked");
    assert.deepEqual(interrupted.snapshot.changedFiles, []);
    assert.deepEqual(
      (interrupted.snapshot as TaskState & { inFlightMutation?: unknown }).inFlightMutation,
      { kind: "bash" },
    );

    assert.notEqual((await toolResult({
      ...call,
      content: [{ type: "text", text: "tests passed" }],
      isError: false,
    }))?.isError, true);
    const completed = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    assert.equal(completed.snapshot.stage, "implementing");
    assert.deepEqual(completed.snapshot.changedFiles, []);
    assert.equal(
      (completed.snapshot as TaskState & { inFlightMutation?: unknown }).inFlightMutation,
      undefined,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("extension leaves a failed bash mutation durably blocked without changing changedFiles", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-policy-bash-failure-"));
  const workspace = join(root, "workspace");
  const storeRoot = join(root, "tasks");
  await mkdir(workspace);
  const coordinator = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
  await coordinator.submitRequirements(completeDraft);
  await coordinator.confirm("确认全部");
  await coordinator.submitPlan(completePlan);
  await allowCoordinatorMutations(coordinator);
  const harness = createExtensionHarnessForCoordinator(workspace, coordinator);

  try {
    const toolCall = harness.handlers.get("tool_call") as ((event: {
      toolCallId: string;
      toolName: string;
      input: Record<string, unknown>;
    }) => Promise<{ block?: boolean } | undefined>);
    const toolResult = harness.handlers.get("tool_result") as ((event: {
      toolCallId: string;
      toolName: string;
      input: Record<string, unknown>;
      content: Array<{ type: "text"; text: string }>;
      isError: boolean;
    }) => Promise<void>);
    const call = {
      toolCallId: "bash-failure",
      toolName: "bash",
      input: { command: "pnpm check" },
    };

    assert.equal(await toolCall(call), undefined);
    await toolResult({
      ...call,
      content: [{ type: "text", text: "command failed" }],
      isError: true,
    });

    const restarted = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    assert.equal(restarted.snapshot.stage, "blocked");
    assert.deepEqual(restarted.snapshot.changedFiles, []);
    assert.deepEqual(
      (restarted.snapshot as TaskState & { inFlightMutation?: unknown }).inFlightMutation,
      { kind: "bash" },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("extension rejects stale bash completion after a newer requirements revision", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-policy-bash-stale-"));
  const workspace = join(root, "workspace");
  const storeRoot = join(root, "tasks");
  await mkdir(workspace);
  const coordinatorA = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
  await coordinatorA.submitRequirements(completeDraft);
  await coordinatorA.confirm("确认全部");
  await coordinatorA.submitPlan(completePlan);
  await allowCoordinatorMutations(coordinatorA);
  const harness = createExtensionHarnessForCoordinator(workspace, coordinatorA);

  try {
    const toolCall = harness.handlers.get("tool_call") as ((event: {
      toolCallId: string;
      toolName: string;
      input: Record<string, unknown>;
    }) => Promise<{ block?: boolean } | undefined>);
    const toolResult = harness.handlers.get("tool_result") as ((event: {
      toolCallId: string;
      toolName: string;
      input: Record<string, unknown>;
      content: Array<{ type: "text"; text: string }>;
      isError: boolean;
    }) => Promise<{ isError?: boolean } | undefined>);
    const call = {
      toolCallId: "bash-stale",
      toolName: "bash",
      input: { command: "pnpm build" },
    };

    assert.equal(await toolCall(call), undefined);
    const coordinatorB = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    await coordinatorB.submitRequirements({ ...completeDraft, summary: "Revision two." });

    const completion = await toolResult({
      ...call,
      content: [{ type: "text", text: "build passed" }],
      isError: false,
    });
    assert.equal(completion?.isError, true);

    const latest = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    assert.equal(latest.snapshot.requirementRevision, 2);
    assert.equal(latest.snapshot.stage, "awaiting_requirements_confirmation");
    assert.deepEqual(latest.snapshot.changedFiles, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("extension blocks mutations and persists a blocked Git state when the workspace drifts", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-policy-git-drift-"));
  const workspace = join(root, "workspace");
  const storeRoot = join(root, "tasks");
  await mkdir(workspace);
  const coordinator = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
  await coordinator.submitRequirements(completeDraft);
  await coordinator.confirm("确认全部");
  await coordinator.submitPlan(completePlan);
  await allowCoordinatorMutations(coordinator);
  const gitService: GitWorkspaceService = {
    prepare: async () => {
      throw new Error("Git preparation is not exercised by this test");
    },
    verify: async () => {
      throw new GitPreparationError("verification_failed", "当前分支已切换到 main");
    },
  };
  const harness = createExtensionHarnessForCoordinator(workspace, coordinator, gitService);

  try {
    const toolCall = harness.handlers.get("tool_call") as ((event: {
      toolCallId: string;
      toolName: string;
      input: Record<string, unknown>;
    }) => Promise<{ block?: boolean; reason?: string } | undefined>);
    const decision = await toolCall({
      toolCallId: "git-drift-write",
      toolName: "write",
      input: { path: "src/a.ts", content: "export {};\n" },
    });
    assert.equal(decision?.block, true);
    assert.match(decision?.reason ?? "", /Git.*状态|development branch|验证/i);

    const reloaded = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    assert.equal(reloaded.snapshot.git?.status, "blocked");
    assert.match(reloaded.snapshot.git?.blockedReason ?? "", /main|切换/);
    assert.deepEqual(reloaded.snapshot.changedFiles, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("co-submitted requirements block bash before creating a mutation barrier", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-policy-bash-submit-"));
  const workspace = join(root, "workspace");
  const storeRoot = join(root, "tasks");
  await mkdir(workspace);
  const coordinator = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
  await coordinator.submitRequirements(completeDraft);
  await coordinator.confirm("确认全部");
  await coordinator.submitPlan(completePlan);
  const harness = createExtensionHarnessForCoordinator(workspace, coordinator);

  try {
    const messageEnd = harness.handlers.get("message_end") as ((event: {
      message: { role: string; content: Array<{ type: string; id: string; name: string; arguments: Record<string, unknown> }> };
    }) => Promise<void>);
    const toolCall = harness.handlers.get("tool_call") as ((event: {
      toolCallId: string;
      toolName: string;
      input: Record<string, unknown>;
    }) => Promise<{ block?: boolean } | undefined>);
    await messageEnd({
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "submit-with-bash", name: "submit_requirements", arguments: {} },
          { type: "toolCall", id: "blocked-bash", name: "bash", arguments: { command: "pnpm test" } },
        ],
      },
    });

    assert.equal((await toolCall({
      toolCallId: "blocked-bash",
      toolName: "bash",
      input: { command: "pnpm test" },
    }))?.block, true);
    const restarted = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    assert.equal(restarted.snapshot.stage, "implementing");
    assert.deepEqual(restarted.snapshot.changedFiles, []);
    assert.equal(
      (restarted.snapshot as TaskState & { inFlightMutation?: unknown }).inFlightMutation,
      undefined,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("extension blocks every mutation from a response that also resubmits requirements", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-policy-batch-"));
  const harness = createExtensionHarness(workspace);

  try {
    const messageEnd = harness.handlers.get("message_end") as ((event: {
      message: { role: string; content: Array<{ type: string; id: string; name: string; arguments: Record<string, unknown> }> };
    }) => Promise<void>);
    const toolCall = harness.handlers.get("tool_call") as ((event: {
      toolCallId: string;
      toolName: string;
      input: Record<string, unknown>;
    }) => Promise<{ block?: boolean; reason?: string } | undefined>);

    for (const calls of [
      [
        { type: "toolCall", id: "submit-first", name: "submit_requirements", arguments: {} },
        { type: "toolCall", id: "edit-second", name: "edit", arguments: { path: "src/a.ts" } },
      ],
      [
        { type: "toolCall", id: "write-first", name: "write", arguments: { path: "src/b.ts" } },
        { type: "toolCall", id: "submit-second", name: "submit_requirements", arguments: {} },
        { type: "toolCall", id: "bash-third", name: "bash", arguments: { command: "pnpm test" } },
      ],
    ]) {
      await messageEnd({ message: { role: "assistant", content: calls } });
      for (const call of calls.filter((call) => ["edit", "write", "bash"].includes(call.name))) {
        const blocked = await toolCall({
          toolCallId: call.id,
          toolName: call.name,
          input: call.arguments,
        });
        assert.equal(blocked?.block, true, call.id);
        assert.match(blocked?.reason ?? "", /same response|requirements/i);
      }
    }

    await messageEnd({
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "interleaved-edit", name: "edit", arguments: { path: "src/e.ts" } },
          { type: "toolCall", id: "interleaved-bash", name: "bash", arguments: { command: "pnpm test" } },
          { type: "toolCall", id: "interleaved-submit", name: "submit_requirements", arguments: {} },
        ],
      },
    });
    assert.equal((await toolCall({
      toolCallId: "interleaved-edit",
      toolName: "edit",
      input: { path: "src/e.ts" },
    }))?.block, true);
    await messageEnd({ message: { role: "toolResult", content: [] } });
    assert.equal((await toolCall({
      toolCallId: "interleaved-bash",
      toolName: "bash",
      input: { command: "pnpm test" },
    }))?.block, true);

    await messageEnd({
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "ordinary-edit", name: "edit", arguments: { path: "src/c.ts" } }],
      },
    });
    assert.equal(await toolCall({
      toolCallId: "ordinary-edit",
      toolName: "edit",
      input: { path: "src/c.ts" },
    }), undefined);

    await messageEnd({
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "cancelled-write", name: "write", arguments: { path: "src/d.ts" } },
          { type: "toolCall", id: "cancelled-submit", name: "submit_requirements", arguments: {} },
        ],
      },
    });
    const turnEnd = harness.handlers.get("turn_end") as (() => Promise<void>);
    await turnEnd();
    assert.equal(await toolCall({
      toolCallId: "cancelled-write",
      toolName: "write",
      input: { path: "src/d.ts" },
    }), undefined);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("extension redacts text in every tool result while preserving images and safe prose", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-policy-redaction-"));
  const harness = createExtensionHarness(workspace);
  const image = { type: "image" as const, data: "image-data", mimeType: "image/png" };

  try {
    const toolResult = harness.handlers.get("tool_result") as ((event: {
      toolName: string;
      toolCallId: string;
      isError: boolean;
      input: Record<string, unknown>;
      content: Array<{ type: "text"; text: string } | typeof image>;
      details: unknown;
    }) => Promise<{ content?: Array<{ type: "text"; text: string } | typeof image>; details?: unknown } | undefined>);
    const details = {
      raw: "API_KEY=details-secret-12345",
      path: "/Users/tester/ai-tasks/pi-agent/sakura/src/main.ts",
    };
    const result = await toolResult({
      toolName: "custom_reader",
      toolCallId: "redact-1",
      isError: false,
      input: {},
      content: [
        {
          type: "text",
          text: [
            "OPENAI_API_KEY=openai-secret-12345",
            "MY_ACCESS_TOKEN=my-access-secret-12345",
            "AWS_SECRET_ACCESS_KEY=aws-secret-12345",
            "{\"api_key\":\"json-secret-12345\"}",
            "export OPENAI_API_KEY='quoted-secret-12345'",
            "Authorization: Bearer bearer-secret-12345",
            "ghp_12345678901234567890",
            "-----BEGIN PRIVATE KEY-----",
            "private-material-12345",
            "-----END PRIVATE KEY-----",
            "DATABASE_URL=postgresql://app:database-secret-12345@localhost:5432/app",
            "读取 /Users/tester/ai-tasks/pi-agent/sakura/src/main.ts",
            "OPENAI_API_KEY=<placeholder>",
            "API_KEY=demo",
            "token: string",
            "普通中文保留",
          ].join("\n"),
        },
        image,
      ],
      details,
    });

    assert.ok(result?.content);
    const text = result.content[0];
    assert.equal(text?.type, "text");
    const redacted = text?.type === "text" ? text.text : "";
    for (const secret of [
      "openai-secret-12345",
      "my-access-secret-12345",
      "aws-secret-12345",
      "json-secret-12345",
      "quoted-secret-12345",
      "bearer-secret-12345",
      "ghp_12345678901234567890",
      "private-material-12345",
      "database-secret-12345",
    ]) {
      assert.doesNotMatch(redacted, new RegExp(secret));
    }
    assert.match(redacted, /OPENAI_API_KEY=<placeholder>/);
    assert.match(redacted, /API_KEY=demo/);
    assert.match(redacted, /token: string/);
    assert.match(redacted, /普通中文保留/);
    assert.equal(result.content[1], image);
    assert.deepEqual(result.details, { raw: "API_KEY=[REDACTED]", path: "[PATH REDACTED]" });
    assert.equal(details.raw, "API_KEY=details-secret-12345");
    assert.equal(details.path, "/Users/tester/ai-tasks/pi-agent/sakura/src/main.ts");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("ExtensionRunner recursively redacts tool-result details before they return to the agent", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-policy-runner-redaction-"));
  const harness = createExtensionHarness(workspace);
  const handlers = new Map(
    [...harness.handlers].map(([event, handler]) => [event, [handler]]),
  ) as Extension["handlers"];
  const extension = {
    path: "sakura-test-extension",
    resolvedPath: "sakura-test-extension",
    sourceInfo: { source: "test" },
    handlers,
    tools: new Map(),
    messageRenderers: new Map(),
    commands: new Map(),
    flags: new Map(),
    shortcuts: new Map(),
  } as unknown as Extension;
  const runner = new ExtensionRunner(
    [extension],
    createExtensionRuntime(),
    workspace,
    undefined as never,
    undefined as never,
  );
  const details = {
    raw: "API_KEY=runner-secret-12345",
    nested: ["Bearer nested-secret-12345", { count: 2, ok: true, empty: null }],
    binary: new Uint8Array([1, 2, 3]),
    createdAt: new Date("2026-08-01T00:00:00.000Z"),
    url: new URL("https://user:url-secret@example.com"),
    error: new Error("API_KEY=error-secret-12345"),
    map: new Map([["TOKEN=map-secret-12345", { count: 1 }]]),
    set: new Set(["Bearer set-secret-12345", 2]),
    unknown: Object.assign(Object.create({ custom: true }) as Record<string, unknown>, {
      raw: "API_KEY=unknown-secret-12345",
    }),
  };

  try {
    const result = await runner.emitToolResult({
      type: "tool_result",
      toolName: "custom_reader",
      toolCallId: "runner-redact-1",
      input: {},
      content: [{ type: "text", text: "TOKEN=content-secret-12345" }],
      details,
      isError: false,
    });

    assert.deepEqual(result?.details, {
      raw: "API_KEY=[REDACTED]",
      nested: ["Bearer [REDACTED]", { count: 2, ok: true, empty: null }],
      binary: new Uint8Array([1, 2, 3]),
      createdAt: new Date("2026-08-01T00:00:00.000Z"),
      url: "https://user:[REDACTED]@example.com/",
      error: { name: "Error", message: "API_KEY=[REDACTED]" },
      map: [["TOKEN=[REDACTED]", { count: 1 }]],
      set: ["Bearer [REDACTED]", 2],
      unknown: null,
    });
    assert.doesNotMatch(
      JSON.stringify(result?.details),
      /url-secret|error-secret|map-secret|set-secret|unknown-secret/,
    );
    assert.equal(details.raw, "API_KEY=runner-secret-12345");
    assert.deepEqual(details.nested, ["Bearer nested-secret-12345", { count: 2, ok: true, empty: null }]);
    assert.deepEqual(details.binary, new Uint8Array([1, 2, 3]));
    assert.deepEqual(details.createdAt, new Date("2026-08-01T00:00:00.000Z"));
    assert.equal(details.url.href, "https://user:url-secret@example.com/");
    assert.equal(details.error.message, "API_KEY=error-secret-12345");
    assert.deepEqual([...details.map], [["TOKEN=map-secret-12345", { count: 1 }]]);
    assert.deepEqual([...details.set], ["Bearer set-secret-12345", 2]);
    assert.equal((details.unknown as Record<string, unknown>).raw, "API_KEY=unknown-secret-12345");
    assert.deepEqual(result?.content, [{ type: "text", text: "TOKEN=[REDACTED]" }]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("extension refreshes persisted workflow state before every tool policy decision", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-policy-refresh-"));
  const snapshot = { stage: "implementing" };
  let refreshes = 0;
  const harness = createExtensionHarnessWithCoordinator(workspace, {
    snapshot,
    refresh: async () => {
      refreshes += 1;
      snapshot.stage = "awaiting_requirements_confirmation";
    },
  });

  try {
    const toolCall = harness.handlers.get("tool_call") as ((event: {
      toolCallId: string;
      toolName: string;
      input: Record<string, unknown>;
    }) => Promise<{ block?: boolean; reason?: string } | undefined>);
    const result = await toolCall({
      toolCallId: "stale-bash",
      toolName: "bash",
      input: { command: "pnpm test" },
    });

    assert.equal(refreshes, 1);
    assert.equal(result?.block, true);
    assert.match(result?.reason ?? "", /confirmed/i);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("extension blocks tools when refreshing workflow state fails", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-policy-refresh-failure-"));
  const harness = createExtensionHarnessWithCoordinator(workspace, {
    refresh: async () => {
      throw new Error("API_KEY=refresh-secret-12345");
    },
  });

  try {
    const toolCall = harness.handlers.get("tool_call") as ((event: {
      toolCallId: string;
      toolName: string;
      input: Record<string, unknown>;
    }) => Promise<{ block?: boolean; reason?: string } | undefined>);
    const result = await toolCall({
      toolCallId: "refresh-failure",
      toolName: "read",
      input: { path: "src/a.ts" },
    });

    assert.equal(result?.block, true);
    assert.match(result?.reason ?? "", /workflow state/i);
    assert.doesNotMatch(result?.reason ?? "", /refresh-secret/i);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("extension reports mutation completion failure and blocks later mutations", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-policy-record-failure-"));
  const snapshot = { stage: "implementing", plan: {} };
  const harness = createExtensionHarnessWithCoordinator(workspace, {
    snapshot,
    beginFileMutation: async () => {
      snapshot.stage = "blocked";
    },
    completeFileMutation: async () => {
      throw new Error("API_KEY=storage-secret-12345");
    },
  });

  try {
    const toolCall = harness.handlers.get("tool_call") as ((event: {
      toolCallId: string;
      toolName: string;
      input: Record<string, unknown>;
    }) => Promise<{ block?: boolean } | undefined>);
    const toolResult = harness.handlers.get("tool_result") as ((event: {
      toolName: string;
      toolCallId: string;
      isError: boolean;
      input: Record<string, unknown>;
      content: Array<{ type: "text"; text: string }>;
    }) => Promise<{ content?: Array<{ type: "text"; text: string }>; isError?: boolean } | undefined>);
    const writeInput = { path: "src/a.ts", content: "" };
    assert.equal(await toolCall({
      toolCallId: "write-result",
      toolName: "write",
      input: writeInput,
    }), undefined);
    const recordResult = await toolResult({
      toolName: "write",
      toolCallId: "write-result",
      isError: false,
      input: writeInput,
      content: [{ type: "text", text: "Wrote src/a.ts" }],
    });
    assert.equal(recordResult?.isError, true);
    assert.match(recordResult?.content?.[0]?.text ?? "", /record|blocked/i);
    assert.doesNotMatch(recordResult?.content?.[0]?.text ?? "", /storage-secret/i);

    for (const [toolCallId, toolName, input] of [
      ["later-edit", "edit", { path: "src/b.ts" }],
      ["later-write", "write", { path: "src/c.ts" }],
      ["later-bash", "bash", { command: "pnpm test" }],
    ] as const) {
      assert.equal((await toolCall({ toolCallId, toolName, input }))?.block, true);
    }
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
      beginFileMutation: async (path: string) => { changedFiles.push(path); },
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
  coordinatorOverrides: {
    confirm?: () => Promise<{ confirmedIds: string[]; completed: boolean }>;
    beginFileMutation?: (path: string) => Promise<void>;
    completeFileMutation?: (path: string) => Promise<void>;
    beginBashMutation?: () => Promise<void>;
    completeBashMutation?: () => Promise<void>;
    approveReview?: () => Promise<void>;
    approveGitDelivery?: (operation: string) => Promise<void>;
    refresh?: () => Promise<void>;
    snapshot?: { stage: string; plan?: unknown; quality?: { approval: string }; git?: GitPreparationState };
    gitService?: GitWorkspaceService;
  },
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
  const preparedGitState: GitPreparationState = {
    requirementRevision: 1,
    status: "prepared",
    repositoryRoot: workspace,
    remoteName: "origin",
    defaultBranch: "main",
    developmentBranch: "sakura/feat/test-task",
    syncedCommit: "0".repeat(40),
    preparedAt: "2026-08-02T00:00:00.000Z",
  };
  const gitService: GitWorkspaceService = coordinatorOverrides.gitService ?? {
    prepare: async () => {
      throw new Error("Git preparation is not exercised by this harness");
    },
    verify: async () => undefined,
  };
  const snapshot = coordinatorOverrides.snapshot ?? { stage: "implementing", plan: {}, git: preparedGitState };
  if (snapshot.git === undefined) snapshot.git = preparedGitState;
  createSakuraExtension(workspace, {
    snapshot,
    refresh: async () => undefined,
    beginFileMutation: async () => undefined,
    completeFileMutation: async () => undefined,
    beginBashMutation: async () => undefined,
    completeBashMutation: async () => undefined,
    ...coordinatorOverrides,
  } as never, { persistThemeSettings: async () => undefined, gitService })(pi);
  return { handlers, tools, commands };
}

function createExtensionHarnessForCoordinator(
  workspace: string,
  coordinator: TaskCoordinator,
  gitService: GitWorkspaceService = {
    prepare: async () => {
      throw new Error("Git preparation is not exercised by this harness");
    },
    verify: async () => undefined,
  },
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
  createSakuraExtension(workspace, coordinator, { persistThemeSettings: async () => undefined, gitService })(pi);
  return { handlers, tools, commands };
}
