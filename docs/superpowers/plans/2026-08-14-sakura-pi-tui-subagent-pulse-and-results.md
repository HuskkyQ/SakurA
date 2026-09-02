# Sakura Pi TUI Subagent Pulse and Complete Results Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make a running Subagent's current activity pulse once per elapsed second and show every terminal summary or failure reason completely in Sakura's Pi TUI.

**Architecture:** Keep animation state inside `MultiAgentProgressController` as a transient view-only boolean, with the existing one-second heartbeat producing an immediate pulse frame and a fixed 180ms recovery frame. Keep presentation inside the shared Pi TUI renderer: queued/running tasks remain single-line, while terminal and expanded fields use ANSI-aware width wrapping and semantic tones. Do not change scheduling, model selection, budgets, permissions, traces, model context, or Sakura OpenTUI.

**Tech Stack:** TypeScript, Node.js 22 `node:test` mock timers, `@earendil-works/pi-tui` (`wrapTextWithAnsi`, `truncateToWidth`, `visibleWidth`), Pi extension renderers, pnpm.

---

## Execution constraints

- Work only in `/Users/sevan/ai-tasks/pi-agent/sakura`; do not create or use a worktree.
- Preserve every unrelated dirty or untracked file in the checkout.
- The already implemented immediate-result/budget-reason fix is a separate pending patch in:
  - `src/pi/multi-agent-commands.ts`
  - `src/sakura/features/multi-agent/scheduler.ts`
  - `test/multi-agent-commands.test.ts`
  - `test/multi-agent-scheduler.test.ts`
- Do not stage those four files with this UI feature unless the user separately approves combining them.
- Before every commit, show the complete intended diff and obtain explicit commit approval. Pushing remains a separate approval.

## File map

- Modify `src/pi/multi-agent-progress.ts`: own transient `activityPulse` state, fixed 180ms recovery timers, heartbeat publication, and timer cleanup.
- Modify `test/multi-agent-progress.test.ts`: deterministically verify pulse start/recovery and cleanup using Node mock timers.
- Modify `src/pi/multi-agent-render.ts`: style only the current activity during a pulse and wrap terminal/default/expanded fields without truncation.
- Modify `test/multi-agent-render.test.ts`: verify local pulse styling, complete narrow-width terminal output, semantic tones, expanded metadata, and line widths.
- Do not modify OpenTUI files under `src/sakura/tui/` or `test/tui/`.

### Task 1: Add deterministic pulse state to the Progress Controller

**Files:**
- Modify: `src/pi/multi-agent-progress.ts`
- Test: `test/multi-agent-progress.test.ts`

- [ ] **Step 1: Write the failing heartbeat pulse test**

Add a test that freezes Date and timer progression. It must observe two distinct snapshots: `true` at the one-second heartbeat and `false` exactly 180ms later.

```ts
test("pulses running activity once per heartbeat and restores it after 180ms", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1_000 });
  const snapshots: any[] = [];
  const progress = createMultiAgentProgress(
    tasks.slice(0, 1),
    (snapshot) => snapshots.push(snapshot),
  );
  t.after(() => progress.dispose());

  progress.onEvent({ type: "started", taskId: "runtime", selection });
  snapshots.length = 0;

  t.mock.timers.tick(1_000);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0]?.tasks[0]?.activityPulse, true);
  assert.equal(snapshots[0]?.updatedAt, 2_000);

  t.mock.timers.tick(179);
  assert.equal(snapshots.length, 1);

  t.mock.timers.tick(1);
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots[1]?.tasks[0]?.activityPulse, false);
  assert.equal(snapshots[1]?.updatedAt, 2_180);
});
```

- [ ] **Step 2: Run the focused test and verify the red state**

Run:

```bash
node --import tsx --test --test-name-pattern="pulses running activity" test/multi-agent-progress.test.ts
```

Expected: FAIL because `activityPulse` is absent and the existing heartbeat emits only one ordinary throttled snapshot.

- [ ] **Step 3: Write failing terminal and disposal cleanup tests**

Add coverage proving queued and terminal tasks never pulse, a terminal event cancels a pending recovery callback, and `fail()`/`dispose()` stop all later animation frames.

```ts
test("never pulses queued or terminal tasks and clears recovery timers", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1_000 });
  const snapshots: any[] = [];
  const progress = createMultiAgentProgress(tasks, (snapshot) => snapshots.push(snapshot));
  t.after(() => progress.dispose());

  progress.onEvent({ type: "started", taskId: "runtime", selection });
  snapshots.length = 0;
  t.mock.timers.tick(1_000);

  assert.equal(snapshots.at(-1)?.tasks[0]?.activityPulse, true);
  assert.notEqual(snapshots.at(-1)?.tasks[1]?.activityPulse, true);

  progress.onEvent({
    type: "completed",
    taskId: "runtime",
    result: {
      taskId: "runtime",
      role: "scout",
      status: "completed",
      summary: "done",
      evidence: [],
      risks: [],
      recommendations: [],
      usage: { turns: 1, tokens: 10, elapsedMs: 1_050 },
      selection,
    },
  });
  const afterTerminal = snapshots.length;
  assert.equal(progress.snapshot().tasks[0]?.activityPulse, false);

  t.mock.timers.tick(2_000);
  assert.equal(snapshots.slice(afterTerminal).every((snapshot) => snapshot.tasks[0]?.activityPulse !== true), true);
});

test("fail and dispose clear pulse timers without publishing stale frames", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1_000 });
  const failedSnapshots: any[] = [];
  const failed = createMultiAgentProgress(tasks.slice(0, 1), (snapshot) => failedSnapshots.push(snapshot));
  failed.onEvent({ type: "started", taskId: "runtime", selection });
  t.mock.timers.tick(1_000);
  failed.fail("provider failed");
  const afterFail = failedSnapshots.length;
  t.mock.timers.tick(2_000);
  assert.equal(failedSnapshots.length, afterFail);
  assert.equal(failed.snapshot().tasks[0]?.activityPulse, false);
  failed.dispose();

  const disposedSnapshots: any[] = [];
  const disposed = createMultiAgentProgress(tasks.slice(0, 1), (snapshot) => disposedSnapshots.push(snapshot));
  disposed.onEvent({ type: "started", taskId: "runtime", selection });
  t.mock.timers.tick(1_000);
  disposed.dispose();
  const afterDispose = disposedSnapshots.length;
  t.mock.timers.tick(2_000);
  assert.equal(disposedSnapshots.length, afterDispose);
});

test("stops animation publication when the UI publisher throws", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1_000 });
  let calls = 0;
  const progress = createMultiAgentProgress(tasks.slice(0, 1), () => {
    calls += 1;
    throw new Error("widget unavailable");
  });

  progress.onEvent({ type: "started", taskId: "runtime", selection });
  assert.equal(calls, 1);
  assert.equal(progress.snapshot().tasks[0]?.activityPulse, false);

  progress.onEvent({
    type: "completed",
    taskId: "runtime",
    result: {
      taskId: "runtime",
      role: "scout",
      status: "completed",
      summary: "done despite UI failure",
      evidence: [],
      risks: [],
      recommendations: [],
      usage: { turns: 1, tokens: 10, elapsedMs: 20 },
      selection,
    },
  });
  assert.equal(progress.snapshot().tasks[0]?.status, "completed");

  t.mock.timers.tick(2_000);
  assert.equal(calls, 1);
  progress.dispose();
});
```

The first cleanup assertion allows the batch header heartbeat to continue while another task remains queued, but it must never reanimate the completed task.

- [ ] **Step 4: Implement the minimal transient pulse lifecycle**

Add the view-only field. Do not add it to Sakura's `SubagentTask`, result schema, trace, or session messages.

```ts
export interface MultiAgentTaskView {
  taskId: string;
  role: SubagentRole;
  task: string;
  dependsOn: string[];
  status: SubagentStatus;
  activity?: string;
  activityPulse: boolean;
  // existing fields remain unchanged
}
```

Initialize `activityPulse: false` in every task view created from the input task list, so queued and newly started tasks have an explicit ordinary frame.

Inside `createMultiAgentProgress`, add one recovery timer per task and central cleanup helpers. Use the fixed design value; do not expose a user setting.

```ts
const pulseMs = 180;
const pulseTimers = new Map<MultiAgentTaskView, ReturnType<typeof setTimeout>>();
let heartbeat: ReturnType<typeof setInterval> | undefined;

const clearTaskPulse = (task: MultiAgentTaskView) => {
  const timer = pulseTimers.get(task);
  if (timer !== undefined) clearTimeout(timer);
  pulseTimers.delete(task);
  task.activityPulse = false;
};

const clearAllPulses = () => {
  for (const task of view.tasks) clearTaskPulse(task);
};

const clearPublishingTimers = () => {
  if (heartbeat !== undefined) clearInterval(heartbeat);
  heartbeat = undefined;
  if (pending !== undefined) clearTimeout(pending);
  pending = undefined;
  clearAllPulses();
};
```

Add `let publishingStopped = false` beside `disposed`. Make `flush()` stop only the UI publisher when the publisher throws, so animation failure cannot change subsequent task-state aggregation.

```ts
const flush = () => {
  if (disposed) return snapshot();
  if (pending !== undefined) clearTimeout(pending);
  pending = undefined;
  view.updatedAt = now();
  lastPublishedAt = view.updatedAt;
  const next = snapshot();
  if (publishingStopped) return next;
  try {
    publish(next);
  } catch {
    publishingStopped = true;
    clearPublishingTimers();
  }
  return next;
};
```

Update `schedule()` and `pulseRunningTasks()` to return immediately when either `disposed` or `publishingStopped` is true. `onEvent()`, `finish()`, and `fail()` must still aggregate the final state after publication stops.

Replace the ordinary heartbeat with a pulse cycle that bypasses the 250ms event throttle for both frames.

```ts
const pulseRunningTasks = () => {
  if (disposed) return;
  const running = view.tasks.filter((task) => task.status === "running");
  if (running.length === 0) {
    schedule();
    return;
  }

  for (const task of running) {
    clearTaskPulse(task);
    task.activityPulse = true;
  }
  flush();
  if (disposed || publishingStopped) return;

  for (const task of running) {
    const timer = setTimeout(() => {
      pulseTimers.delete(task);
      if (disposed || task.status !== "running") return;
      task.activityPulse = false;
      flush();
    }, pulseMs);
    pulseTimers.set(task, timer);
  }
};

heartbeat = setInterval(pulseRunningTasks, heartbeatMs);
```

Call `clearTaskPulse(task)` whenever an event changes a task to `queued`, `completed`, `failed`, or `blocked`. Call `clearPublishingTimers()` at the start of `finish()` and `fail()`, then call `flush()` once for the final snapshot; this stops both heartbeat and recovery frames after a terminal batch. In `dispose()`, set `disposed = true` and call `clearPublishingTimers()` instead of separately clearing only the heartbeat and throttle timer.

- [ ] **Step 5: Run the Progress Controller suite**

Run:

```bash
node --import tsx --test test/multi-agent-progress.test.ts
```

Expected: all Progress Controller tests PASS, including existing coalescing and sanitization tests.

- [ ] **Step 6: Review the Task 1 diff before any commit**

Run:

```bash
git diff -- src/pi/multi-agent-progress.ts test/multi-agent-progress.test.ts
```

Expected: only transient view animation, cleanup, and its tests. No scheduler, trace, model-context, OpenTUI, or user-config changes.

- [ ] **Step 7: Commit only after explicit user approval**

```bash
git add src/pi/multi-agent-progress.ts test/multi-agent-progress.test.ts
git commit -m "feat: pulse running subagent activity"
```

### Task 2: Highlight only the running activity text

**Files:**
- Modify: `src/pi/multi-agent-render.ts`
- Test: `test/multi-agent-render.test.ts`

- [ ] **Step 1: Write the failing local-style test**

Use visible marker strings only in this targeted test so it can prove which segment receives the accent. Keep the existing no-op theme for width tests.

```ts
test("highlights only running activity during a pulse", () => {
  const markedTheme = {
    fg: (tone: string, value: string) => tone === "accent" ? `<accent>${value}</accent>` : value,
    bold: (value: string) => `<bold>${value}</bold>`,
  } as any;
  const pulsing: MultiAgentView = {
    ...details,
    tasks: [{ ...details.tasks[0]!, activityPulse: true }],
  };

  const output = renderMultiAgentLines(pulsing, false, 160, markedTheme).join("\n");
  assert.match(output, /<accent><bold>正在读取 src\/pi\/runtime\.ts<\/bold><\/accent>/u);
  assert.doesNotMatch(output, /<accent><bold>●|00:18<\/bold><\/accent>/u);

  const ordinary = renderMultiAgentLines(details, false, 160, markedTheme).join("\n");
  assert.doesNotMatch(ordinary, /<accent>/u);
});
```

Also add one terminal assertion so stale `activityPulse: true` can never style a completed row:

```ts
const terminalPulse: MultiAgentView = {
  ...pulsing,
  status: "completed",
  tasks: [{ ...pulsing.tasks[0]!, status: "completed", summary: "done", finishedAt: 19_000 }],
};
assert.doesNotMatch(renderMultiAgentLines(terminalPulse, false, 160, markedTheme).join("\n"), /<accent>/u);
```

- [ ] **Step 2: Run the targeted test and verify the red state**

Run:

```bash
node --import tsx --test --test-name-pattern="highlights only running activity" test/multi-agent-render.test.ts
```

Expected: FAIL because the renderer currently ignores `activityPulse`.

- [ ] **Step 3: Compose the running row from independently styled segments**

Import `wrapTextWithAnsi` and `visibleWidth` now because Task 3 will use the same renderer primitives; keep `truncateToWidth` for compact rows.

```ts
import {
  Text,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
} from "@earendil-works/pi-tui";
```

For queued/running rows, style only `action` when all three conditions hold: running status, `activityPulse === true`, and non-empty activity.

```ts
const activity = task.status === "queued"
  ? task.activity ?? "等待启动"
  : task.activity ?? "正在运行…";
const renderedActivity = task.status === "running" && task.activityPulse === true && activity.length > 0
  ? theme.fg("accent", theme.bold(activity))
  : activity;
const compact = `  ${taskIcon(task.status)} ${roleLabel(task.role)} · ${task.taskId}  ${renderedActivity}${duration ? `  ${duration}` : ""}`;
```

Continue to pass the complete compact row through `truncateToWidth`. Do not use the ANSI blink sequence (`\u001b[5m`) anywhere.

- [ ] **Step 4: Run the renderer suite**

Run:

```bash
node --import tsx --test test/multi-agent-render.test.ts
```

Expected: all renderer tests PASS and the existing compact row remains one line.

- [ ] **Step 5: Review the Task 2 diff before any commit**

Run:

```bash
git diff -- src/pi/multi-agent-render.ts test/multi-agent-render.test.ts
```

Expected: only pulse-local styling and tests at this checkpoint.

- [ ] **Step 6: Commit only after explicit user approval**

```bash
git add src/pi/multi-agent-render.ts test/multi-agent-render.test.ts
git commit -m "feat: highlight subagent activity pulses"
```

### Task 3: Render complete terminal results and expanded metadata

**Files:**
- Modify: `src/pi/multi-agent-render.ts`
- Test: `test/multi-agent-render.test.ts`

- [ ] **Step 1: Write failing complete-summary and complete-reason tests**

Create a narrow terminal fixture with long unspaced text so the test can reconstruct the exact source without whitespace ambiguity.

```ts
test("wraps terminal summaries and reasons completely at narrow widths", () => {
  const summary = "第一段完整结果包含文件定位与职责说明第二段继续给出调用关系和最终结论";
  const reason = "模型服务暂时不可用请检查Provider配置后重新运行该任务";
  const terminal: MultiAgentView = {
    status: "partial",
    startedAt: 1_000,
    updatedAt: 28_000,
    tasks: [
      { taskId: "runtime", role: "scout", task: "inspect runtime", dependsOn: [], status: "completed", summary, startedAt: 1_000, finishedAt: 28_000 },
      { taskId: "plan", role: "planner", task: "plan changes", dependsOn: [], status: "failed", reason, startedAt: 2_000, finishedAt: 28_000 },
    ],
  };

  const lines = renderMultiAgentLines(terminal, false, 32, theme);
  const output = lines.join("\n");
  assert.match(output, /Scout · runtime.*已完成/u);
  assert.match(output, /Planner · plan.*执行失败/u);
  assert.equal(lines.every((line) => visibleWidth(line) <= 32), true);
  assert.equal(readWrappedField(lines, "结果："), summary);
  assert.equal(readWrappedField(lines, "原因："), reason);
});
```

Add this test helper beside the fixtures. It collects a labeled line and its indented continuation lines until the next status or labeled field.

```ts
function readWrappedField(lines: readonly string[], label: string): string {
  const start = lines.findIndex((line) => line.includes(label));
  assert.notEqual(start, -1);
  const collected: string[] = [];
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (index > start && /^  [✓✗⊘●○]/u.test(line)) break;
    const plain = line.replace(/^\s+/u, "").replace(index === start ? new RegExp(`^${label}`, "u") : /^/u, "");
    if (index > start && /^(结果|原因|task|model|usage|reason|evidence)[：:]/u.test(plain)) break;
    collected.push(plain);
  }
  return collected.join("");
}
```

- [ ] **Step 2: Write failing expanded-view and semantic-tone tests**

The expanded view must append metadata and evidence, but the summary must occur only once.

```ts
test("expands metadata and evidence without repeating the terminal summary", () => {
  const summary = "complete result";
  const terminal: MultiAgentView = {
    status: "completed",
    startedAt: 1_000,
    updatedAt: 4_000,
    tasks: [{
      taskId: "runtime",
      role: "scout",
      task: "inspect runtime integration and lifecycle",
      dependsOn: [],
      status: "completed",
      summary,
      startedAt: 1_000,
      finishedAt: 4_000,
      selection: { tier: "light", model: "test/model", thinking: "low", reason: "automatic difficulty" },
      usage: { turns: 2, tokens: 1_200, elapsedMs: 3_000 },
      evidence: [{ file: "src/pi/multi-agent-progress.ts", symbol: "createMultiAgentProgress", reason: "owns progress snapshots and heartbeat publication" }],
    }],
  };

  const output = renderMultiAgentLines(terminal, true, 48, theme).join("\n");
  assert.equal(output.split(summary).length - 1, 1);
  assert.match(output, /inspect runtime integration/u);
  assert.match(output, /light.*test\/model.*low/u);
  assert.match(output, /2 turns.*1\.2k tokens.*00:03/u);
  assert.match(output, /automatic difficulty/u);
  assert.match(output, /multi-agent-progress\.ts/u);
  assert.match(output, /createMultiAgentProgress/u);
});
```

Use a marker theme to prove semantic coloring remains distinct:

```ts
test("uses success, error, warning, and muted terminal tones", () => {
  const tones: string[] = [];
  const toneTheme = {
    fg: (tone: string, value: string) => { tones.push(tone); return value; },
    bold: (value: string) => value,
  } as any;
  const terminal: MultiAgentView = {
    status: "partial",
    startedAt: 1_000,
    updatedAt: 2_000,
    tasks: [
      { taskId: "done", role: "scout", task: "done", dependsOn: [], status: "completed", summary: "ok" },
      { taskId: "failed", role: "planner", task: "failed", dependsOn: [], status: "failed", reason: "bad" },
      { taskId: "timeout", role: "scout", task: "timeout", dependsOn: [], status: "timeout", reason: "time limit" },
      { taskId: "blocked", role: "reviewer", task: "blocked", dependsOn: ["failed"], status: "blocked", reason: "等待失败的依赖：failed" },
      { taskId: "cancelled", role: "scout", task: "cancelled", dependsOn: [], status: "cancelled", reason: "用户取消" },
    ],
  };

  renderMultiAgentLines(terminal, false, 80, toneTheme);
  assert.equal(tones.includes("success"), true);
  assert.equal(tones.includes("error"), true);
  assert.equal(tones.includes("warning"), true);
  assert.equal(tones.includes("muted"), true);
});

test("keeps compact and wrapped output inside every requested width", () => {
  const terminal: MultiAgentView = {
    status: "completed",
    startedAt: 1_000,
    updatedAt: 2_000,
    tasks: [{
      taskId: "runtime",
      role: "scout",
      task: "inspect runtime",
      dependsOn: [],
      status: "completed",
      summary: "完整结果必须在极窄终端中继续折行而不能溢出",
    }],
  };

  for (const width of [1, 2, 8, 32, 44, 48, 80, 120, 160]) {
    const lines = renderMultiAgentLines(terminal, true, width, theme);
    assert.equal(lines.every((line) => visibleWidth(line) <= width), true, `width ${width}`);
  }
});
```

- [ ] **Step 3: Run the new terminal tests and verify the red state**

Run:

```bash
node --import tsx --test --test-name-pattern="wraps terminal|expands metadata|uses success" test/multi-agent-render.test.ts
```

Expected: FAIL because terminal summaries currently share the status line, are truncated, and are repeated in expanded mode.

- [ ] **Step 4: Add a width-safe wrapped-field helper**

Represent renderer output as lines that explicitly state whether they are compact/truncated or already wrapped.

```ts
type LineTone = "success" | "error" | "warning" | "muted" | "toolTitle";
type RenderLine = { text: string; tone?: LineTone; compact?: boolean };

function pushWrappedField(
  lines: RenderLine[],
  prefix: string,
  value: string,
  width: number,
  tone?: LineTone,
): void {
  const prefixWidth = visibleWidth(prefix);
  if (prefixWidth >= width) {
    for (const text of wrapTextWithAnsi(`${prefix}${value}`, width)) {
      lines.push({ text, ...(tone === undefined ? {} : { tone }) });
    }
    return;
  }

  const chunks = wrapTextWithAnsi(value, Math.max(1, width - prefixWidth));
  const continuation = " ".repeat(prefixWidth);
  for (const [index, chunk] of chunks.entries()) {
    lines.push({
      text: `${index === 0 ? prefix : continuation}${chunk}`,
      ...(tone === undefined ? {} : { tone }),
    });
  }
}
```

Render `compact` lines with `truncateToWidth`; do not apply it to lines produced by `pushWrappedField`.

```ts
return lines.map(({ text, tone, compact }) => {
  const visible = compact === true ? truncateToWidth(text, availableWidth) : text;
  if (!tone) return visible;
  return theme.fg(tone, tone === "toolTitle" ? theme.bold(visible) : visible);
});
```

The fallback branch for `prefixWidth >= width` guarantees width 1 still makes progress and never produces a line wider than the terminal.

- [ ] **Step 5: Split compact and terminal task layouts**

Keep queued/running tasks single-line and mark those rows as `compact: true`. For a terminal task, emit a compact status row with `statusLabel(task.status)`, then a fully wrapped default field.

```ts
const terminal = !["queued", "running"].includes(task.status);
const tone: LineTone | undefined = task.status === "completed" ? "success"
  : task.status === "failed" || task.status === "timeout" ? "error"
    : task.status === "blocked" ? "warning"
      : task.status === "cancelled" ? "muted"
        : undefined;

if (!terminal) {
  // Build the pulse-aware compact row from Task 2.
  lines.push({ text: compact, compact: true });
  continue;
}

lines.push({
  text: `  ${taskIcon(task.status)} ${roleLabel(task.role)} · ${task.taskId}  ${statusLabel(task.status)}${duration ? `  ${duration}` : ""}`,
  ...(tone === undefined ? {} : { tone }),
  compact: true,
});

const value = task.status === "completed"
  ? task.summary ?? "已完成"
  : task.reason ?? task.summary ?? statusLabel(task.status);
pushWrappedField(lines, task.status === "completed" ? "    结果：" : "    原因：", value, availableWidth, tone);
```

For each terminal task, preserve the input order from `details.tasks`; this naturally shows every task's complete result in a multi-task batch.

- [ ] **Step 6: Wrap expanded fields without repeating summary**

After the default terminal field, append only the extra fields. Use the same helper for every value; do not add an expanded `summary` field.

```ts
if (expanded) {
  pushWrappedField(lines, "      task: ", task.task, availableWidth);
  if (task.selection) {
    pushWrappedField(
      lines,
      "      model: ",
      `${task.selection.tier} · ${task.selection.model} · ${task.selection.thinking}`,
      availableWidth,
    );
    pushWrappedField(lines, "      reason: ", task.selection.reason, availableWidth, "muted");
  }
  if (task.usage) {
    pushWrappedField(
      lines,
      "      usage: ",
      `${task.usage.turns} turns · ${formatTokens(task.usage.tokens)} tokens · ${formatClock(task.usage.elapsedMs)}`,
      availableWidth,
      "muted",
    );
  }
  for (const evidence of task.evidence ?? []) {
    pushWrappedField(
      lines,
      "      evidence: ",
      `${evidence.file}${evidence.symbol ? ` · ${evidence.symbol}` : ""} — ${evidence.reason}`,
      availableWidth,
    );
  }
}
```

Queued/running tasks may still show task/model/usage in expanded mode, but must not show a terminal result field until they reach a terminal status.

- [ ] **Step 7: Run all renderer tests**

Run:

```bash
node --import tsx --test test/multi-agent-render.test.ts
```

Expected: all renderer tests PASS. Every line at widths 1, 32, 44, 48, 80, 120, and 160 has visible width less than or equal to the requested width.

- [ ] **Step 8: Review the Task 3 diff before any commit**

Run:

```bash
git diff -- src/pi/multi-agent-render.ts test/multi-agent-render.test.ts
```

Expected: terminal layout and wrapping only; no raw model stream, hidden reasoning, trace data, budget, scheduler, or OpenTUI changes.

- [ ] **Step 9: Commit only after explicit user approval**

```bash
git add src/pi/multi-agent-render.ts test/multi-agent-render.test.ts
git commit -m "feat: show complete subagent results"
```

### Task 4: Run regressions and perform Pi TUI acceptance

**Files:**
- Verify: `src/pi/multi-agent-progress.ts`
- Verify: `src/pi/multi-agent-render.ts`
- Verify: `test/multi-agent-progress.test.ts`
- Verify: `test/multi-agent-render.test.ts`
- Verify separately: pending immediate-result/budget-reason patch in its four existing dirty files

- [ ] **Step 1: Run the focused Multi-Agent tests**

```bash
node --import tsx --test \
  test/multi-agent-progress.test.ts \
  test/multi-agent-render.test.ts \
  test/multi-agent-commands.test.ts \
  test/multi-agent-scheduler.test.ts
```

Expected: all focused tests PASS. This verifies the UI feature against the separate pending immediate-result and budget-reason fixes without staging them together.

- [ ] **Step 2: Run the full automated regression suite**

```bash
pnpm test
pnpm test:tui
pnpm check
pnpm build
```

Expected:

- all Node tests PASS;
- all OpenTUI tests PASS unchanged;
- TypeScript reports no errors;
- production build completes successfully.

- [ ] **Step 3: Confirm the feature diff and repository boundaries**

```bash
git diff --check
git diff --stat -- \
  src/pi/multi-agent-progress.ts \
  src/pi/multi-agent-render.ts \
  test/multi-agent-progress.test.ts \
  test/multi-agent-render.test.ts
git status --short
```

Expected: no whitespace errors; the UI patch touches exactly four intended files; unrelated dirty/untracked files remain present and unstaged.

- [ ] **Step 4: Perform manual Pi TUI acceptance**

Build and launch only the Pi frontend:

```bash
pnpm build
node bin/sakura.js --tui pi
```

In the TUI:

1. Run `/subagent scout "分析 src/pi/multi-agent-progress.ts 的职责和调用关系"`.
2. Confirm the activity text alone brightens once per second for about 180ms.
3. Confirm the status dot, task identity, elapsed time, and row background do not pulse.
4. Confirm terminal state stops the pulse immediately.
5. Confirm the default result card shows the complete wrapped result.
6. Press `Ctrl+O` and confirm task, model/tier/thinking, usage, selection reason, and all evidence appear without a second copy of the summary.
7. Narrow the terminal and repeat; no line may overflow and the result must remain complete.
8. Cancel a run and test an invalid provider; cancelled output is muted, while failure is error-colored with the complete reason.

- [ ] **Step 5: Present the complete intended diff and request commit approval**

If Tasks 1-3 were intentionally left uncommitted for a single review gate, show:

```bash
git diff -- \
  src/pi/multi-agent-progress.ts \
  src/pi/multi-agent-render.ts \
  test/multi-agent-progress.test.ts \
  test/multi-agent-render.test.ts
```

Do not stage, commit, or push until the user explicitly approves each action.

## Completion criteria

- Each elapsed second produces an observable `activityPulse=true` frame followed 180ms later by `false` for running tasks only.
- Only the current activity text receives accent/bold styling; no ANSI blink code is emitted.
- Every terminal task shows a status row plus a complete wrapped summary or reason by default.
- Expanded mode shows task/model/thinking/usage/selection reason/evidence exactly once and never exposes hidden reasoning or raw tool streams.
- All visible lines fit the current terminal width, including width 1.
- Terminal transitions, `finish()`, `fail()`, publisher failure, and `dispose()` leave no stale pulse timers or frames.
- Focused tests, full Node tests, OpenTUI tests, typecheck, build, and manual Pi TUI acceptance all pass.
- Only the four intended UI files are staged for this feature; commit and push remain separately approved operations.
