# Sakura Pi TUI Subagent Progress Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make automatic `subagents` calls and manual `/subagent` commands continuously visible and cancellable inside Pi TUI without changing Sakura OpenTUI.

**Architecture:** Add a Pi-only safe activity mapper and a reusable progress controller. Child Pi sessions convert lifecycle events into bounded activity strings; the controller aggregates task state, throttles updates, and emits heartbeat snapshots to either the native tool block or a temporary manual-command widget. Existing coordinator, scheduler, lease, permissions, and result normalization remain unchanged.

**Tech Stack:** TypeScript, Node.js test runner, `@earendil-works/pi-coding-agent@0.84.1`, `@earendil-works/pi-tui@0.84.1`, existing Sakura Multi-Agent domain.

---

## Execution constraints

- Work only in `/Users/sevan/ai-tasks/pi-agent/sakura`. Do not create or use a Git worktree.
- The current checkout contains unrelated modified and untracked OpenTUI work. Preserve it exactly; do not stage, revert, format, or commit unrelated paths.
- Do not modify anything under `src/sakura/tui/` or any OpenTUI protocol/host file.
- Use TDD for every task: add a focused failing test, observe the expected failure, implement the minimum change, then rerun the focused test.
- The user requires a whole-diff review and separate authorization before any Git commit. Do not run a commit command until that authorization is received.

## Baseline

Before editing, run:

```bash
node --import tsx --test \
  test/multi-agent-session.test.ts \
  test/multi-agent-tool.test.ts \
  test/multi-agent-render.test.ts \
  test/multi-agent-commands.test.ts
pnpm check
```

Expected: all focused tests pass and `pnpm check` exits 0. If unrelated dirty OpenTUI files already break typecheck, record the exact baseline failure and continue only with focused Multi-Agent tests; do not repair unrelated files.

## File map

### New files

- `src/pi/multi-agent-activity.ts` — convert child `AgentSessionEvent`s into bounded, sanitized activity labels.
- `src/pi/multi-agent-progress.ts` — own shared task view, 250ms throttling, 1s heartbeat, terminal flush, and cleanup.
- `test/multi-agent-activity.test.ts` — verify event mapping, paths, redaction, and raw-content suppression.
- `test/multi-agent-progress.test.ts` — verify aggregation, throttling, heartbeat, terminal snapshots, and cleanup.

### Existing files to modify

- `src/pi/multi-agent-session.ts` — forward safe activity and usage on tool/message/turn events.
- `src/sakura/features/multi-agent/tool.ts` — accept an injected generic progress factory and publish snapshots with `context.update`.
- `src/pi/register-tools.ts` — inject the Pi progress factory.
- `src/pi/multi-agent-render.ts` — render the shared view responsively and expose a Custom Message renderer.
- `src/pi/multi-agent-commands.ts` — add manual Widget, `Esc` cancellation, final history card, and cleanup.
- `test/multi-agent-session.test.ts`, `test/multi-agent-tool.test.ts`, `test/multi-agent-render.test.ts`, `test/multi-agent-commands.test.ts`, `test/multi-agent-integration.test.ts` — cover the integrations.

## Task 1: Map child session events to safe activity labels

**Files:**

- Create: `src/pi/multi-agent-activity.ts`
- Create: `test/multi-agent-activity.test.ts`
- Modify: `src/pi/multi-agent-session.ts`
- Modify: `test/multi-agent-session.test.ts`

- [ ] **Step 1: Write the failing mapper tests**

Create `test/multi-agent-activity.test.ts`:

```ts
import assert from "node:assert/strict";
import test from "node:test";
import { describeSubagentActivity } from "../src/pi/multi-agent-activity.js";

const workspace = "/workspace/project";

test("maps allowed events without raw content", () => {
  assert.equal(describeSubagentActivity({ type: "tool_execution_start", toolCallId: "1", toolName: "read", args: { path: "/workspace/project/src/pi/runtime.ts" } } as any, workspace), "正在读取 src/pi/runtime.ts");
  assert.equal(describeSubagentActivity({ type: "tool_execution_start", toolCallId: "2", toolName: "grep", args: { pattern: "MultiAgentCoordinator" } } as any, workspace), "正在搜索 MultiAgentCoordinator");
  assert.equal(describeSubagentActivity({ type: "tool_execution_start", toolCallId: "3", toolName: "inspect_project", args: { secret: "never-show" } } as any, workspace), "正在分析项目结构");
  assert.equal(describeSubagentActivity({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: "private draft" }] }, assistantMessageEvent: {} } as any, workspace), "正在分析…");
  assert.equal(describeSubagentActivity({ type: "tool_execution_update", toolCallId: "3", toolName: "read", args: {}, partialResult: { content: "raw output" } } as any, workspace), undefined);
});

test("bounds unsafe paths, patterns, and unknown tools", () => {
  assert.equal(describeSubagentActivity({ type: "tool_execution_start", toolCallId: "1", toolName: "read", args: { path: "/private/secret/token.txt" } } as any, workspace), "正在读取 token.txt");
  assert.doesNotMatch(describeSubagentActivity({ type: "tool_execution_start", toolCallId: "2", toolName: "grep", args: { pattern: "sk-1234567890SECRET\nnext" } } as any, workspace) ?? "", /SECRET|\n/u);
  assert.equal(describeSubagentActivity({ type: "tool_execution_start", toolCallId: "3", toolName: "custom_lookup", args: { value: "do-not-serialize" } } as any, workspace), "正在使用 custom_lookup");
});
```

- [ ] **Step 2: Run the new test**

Run: `node --import tsx --test test/multi-agent-activity.test.ts`

Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `src/pi/multi-agent-activity.js`.

- [ ] **Step 3: Implement the safe mapper**

Create `src/pi/multi-agent-activity.ts`:

```ts
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { sanitizeText } from "../sakura/workflow/state/index.js";

const TOOL_LABELS: Record<string, string> = { read: "读取", grep: "搜索", find: "查找", ls: "查看", inspect_project: "分析项目结构", inspect_symbols: "分析符号" };

export function describeSubagentActivity(event: AgentSessionEvent, workspace: string): string | undefined {
  if (event.type === "message_update" && event.message.role === "assistant") return "正在分析…";
  if (event.type === "message_end" && event.message.role === "assistant") return "正在整理结果…";
  if (event.type === "auto_retry_start") return `正在重试 ${event.attempt}/${event.maxAttempts}`;
  if (event.type === "tool_execution_end") return `已完成${TOOL_LABELS[event.toolName] ?? bounded(event.toolName, 32)}`;
  if (event.type !== "tool_execution_start") return undefined;
  const args = isRecord(event.args) ? event.args : {};
  if (event.toolName === "read") return `正在读取 ${safePath(args.path, workspace)}`;
  if (event.toolName === "grep") return `正在搜索 ${bounded(args.pattern, 60)}`;
  if (event.toolName === "find") return `正在查找 ${bounded(args.pattern, 60)}`;
  if (event.toolName === "ls") return `正在查看 ${safePath(args.path ?? ".", workspace)}`;
  if (event.toolName === "inspect_project") return "正在分析项目结构";
  if (event.toolName === "inspect_symbols") return "正在分析符号";
  return `正在使用 ${bounded(event.toolName, 32)}`;
}

function safePath(value: unknown, workspace: string): string {
  if (typeof value !== "string" || value.trim().length === 0) return ".";
  const absolute = isAbsolute(value) ? resolve(value) : resolve(workspace, value);
  const candidate = relative(resolve(workspace), absolute);
  if (candidate === "" || candidate === ".") return ".";
  if (candidate === ".." || candidate.startsWith(`..${sep}`) || isAbsolute(candidate)) return bounded(basename(absolute), 80);
  return bounded(candidate, 120);
}

function bounded(value: unknown, maximum: number): string {
  const sanitized = sanitizeText(typeof value === "string" ? value : "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "")
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .replace(/\s+/gu, " ").trim();
  const fallback = sanitized || "未知目标";
  return fallback.length <= maximum ? fallback : `${fallback.slice(0, maximum - 1)}…`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
```

- [ ] **Step 4: Run mapper tests**

Run: `node --import tsx --test test/multi-agent-activity.test.ts`

Expected: both tests PASS.

- [ ] **Step 5: Add a failing runner assertion**

In the first `test/multi-agent-session.test.ts` fake session, emit `tool_execution_start`, `tool_execution_end`, `message_update`, and `turn_end`. Collect `onProgress` and assert:

```ts
assert.deepEqual(progress.map((entry) => entry.summary), [
  "正在读取 src/pi/runtime.ts",
  "已完成读取",
  "正在分析…",
  "已完成第 1 轮",
]);
assert.equal(progress.some((entry) => entry.summary.includes("must not appear")), false);
```

Run: `node --import tsx --test test/multi-agent-session.test.ts`

Expected: FAIL because the runner emits only `turn 1 completed`.

- [ ] **Step 6: Forward fine-grained activity from the child session**

Import `describeSubagentActivity` in `src/pi/multi-agent-session.ts` and replace the current subscriber:

```ts
unsubscribe = session.subscribe((event) => {
  if (event.type === "turn_end") {
    turns += 1;
    input.onProgress({ summary: `已完成第 ${turns} 轮`, usage: usageOf(session, turns, startedAt) });
    return;
  }
  const summary = describeSubagentActivity(event, this.options.workspace);
  if (summary) input.onProgress({ summary, usage: usageOf(session, turns, startedAt) });
});
```

Keep abort, disposal, normalization, and the read-only tool list unchanged.

- [ ] **Step 7: Verify Task 1**

Run:

```bash
node --import tsx --test test/multi-agent-activity.test.ts test/multi-agent-session.test.ts
pnpm check
```

Expected: tests PASS and typecheck exits 0, subject only to the recorded baseline.

## Task 2: Add the shared throttled progress controller

**Files:**

- Create: `src/pi/multi-agent-progress.ts`
- Create: `test/multi-agent-progress.test.ts`

- [ ] **Step 1: Write failing aggregation and lifecycle tests**

Create `test/multi-agent-progress.test.ts`:

```ts
import assert from "node:assert/strict";
import test from "node:test";
import { createMultiAgentProgress } from "../src/pi/multi-agent-progress.js";

const tasks = [
  { id: "runtime", role: "scout" as const, task: "inspect runtime", dependsOn: [] },
  { id: "plan", role: "planner" as const, task: "plan changes", dependsOn: ["runtime"] },
];
const selection = { tier: "light" as const, model: "test/model", thinking: "low" as const, reason: "automatic difficulty" };

test("aggregates events and flushes terminal state", () => {
  const snapshots: any[] = [];
  const progress = createMultiAgentProgress(tasks, (snapshot) => snapshots.push(snapshot), { throttleMs: 1_000, heartbeatMs: 60_000 });
  progress.onEvent({ type: "started", taskId: "runtime", selection });
  progress.onEvent({ type: "progress", taskId: "runtime", summary: "正在读取 src/pi/runtime.ts", usage: { turns: 0, tokens: 10, elapsedMs: 20 } });
  const details = progress.finish({ batchId: "batch-1", status: "partial", results: [
    { taskId: "runtime", role: "scout", status: "completed", summary: "found runtime", evidence: [], risks: [], recommendations: [], usage: { turns: 1, tokens: 20, elapsedMs: 30 }, selection },
    { taskId: "plan", role: "planner", status: "blocked", summary: "Blocked", evidence: [], risks: [], recommendations: [], usage: { turns: 0, tokens: 0, elapsedMs: 0 }, selection },
  ] });
  assert.equal(details.status, "partial");
  assert.equal(details.tasks[0]?.activity, "正在读取 src/pi/runtime.ts");
  assert.equal(details.tasks[0]?.summary, "found runtime");
  assert.equal(details.tasks[1]?.status, "blocked");
  assert.equal(snapshots.at(-1)?.status, "partial");
  progress.dispose();
});

test("heartbeats while running and stops after dispose", async () => {
  const snapshots: any[] = [];
  const progress = createMultiAgentProgress(tasks.slice(0, 1), (snapshot) => snapshots.push(snapshot), { throttleMs: 1, heartbeatMs: 5 });
  progress.onEvent({ type: "started", taskId: "runtime", selection });
  await new Promise((resolve) => setTimeout(resolve, 18));
  const beforeDispose = snapshots.length;
  assert.ok(beforeDispose >= 2);
  progress.dispose();
  await new Promise((resolve) => setTimeout(resolve, 12));
  assert.equal(snapshots.length, beforeDispose);
});

test("coalesces high-frequency activity and keeps the latest value", async () => {
  const snapshots: any[] = [];
  const progress = createMultiAgentProgress(tasks.slice(0, 1), (snapshot) => snapshots.push(snapshot), { throttleMs: 20, heartbeatMs: 60_000 });
  progress.onEvent({ type: "started", taskId: "runtime", selection });
  progress.onEvent({ type: "progress", taskId: "runtime", summary: "first", usage: { turns: 0, tokens: 1, elapsedMs: 1 } });
  progress.onEvent({ type: "progress", taskId: "runtime", summary: "latest", usage: { turns: 0, tokens: 2, elapsedMs: 2 } });
  assert.equal(snapshots.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots.at(-1)?.tasks[0]?.activity, "latest");
  progress.dispose();
});
```

- [ ] **Step 2: Run the test**

Run: `node --import tsx --test test/multi-agent-progress.test.ts`

Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `src/pi/multi-agent-progress.js`.

- [ ] **Step 3: Implement the view and controller**

Create `src/pi/multi-agent-progress.ts` with these public contracts:

```ts
import type { ModelSelection, SubagentBatchResult, SubagentBatchStatus, SubagentEvidence, SubagentEvent, SubagentRole, SubagentStatus, SubagentTask, SubagentUsage } from "../sakura/features/multi-agent/types.js";

export interface MultiAgentTaskView {
  taskId: string;
  role: SubagentRole;
  task: string;
  dependsOn: string[];
  status: SubagentStatus;
  activity?: string;
  reason?: string;
  selection?: ModelSelection;
  usage?: SubagentUsage;
  summary?: string;
  evidence?: SubagentEvidence[];
  startedAt?: number;
  finishedAt?: number;
}

export interface MultiAgentView {
  batchId?: string;
  status: "running" | SubagentBatchStatus;
  startedAt: number;
  updatedAt: number;
  tasks: MultiAgentTaskView[];
  truncated?: boolean;
}

export interface MultiAgentProgressController {
  onEvent(event: SubagentEvent): void;
  publishNow(): MultiAgentView;
  finish(result: SubagentBatchResult): MultiAgentView;
  fail(reason: string): MultiAgentView;
  snapshot(): MultiAgentView;
  dispose(): void;
}
```

Implement `createMultiAgentProgress(tasks, publish, options)` using these exact rules:

```ts
export function createMultiAgentProgress(
  tasks: readonly SubagentTask[],
  publish: (snapshot: MultiAgentView) => void,
  options: { throttleMs?: number; heartbeatMs?: number; now?: () => number } = {},
): MultiAgentProgressController {
  const throttleMs = options.throttleMs ?? 250;
  const heartbeatMs = options.heartbeatMs ?? 1_000;
  const now = options.now ?? Date.now;
  const startedAt = now();
  const view: MultiAgentView = {
    status: "running", startedAt, updatedAt: startedAt,
    tasks: tasks.map((task) => ({ taskId: task.id, role: task.role, task: task.task, dependsOn: [...(task.dependsOn ?? [])], status: "queued", activity: task.dependsOn?.length ? `等待 ${task.dependsOn.join(", ")}` : "等待启动" })),
  };
  let disposed = false;
  let lastPublishedAt = startedAt - throttleMs;
  let pending: ReturnType<typeof setTimeout> | undefined;
  const snapshot = () => structuredClone(view);
  const flush = () => {
    if (disposed) return snapshot();
    if (pending !== undefined) clearTimeout(pending);
    pending = undefined;
    view.updatedAt = now();
    lastPublishedAt = view.updatedAt;
    const next = snapshot();
    publish(next);
    return next;
  };
  const schedule = (terminal = false) => {
    if (disposed) return;
    const delay = throttleMs - (now() - lastPublishedAt);
    if (terminal || delay <= 0) return void flush();
    if (pending === undefined) pending = setTimeout(flush, delay);
  };
  const taskFor = (taskId: string) => view.tasks.find((task) => task.taskId === taskId);
  const onEvent = (event: SubagentEvent) => {
    const task = taskFor(event.taskId);
    if (!task || disposed) return;
    if (event.type === "queued") task.status = "queued";
    if (event.type === "started") Object.assign(task, { status: "running", selection: event.selection, startedAt: now(), activity: "正在启动" });
    if (event.type === "progress") Object.assign(task, { status: "running", activity: event.summary, usage: event.usage });
    if (event.type === "completed") Object.assign(task, { status: event.result.status, summary: event.result.summary, evidence: event.result.evidence, usage: event.result.usage, selection: event.result.selection, finishedAt: now() });
    if (event.type === "failed") Object.assign(task, { status: "failed", reason: event.reason, finishedAt: now() });
    if (event.type === "blocked") Object.assign(task, { status: "blocked", reason: `等待失败的依赖：${event.dependencyIds.join(", ")}`, finishedAt: now() });
    schedule();
  };
  const finish = (result: SubagentBatchResult) => {
    view.batchId = result.batchId;
    view.status = result.status;
    for (const resultTask of result.results) {
      const task = taskFor(resultTask.taskId);
      if (!task) continue;
      Object.assign(task, { status: resultTask.status, summary: resultTask.summary, evidence: resultTask.evidence, usage: resultTask.usage, selection: resultTask.selection, finishedAt: now() });
      if (resultTask.truncated) view.truncated = true;
    }
    return flush();
  };
  const fail = (reason: string) => {
    view.status = "failed";
    for (const task of view.tasks) if (["queued", "running"].includes(task.status)) Object.assign(task, { status: "failed", reason, finishedAt: now() });
    return flush();
  };
  const heartbeat = setInterval(() => schedule(), heartbeatMs);
  return { onEvent, publishNow: flush, finish, fail, snapshot, dispose() { if (disposed) return; disposed = true; clearInterval(heartbeat); if (pending !== undefined) clearTimeout(pending); pending = undefined; } };
}
```

Do not import Pi UI types into this controller.

- [ ] **Step 4: Verify Task 2**

Run:

```bash
node --import tsx --test test/multi-agent-progress.test.ts
pnpm check
```

Expected: tests PASS and typecheck exits 0, subject only to the recorded baseline.

## Task 3: Route automatic tool updates through the controller

**Files:**

- Modify: `src/sakura/features/multi-agent/tool.ts`
- Modify: `src/pi/register-tools.ts`
- Modify: `test/multi-agent-tool.test.ts`

- [ ] **Step 1: Make the tool test require an activity snapshot**

In `test/multi-agent-tool.test.ts`, import `createMultiAgentProgress`, pass it as the fifth argument to `registerMultiAgentTool`, emit this event between `started` and `completed`, and assert the update:

```ts
options.onEvent({ type: "progress", taskId: "s1", summary: "正在读取 src/pi/runtime.ts", usage: { turns: 0, tokens: 1, elapsedMs: 2 } });
assert.ok(updates.some((update) => update.details?.tasks?.[0]?.activity === "正在读取 src/pi/runtime.ts"));
assert.equal((result.details as { status?: string } | undefined)?.status, "completed");
```

Run: `node --import tsx --test test/multi-agent-tool.test.ts`

Expected: FAIL because the tool does not accept or use a progress factory.

- [ ] **Step 2: Define the generic progress port**

In `src/sakura/features/multi-agent/tool.ts`, add:

```ts
export interface MultiAgentProgressSession<TDetails> {
  onEvent(event: SubagentEvent): void;
  finish(result: SubagentBatchResult): TDetails;
  fail(reason: string): TDetails;
  dispose(): void;
}
export type MultiAgentProgressFactory<TDetails> = (tasks: readonly SubagentTask[], publish: (details: TDetails) => void) => MultiAgentProgressSession<TDetails>;
```

Make `registerMultiAgentTool<TDetails>` accept `createProgress` after `coordinator`. After the existing parent model/thinking validation, replace local `views`/`publish` with:

```ts
const normalizedTasks = params.tasks.map((task) => ({ ...task, dependsOn: task.dependsOn ?? [] }));
const progress = createProgress(normalizedTasks, (details) => context.update({ content: [{ type: "text", text: "Subagents are running" }], details }));
try {
  const result = await coordinator.run({
    source: "automatic",
    request: { tasks: normalizedTasks },
    gate: { stage: workflow.snapshot.stage, hasDiff: snapshot?.status === "ready" && snapshot.changedFiles.length > 0, cancelled: false },
    ...(snapshot === undefined ? {} : { diffSnapshot: snapshot.diff }),
    modelContext: { parentModel, parentThinking, availableModels: context.model.available.map((reference) => ({ reference })) },
    ...(context.signal === undefined ? {} : { signal: context.signal }),
    onEvent: progress.onEvent,
  });
  return { content: [{ type: "text", text: JSON.stringify(result) }], details: progress.finish(result) };
} catch (error) {
  progress.fail(error instanceof Error ? error.message : String(error));
  throw error;
} finally {
  progress.dispose();
}
```

Remove only the superseded local view aggregation.

- [ ] **Step 3: Inject the controller from Pi registration**

In `src/pi/register-tools.ts`, import `createMultiAgentProgress` and change only this registration:

```ts
if (context.multiAgent) registerMultiAgentTool(registry, workspacePath, coordinator, context.multiAgent, createMultiAgentProgress);
```

- [ ] **Step 4: Verify Task 3**

Run:

```bash
node --import tsx --test test/multi-agent-tool.test.ts test/tool-port.test.ts
pnpm check
```

Expected: tests PASS and typecheck exits 0, subject only to the recorded baseline.
## Task 4: Render compact, expanded, and responsive Pi TUI cards

**Files:**

- Modify: `src/pi/multi-agent-render.ts`
- Modify: `test/multi-agent-render.test.ts`

- [ ] **Step 1: Rewrite renderer tests around `MultiAgentView`**

Use this fixture in `test/multi-agent-render.test.ts`:

```ts
const details: MultiAgentView = {
  status: "running",
  startedAt: 1_000,
  updatedAt: 19_000,
  tasks: [{
    taskId: "runtime", role: "scout", task: "inspect runtime integration and lifecycle", dependsOn: [], status: "running",
    activity: "正在读取 src/pi/runtime.ts", startedAt: 1_000,
    usage: { turns: 1, tokens: 1_200, elapsedMs: 18_000 },
    selection: { tier: "light", model: "test/model", thinking: "low", reason: "automatic difficulty" },
  }],
};
```

Assert collapsed output contains `Subagents`, `0/1`, `00:18`, `Scout · runtime`, and `正在读取`, but not `test/model` or `1.2k`. Assert expanded output contains `test/model`, `low`, `1.2k`, and `automatic difficulty`. Render at width 44 and assert every line has `visibleWidth(line) <= 44`.

Also test the history renderer:

```ts
const renderer = createMultiAgentMessageRenderer();
const component = renderer({ role: "custom", customType: "sakura-subagent-result", content: "result", display: true, details, timestamp: Date.now() }, { expanded: false, outputPad: 0 }, theme);
assert.match(component!.render(80).join("\n"), /Scout · runtime/u);
```

Run: `node --import tsx --test test/multi-agent-render.test.ts`

Expected: FAIL because collapsed output currently shows model data and no Custom Message renderer exists.

- [ ] **Step 2: Implement one responsive component**

In `src/pi/multi-agent-render.ts`, import `Component`, `truncateToWidth`, and the Pi `Theme`/`MessageRenderer` types. Import `MultiAgentTaskView` and `MultiAgentView` from `./multi-agent-progress.js`. Export:

```ts
export function createMultiAgentRenderer(): Pick<ToolDefinition<any, MultiAgentView>, "renderCall" | "renderResult">;
export function createMultiAgentMessageRenderer(): MessageRenderer<MultiAgentView>;
export function createMultiAgentComponent(details: MultiAgentView, expanded: boolean, theme: Theme): Component;
export function renderMultiAgentLines(details: MultiAgentView, expanded: boolean, width: number, theme: Theme): string[];
```

Use this component so layout is computed from the actual terminal width:

```ts
class MultiAgentCard implements Component {
  constructor(private readonly details: MultiAgentView, private readonly expanded: boolean, private readonly theme: Theme) {}
  render(width: number): string[] { return renderMultiAgentLines(this.details, this.expanded, Math.max(1, width), this.theme); }
  invalidate(): void {}
}
```

Build collapsed lines with:

```ts
const completed = details.tasks.filter((task) => !["queued", "running"].includes(task.status)).length;
const elapsed = formatClock(Math.max(0, details.updatedAt - details.startedAt));
const lines = [`${batchIcon(details.status)} Subagents  ${completed}/${details.tasks.length}  ${elapsed}`];
for (const task of details.tasks) {
  const action = task.status === "queued" ? task.activity ?? "等待启动"
    : task.status === "running" ? task.activity ?? "正在运行…"
    : task.status === "completed" ? task.summary ?? "已完成"
    : task.reason ?? task.summary ?? statusLabel(task.status);
  const duration = taskDuration(task, details.updatedAt);
  lines.push(`  ${taskIcon(task.status)} ${roleLabel(task.role)} · ${task.taskId}  ${action}${duration ? `  ${duration}` : ""}`);
}
```

When expanded, append indented task text, model/tier/thinking, usage, selection reason, summary, and evidence. Apply `truncateToWidth(line, width)` to every line. Reuse `MultiAgentCard` in `renderResult`, `createMultiAgentMessageRenderer`, and manual Widgets. Keep `renderCall` as a model-free pre-execution task list.

Use `theme.fg("error", line)` only for `failed` and `timeout` task rows. Use warning styling for `partial` or `blocked`; keep `cancelled` in normal muted styling so user cancellation is not presented as an error.

Define every status and duration helper in the same file:

```ts
function batchIcon(status: MultiAgentView["status"]): string {
  return status === "running" ? "●" : status === "completed" ? "✓" : status === "cancelled" ? "⊘" : status === "partial" ? "!" : "✗";
}
function taskIcon(status: MultiAgentTaskView["status"]): string {
  return status === "running" ? "●" : status === "queued" ? "○" : status === "completed" ? "✓" : status === "cancelled" || status === "blocked" ? "⊘" : "✗";
}
function roleLabel(role: MultiAgentTaskView["role"]): string {
  return role === "planner" ? "Planner" : role === "reviewer" ? "Reviewer" : "Scout";
}
function statusLabel(status: MultiAgentTaskView["status"]): string {
  return status === "blocked" ? "依赖阻塞" : status === "cancelled" ? "已取消" : status === "timeout" ? "已超时" : status === "failed" ? "执行失败" : status === "completed" ? "已完成" : status === "queued" ? "等待启动" : "正在运行…";
}
function formatClock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}
function taskDuration(task: MultiAgentTaskView, updatedAt: number): string {
  if (task.usage) return formatClock(task.usage.elapsedMs);
  if (task.startedAt === undefined) return "";
  return formatClock(Math.max(0, (task.finishedAt ?? updatedAt) - task.startedAt));
}
function formatTokens(tokens: number): string {
  return tokens >= 1_000 ? `${(tokens / 1_000).toFixed(tokens >= 10_000 ? 0 : 1)}k` : String(tokens);
}
```

- [ ] **Step 3: Verify Task 4**

Run:

```bash
node --import tsx --test test/multi-agent-render.test.ts
pnpm check
```

Expected: tests PASS and typecheck exits 0, subject only to the recorded baseline.

## Task 5: Show and cancel manual `/subagent` runs

**Files:**

- Modify: `src/pi/multi-agent-commands.ts`
- Modify: `test/multi-agent-commands.test.ts`

- [ ] **Step 1: Extend the command fixture for live UI**

Capture these values in `commandFixture()`:

```ts
const widgets: Array<{ key: string; content: unknown }> = [];
const messageRenderers = new Map<string, (...args: any[]) => any>();
let terminalInput: ((data: string) => { consume?: boolean } | undefined) | undefined;
```

Add to the Pi fake:

```ts
registerMessageRenderer(type: string, renderer: (...args: any[]) => any) { messageRenderers.set(type, renderer); },
```

Add to `commandContext.ui`:

```ts
setWidget(key: string, content: unknown) { widgets.push({ key, content }); },
onTerminalInput(handler: (data: string) => { consume?: boolean } | undefined) {
  terminalInput = handler;
  return () => { terminalInput = undefined; };
},
```

Change the helper signature to `commandFixture(order: string[] = [], options: { runError?: Error } = {})`. Expose `widgets`, `messageRenderers`, `press(data)`, `hasTerminalInput()`, and `cancelCalls`. Make the fake `run()` call `options.onEvent` with `started` and `progress`, hold a pending promise, set `activeBatchId`, and return a cancelled result when `cancelActiveBatch()` settles it; when `options.runError` exists, emit `started` and then reject with that exact error.

- [ ] **Step 2: Add the failing manual lifecycle test**

```ts
test("manual subagent shows a widget, consumes Esc, and leaves a history card", async () => {
  const fixture = commandFixture();
  const pending = fixture.commands.get("subagent")!.handler("scout inspect runtime", fixture.commandContext);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(fixture.widgets.some((entry) => entry.content !== undefined));
  assert.equal(fixture.press("x")?.consume, undefined);
  assert.equal(fixture.press("\u001b")?.consume, true);
  await pending;
  assert.equal(fixture.cancelCalls, 1);
  assert.equal(fixture.widgets.at(-1)?.content, undefined);
  assert.equal(fixture.messages.at(-1)?.message.customType, "sakura-subagent-result");
  assert.ok(fixture.messageRenderers.has("sakura-subagent-result"));
});

test("manual subagent clears listeners, timers, and widget after failure", async () => {
  const fixture = commandFixture([], { runError: new Error("provider failed") });
  await fixture.commands.get("subagent")!.handler("scout inspect runtime", fixture.commandContext);
  assert.equal(fixture.widgets.at(-1)?.content, undefined);
  assert.equal(fixture.hasTerminalInput(), false);
  assert.match(fixture.notifications.at(-1)?.message ?? "", /provider failed/u);
  assert.equal(fixture.messages.at(-1)?.message.customType, "sakura-subagent-result");
});
```

Run: `node --import tsx --test test/multi-agent-commands.test.ts`

Expected: FAIL because the command has no renderer, Widget, event callback, or input listener.

- [ ] **Step 3: Register the history renderer**

In `src/pi/multi-agent-commands.ts`, import `createMultiAgentProgress`, `createMultiAgentComponent`, and `createMultiAgentMessageRenderer`. Immediately after the feature-enabled guard in `registerMultiAgentCommands`, add:

```ts
pi.registerMessageRenderer("sakura-subagent-result", createMultiAgentMessageRenderer());
```

- [ ] **Step 4: Add the manual progress lifecycle**

After parsing and model/gate validation, create one normalized task and controller:

```ts
const task = { id: `${parsed.role}-manual`, role: parsed.role, task: parsed.task, dependsOn: [] };
let widgetKey: string | undefined;
let cancellationRequested = false;
const progress = createMultiAgentProgress([task], (details) => {
  if (!widgetKey) return;
  ctx.ui.setWidget(widgetKey, (_tui, theme) => createMultiAgentComponent(details, false, theme), { placement: "aboveEditor" });
});
const stopInput = ctx.ui.onTerminalInput((data) => {
  if (data !== "\u001b") return undefined;
  if (!cancellationRequested) {
    cancellationRequested = true;
    void context.multiAgent!.cancelActiveBatch("用户取消子 Agent 批次").catch((error) => {
      ctx.ui.notify(`子 Agent 批次取消失败：${sanitizeText(errorMessage(error))}`, "error");
    });
  }
  return { consume: true };
});
```

Pass `request: { tasks: [task] }` and `onEvent: progress.onEvent` to the existing coordinator call. Capture the returned promise before awaiting, then set:

```ts
widgetKey = `sakura-subagents:${context.multiAgent!.activeBatchId ?? task.id}`;
progress.publishNow();
```

On success, use the terminal view as message details while preserving the structured result as content:

```ts
const details = progress.finish(result);
pi.sendMessage({ customType: "sakura-subagent-result", content: JSON.stringify(result), display: true, details }, { deliverAs: "nextTurn", triggerTurn: false });
```

If coordinator execution throws after progress starts, call `progress.fail(sanitizeText(errorMessage(error)))` and send one display-only failure card with that view before notifying. Parse, model, or phase-gate failures that happen before the controller exists remain notifications only.

Always clean up in `finally`:

```ts
stopInput();
progress.dispose();
if (widgetKey) ctx.ui.setWidget(widgetKey, undefined, { placement: "aboveEditor" });
```

Only exact `"\u001b"` is consumed; all other input remains untouched.

- [ ] **Step 5: Verify Task 5**

Run:

```bash
node --import tsx --test \
  test/multi-agent-commands.test.ts \
  test/multi-agent-render.test.ts \
  test/multi-agent-coordinator.test.ts \
  test/multi-agent-lifecycle.test.ts
pnpm check
```

Expected: tests PASS and typecheck exits 0, subject only to the recorded baseline.

## Task 6: Full verification and whole-diff review

**Files:**

- Verify only; do not add implementation scope.

- [ ] **Step 1: Run all focused Multi-Agent tests**

Run:

```bash
node --import tsx --test test/multi-agent-*.test.ts test/tool-port.test.ts
```

Expected: all focused tests PASS.

- [ ] **Step 2: Run repository checks**

Run:

```bash
pnpm check
pnpm test
pnpm test:tui
pnpm build
```

Expected: all commands exit 0. `pnpm test:tui` verifies unchanged OpenTUI behavior even though no OpenTUI files are modified.

- [ ] **Step 3: Verify scope mechanically**

Run:

```bash
git status --short
git diff --name-only -- \
  src/pi/multi-agent-activity.ts \
  src/pi/multi-agent-progress.ts \
  src/pi/multi-agent-session.ts \
  src/pi/multi-agent-render.ts \
  src/pi/multi-agent-commands.ts \
  src/pi/register-tools.ts \
  src/sakura/features/multi-agent/tool.ts \
  test/multi-agent-activity.test.ts \
  test/multi-agent-progress.test.ts \
  test/multi-agent-session.test.ts \
  test/multi-agent-tool.test.ts \
  test/multi-agent-render.test.ts \
  test/multi-agent-commands.test.ts \
  test/multi-agent-integration.test.ts
git diff --check
```

Expected: feature changes are limited to the listed files; no path under `src/sakura/tui/` appears in this feature diff. Existing unrelated dirty files remain present and untouched.

- [ ] **Step 4: Perform manual Pi TUI acceptance**

Run `pnpm build`, then start the built CLI with `node bin/sakura.js --tui pi`. Run one automatic Scout and one manual `/subagent scout ...` task that each last at least ten seconds. Confirm:

1. The compact card shows current action and increasing elapsed time without `Ctrl+O`.
2. `Ctrl+O` shows model, thinking level, turns, Token usage, selection reason, summary, and evidence.
3. The manual Widget disappears after completion and leaves a history card.
4. Pressing `Esc` cancels the full active batch and leaves a cancelled terminal state.
5. No hidden reasoning or raw tool output appears.

- [ ] **Step 5: Present the complete feature diff and request commit authorization**

Show the user the complete diff for only the feature files listed in Step 3, plus all verification results. Do not stage or commit before the user explicitly approves.

- [ ] **Step 6: Commit only after explicit approval**

After approval, stage only the feature files named in Step 3, run `git diff --cached --check`, and inspect the complete cached diff. Then commit:

```bash
git commit -m "feat: show live Pi TUI subagent progress"
```

Do not push or merge without separate user authorization.
