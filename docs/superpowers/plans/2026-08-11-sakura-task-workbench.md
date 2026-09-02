# Sakura 任务交付工作台 TUI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将 Sakura OpenTUI 从“对话优先”调整为可持续显示交付阶段的任务工作台，同时保持 Pi Agent Loop、Node Runtime Host、协议和 Pi TUI 不变。

**Architecture:** 用纯函数把现有 `TaskSnapshot` 投影为六阶段工作台模型；用独立的 `task-rail` 组件渲染阶段摘要和按需详情；在 `app.ts` 中用响应式工作区把任务轨道、对话、Working 状态和底部 Composer 组合起来。首期不扩展协议，测试/Git 没有数据时明确显示“待接入”。

**Tech Stack:** TypeScript、OpenTUI、Bun test、Node test、现有 JSONL `TaskSnapshot` 协议。

---

## 文件边界

### 新建文件

- `src/sakura/tui/opentui/task-phases.ts`：`TaskSnapshot` 到六阶段视图模型的纯函数投影。
- `src/sakura/tui/opentui/workbench-layout.ts`：100 列响应式断点和布局模式判断。
- `src/sakura/tui/opentui/theme.ts`：Sakura TUI 独立颜色 token，供主要工作台组件复用。
- `src/sakura/tui/opentui/components/task-rail.ts`：宽屏任务轨道、窄屏阶段栏、阶段选择和详情展开。
- `test/tui/task-phases.test.ts`：阶段投影边界测试。
- `test/tui/workbench-layout.test.ts`：响应式断点和 Sakura token 测试。
- `test/tui/task-rail.test.ts`：任务轨道渲染和交互测试。
- `test/tui/opentui-task-workbench.test.ts`：工作台布局和 App 级回归测试。

### 修改文件

- `src/sakura/tui/opentui/app.ts`：以工作区容器替换旧任务条的纵向排列；接入响应式布局、阶段选择、`Ctrl+K` 和 `Ctrl+Arrow`。
- `src/sakura/tui/opentui/components/transcript.ts`：采用 Sakura token，保持消息/工具卡片顺序和滚动行为。
- `src/sakura/tui/opentui/components/tool-card.ts`：采用 Sakura token，工具卡片继续默认折叠。
- `src/sakura/tui/opentui/components/status-strip.ts`：采用 Sakura token，保留模型、排队和 Working 摘要。
- `src/sakura/tui/opentui/components/composer.ts`：采用 Sakura token，保持固定底部和多行输入行为。
- `test/tui/opentui-workspace.test.ts`：从 `task-strip` 迁移到 `task-rail` 的局部测试。
- `test/tui/opentui-bootstrap.test.ts`：补充 100 列断点下的 resize 回归。

### 删除文件

- `src/sakura/tui/opentui/components/task-strip.ts`：所有引用迁移到 `task-rail.ts` 后删除，避免旧任务条和新任务轨道同时呈现。

### 明确不修改

- `src/sakura/tui/protocol/schema.ts`：首期不增加 `TaskSnapshot` 字段。
- `src/sakura/tui/host/*`、`src/sakura/workflow/*`：不把 UI 重排扩展成后端状态或门禁改造。
- Pi TUI、Pi Agent Loop、Node Runtime Host、会话格式和工具执行路径。

## Task 1: 建立可测试的阶段投影模型

**Files:**

- Create: `src/sakura/tui/opentui/task-phases.ts`
- Test: `test/tui/task-phases.test.ts`

- [x] **Step 1: 写阶段投影的失败测试**

在 `test/tui/task-phases.test.ts` 中写以下四组测试，先只导入尚不存在的 `projectTaskWorkbench`：

```ts
import assert from "node:assert/strict";
import test from "node:test";

import { projectTaskWorkbench } from "../../src/sakura/tui/opentui/task-phases.js";

test("没有 TaskSnapshot 时隐藏任务工作台", () => {
  const model = projectTaskWorkbench(undefined);
  assert.equal(model.visible, false);
  assert.equal(model.phases.length, 6);
  assert.ok(model.phases.every((phase) => phase.status === "unavailable"));
});

test("intake 阶段选中需求，其余阶段保持等待或待接入", () => {
  const model = projectTaskWorkbench({
    stage: "awaiting_requirements_confirmation",
    review: "not_started",
    changedFileCount: 0,
  });
  assert.equal(model.visible, true);
  assert.equal(model.selectedPhase, "requirements");
  assert.equal(model.phases.find((phase) => phase.id === "requirements")?.status, "current");
  assert.equal(model.phases.find((phase) => phase.id === "tests")?.status, "unavailable");
  assert.match(model.phases.find((phase) => phase.id === "requirements")?.details.join("\n") ?? "", /not_started/u);
});

test("implementing 阶段保留当前步骤、Review 和变更文件证据", () => {
  const model = projectTaskWorkbench({
    stage: "implementing",
    activeStep: "补充 OpenTUI 测试",
    review: "findings",
    changedFileCount: 3,
  });
  assert.equal(model.selectedPhase, "implementation");
  assert.equal(model.phases.find((phase) => phase.id === "implementation")?.status, "current");
  const details = model.phases.find((phase) => phase.id === "implementation")?.details.join("\n") ?? "";
  assert.match(details, /补充 OpenTUI 测试/u);
  assert.match(details, /findings/u);
  assert.match(details, /3/u);
});

test("blocked 阶段只把门禁标记为 blocked，不伪造测试或 Git 完成", () => {
  const model = projectTaskWorkbench({
    stage: "blocked",
    review: "not_started",
    changedFileCount: 1,
  });
  assert.equal(model.phases.find((phase) => phase.id === "implementation")?.status, "blocked");
  assert.equal(model.phases.find((phase) => phase.id === "tests")?.status, "unavailable");
  assert.equal(model.phases.find((phase) => phase.id === "git_delivery")?.status, "unavailable");
});
```

- [x] **Step 2: 运行测试确认它因模块不存在而失败**

运行：

```bash
bun test test/tui/task-phases.test.ts
```

预期：FAIL，报错指向 `src/sakura/tui/opentui/task-phases.js` 尚未生成。

- [x] **Step 3: 实现最小纯函数和类型**

在 `src/sakura/tui/opentui/task-phases.ts` 中定义稳定的六阶段 ID、状态和投影函数。实现必须满足：

```ts
import type { TaskSnapshot } from "../protocol/schema.js";

export const TASK_PHASES = [
  { id: "requirements", label: "需求" },
  { id: "plan", label: "计划" },
  { id: "implementation", label: "实现" },
  { id: "review", label: "Review" },
  { id: "tests", label: "测试" },
  { id: "git_delivery", label: "Git 交付" },
] as const;

export type TaskPhaseId = (typeof TASK_PHASES)[number]["id"];
export type TaskPhaseStatus = "current" | "completed" | "pending" | "unavailable" | "blocked";

export interface TaskPhaseView {
  id: TaskPhaseId;
  label: string;
  status: TaskPhaseStatus;
  summary: string;
  details: readonly string[];
}

export interface TaskWorkbenchModel {
  visible: boolean;
  selectedPhase?: TaskPhaseId;
  phases: readonly TaskPhaseView[];
}

const CURRENT_PHASE_BY_STAGE: Readonly<Record<string, TaskPhaseId>> = {
  intake: "requirements",
  awaiting_requirements_confirmation: "requirements",
  implementing: "implementation",
  blocked: "implementation",
  completed: "git_delivery",
};

const PHASE_INDEX = new Map(TASK_PHASES.map((phase, index) => [phase.id, index]));

export function projectTaskWorkbench(snapshot: TaskSnapshot | undefined): TaskWorkbenchModel {
  if (snapshot === undefined) {
    return {
      visible: false,
      phases: TASK_PHASES.map((phase) => ({
        id: phase.id,
        label: phase.label,
        status: "unavailable",
        summary: "没有任务快照",
        details: ["当前会话尚未提供 Sakura 任务状态。"],
      })),
    };
  }

  const selectedPhase = CURRENT_PHASE_BY_STAGE[snapshot.stage] ?? "requirements";
  const selectedIndex = PHASE_INDEX.get(selectedPhase) ?? 0;
  const phases = TASK_PHASES.map((phase, index): TaskPhaseView => {
    const unsupported = phase.id === "tests" || phase.id === "git_delivery";
    const status: TaskPhaseStatus = snapshot.stage === "blocked" && phase.id === selectedPhase
      ? "blocked"
      : phase.id === selectedPhase
        ? "current"
        : unsupported
          ? "unavailable"
          : index < selectedIndex
            ? "completed"
            : "pending";
    const details = [
      `工作流阶段：${snapshot.stage}`,
      `执行步骤：${snapshot.activeStep ?? "暂无进行中的步骤"}`,
      `Review 状态：${snapshot.review}`,
      `已变更文件：${snapshot.changedFileCount}`,
    ];
    return {
      id: phase.id,
      label: phase.label,
      status,
      summary: unsupported ? "状态待接入" : phase.id === selectedPhase ? "当前" : status === "completed" ? "已通过" : "等待",
      details: unsupported ? ["测试或 Git 交付数据尚未接入 TaskSnapshot。"] : details,
    };
  });
  return { visible: true, selectedPhase, phases };
}
```

不要在这个文件中扫描文件、读取 coordinator、发送命令或加入新的门禁逻辑。

- [x] **Step 4: 运行阶段投影测试确认通过**

运行：

```bash
bun test test/tui/task-phases.test.ts
```

预期：4 个测试 PASS。

- [ ] **Step 5: 提交阶段投影检查点**

先运行 `git diff --check`，然后向用户请求提交确认；只有用户明确确认后才执行：

```bash
git add src/sakura/tui/opentui/task-phases.ts test/tui/task-phases.test.ts
git commit -m "feat(tui): add task workbench phase projection"
```

## Task 2: 建立响应式布局策略和 Sakura 视觉 token

**Files:**

- Create: `src/sakura/tui/opentui/workbench-layout.ts`
- Create: `src/sakura/tui/opentui/theme.ts`
- Test: `test/tui/workbench-layout.test.ts`

- [x] **Step 1: 写断点和 token 的失败测试**

在 `test/tui/workbench-layout.test.ts` 中加入：

```ts
import assert from "node:assert/strict";
import test from "node:test";

import { getWorkbenchLayoutMode, TASK_RAIL_BREAKPOINT } from "../../src/sakura/tui/opentui/workbench-layout.js";
import { SAKURA_TUI_THEME } from "../../src/sakura/tui/opentui/theme.js";

test("100 列及以上使用任务轨道，99 列及以下使用紧凑阶段栏", () => {
  assert.equal(TASK_RAIL_BREAKPOINT, 100);
  assert.equal(getWorkbenchLayoutMode(100), "rail");
  assert.equal(getWorkbenchLayoutMode(99), "compact");
});

test("Sakura 工作台 token 同时提供面板、强调和状态语义", () => {
  assert.equal(SAKURA_TUI_THEME.background, "#111218");
  assert.equal(SAKURA_TUI_THEME.panel, "#211b2e");
  assert.equal(SAKURA_TUI_THEME.accent, "#f2a7c3");
  assert.equal(SAKURA_TUI_THEME.complete, "#7dd3c7");
  assert.equal(SAKURA_TUI_THEME.waiting, "#f6c177");
});
```

- [x] **Step 2: 运行测试确认模块不存在时失败**

运行：

```bash
bun test test/tui/workbench-layout.test.ts
```

预期：FAIL，两个新模块尚不存在。

- [x] **Step 3: 实现固定断点和 token**

新增 `workbench-layout.ts`：

```ts
export const TASK_RAIL_BREAKPOINT = 100;
export type WorkbenchLayoutMode = "rail" | "compact";

export function getWorkbenchLayoutMode(width: number): WorkbenchLayoutMode {
  return width >= TASK_RAIL_BREAKPOINT ? "rail" : "compact";
}
```

新增 `theme.ts`：

```ts
export const SAKURA_TUI_THEME = {
  background: "#111218",
  panel: "#211b2e",
  panelStrong: "#292238",
  accent: "#f2a7c3",
  complete: "#7dd3c7",
  waiting: "#f6c177",
  text: "#f7f3ff",
  muted: "#aaa6b8",
  border: "#c48eae",
  error: "#ffb4ab",
} as const;
```

- [x] **Step 4: 运行断点和 token 测试确认通过**

运行：

```bash
bun test test/tui/workbench-layout.test.ts
```

预期：2 个测试 PASS。

## Task 3: 用任务轨道替换旧任务条

**Files:**

- Create: `src/sakura/tui/opentui/components/task-rail.ts`
- Test: `test/tui/task-rail.test.ts`
- Modify: `test/tui/opentui-workspace.test.ts`
- Delete after App migration: `src/sakura/tui/opentui/components/task-strip.ts`

- [x] **Step 1: 写任务轨道的失败测试**

测试必须覆盖隐藏、六阶段、详情、阶段选择和紧凑模式：

```ts
import assert from "node:assert/strict";
import test from "node:test";

import { createTestRenderer } from "@opentui/core/testing";
import { createTaskRail } from "../../src/sakura/tui/opentui/components/task-rail.js";

const snapshot = {
  stage: "implementing",
  activeStep: "补充 OpenTUI 测试",
  review: "findings",
  changedFileCount: 3,
};

test("没有任务快照时不渲染任务轨道", async () => {
  const setup = await createTestRenderer({ width: 120, height: 24 });
  const rail = createTaskRail({ renderer: setup.renderer });
  setup.renderer.root.add(rail.root);
  try {
    rail.update(undefined);
    await setup.renderOnce();
    assert.doesNotMatch(setup.captureCharFrame(), /任务交付/u);
  } finally {
    setup.renderer.root.remove(rail.root);
    rail.dispose();
    setup.renderer.destroy();
  }
});

test("默认显示六阶段摘要，Ctrl+K 对当前阶段展开详情", async () => {
  const setup = await createTestRenderer({ width: 120, height: 24 });
  const rail = createTaskRail({ renderer: setup.renderer });
  setup.renderer.root.add(rail.root);
  try {
    rail.update(snapshot);
    await setup.waitForFrame((frame) => frame.includes("任务交付") && frame.includes("Git 交付"));
    assert.match(setup.captureCharFrame(), /当前/u);
    rail.toggleDetails();
    await setup.waitForFrame((frame) => frame.includes("补充 OpenTUI 测试") && frame.includes("findings"));
  } finally {
    setup.renderer.root.remove(rail.root);
    rail.dispose();
    setup.renderer.destroy();
  }
});

test("选择 Review 阶段后详情跟随选中阶段", async () => {
  const setup = await createTestRenderer({ width: 120, height: 24 });
  const rail = createTaskRail({ renderer: setup.renderer });
  setup.renderer.root.add(rail.root);
  try {
    rail.update(snapshot);
    rail.selectPhase("review");
    rail.toggleDetails();
    await setup.waitForFrame((frame) => frame.includes("Review") && frame.includes("Review 状态：findings"));
  } finally {
    setup.renderer.root.remove(rail.root);
    rail.dispose();
    setup.renderer.destroy();
  }
});

test("紧凑模式只显示顶部阶段摘要，不改变输入区职责", async () => {
  const setup = await createTestRenderer({ width: 80, height: 24 });
  const rail = createTaskRail({ renderer: setup.renderer });
  setup.renderer.root.add(rail.root);
  try {
    rail.update(snapshot);
    rail.setCompact(true);
    await setup.waitForFrame((frame) => frame.includes("阶段：实现"));
    assert.doesNotMatch(setup.captureCharFrame(), /任务交付/u);
  } finally {
    setup.renderer.root.remove(rail.root);
    rail.dispose();
    setup.renderer.destroy();
  }
});
```

- [x] **Step 2: 运行测试确认旧模块尚未迁移**

运行：

```bash
bun test test/tui/task-rail.test.ts
```

预期：FAIL，`createTaskRail` 尚未导出。

- [x] **Step 3: 实现任务轨道组件接口**

`task-rail.ts` 必须导出以下接口，避免 App 直接操作内部 Renderable：

```ts
export interface SakuraTaskRail {
  readonly root: BoxRenderable;
  update(snapshot: TaskSnapshot | undefined): void;
  selectPhase(id: TaskPhaseId): void;
  moveSelection(delta: -1 | 1): void;
  toggleDetails(): void;
  setCompact(compact: boolean): void;
  dispose(): void;
}
```

实现约束：

1. `update()` 调用 `projectTaskWorkbench()`，没有快照时将 `root.visible` 设为 `false`。
2. 宽屏根节点使用 `width: 26`、`flexShrink: 0`、`backgroundColor: SAKURA_TUI_THEME.panel`；阶段行同时写入符号和文字，不能只用颜色。
3. 详情只渲染当前 `selectedPhase` 的 `details`；`toggleDetails()` 只改变任务轨道内部状态。
4. `selectPhase()` 只接受 `TASK_PHASES` 中的 ID；收到未知 ID 时保持当前选择。
5. `moveSelection()` 在六个阶段之间循环，供 App 的 `Ctrl+ArrowUp/Down` 调用。
6. `setCompact(true)` 将根节点改为 `width: "100%"`、`height: "auto"`，只显示一行 `阶段：<label> · <summary>`；恢复宽屏时重新显示阶段列表。
7. 组件只读快照，不发送命令、不修改工作流、不触发门禁。

阶段行的文本格式固定为：

```text
任务交付
✓ 需求 · 已通过
✓ 计划 · 已通过
● 实现 · 当前
○ Review · 等待
— 测试 · 状态待接入
— Git 交付 · 状态待接入
```

- [x] **Step 4: 迁移现有 workspace 测试**

在 `test/tui/opentui-workspace.test.ts` 中把 `createTaskStrip`、`taskStrip` 和旧的
当前步骤/`需求 · 计划 · Review` 断言改为 `createTaskRail` 和新阶段文本；保留 Diff
覆盖层、Session Drawer 和快捷键测试。旧 `task-strip.ts` 暂时保留，直到 Task 4 完成 App
引用迁移，避免产生无法构建的中间状态。

- [x] **Step 5: 运行任务轨道测试确认通过**

运行：

```bash
bun test test/tui/task-rail.test.ts test/tui/opentui-workspace.test.ts
```

预期：任务轨道和迁移后的 workspace 测试全部 PASS；此时旧任务条仍可能被 App 引用，删除动作在 Task 4 完成。

## Task 4: 集成工作台根布局、阶段选择和底部交互

**Files:**

- Modify: `src/sakura/tui/opentui/app.ts`
- Test: `test/tui/opentui-task-workbench.test.ts`
- Modify: `test/tui/opentui-bootstrap.test.ts`
- Delete after reference migration: `src/sakura/tui/opentui/components/task-strip.ts`

- [x] **Step 1: 写 App 级失败测试**

在 `test/tui/opentui-task-workbench.test.ts` 中覆盖宽屏、窄屏、详情和任务快照隐藏：

```ts
import assert from "node:assert/strict";
import test from "node:test";

import { createTestRenderer } from "@opentui/core/testing";
import { createSakuraTuiApp, type SakuraRuntimeClientPort } from "../../src/sakura/tui/opentui/app.js";
import type { FrontendCommand, HostEvent } from "../../src/sakura/tui/protocol/schema.js";

test("宽屏把任务轨道放在对话左侧，并保持底部输入框", async () => {
  const setup = await createTestRenderer({ width: 120, height: 28, exitOnCtrlC: false });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });
  try {
    client.emit({ protocol: 1, type: "task_snapshot", task: { stage: "implementing", activeStep: "实现工作台", review: "not_started", changedFileCount: 2 } });
    client.emit({ protocol: 1, type: "assistant_delta", eventId: 1, messageId: "assistant-1", delta: "对话证据" });
    await setup.waitForFrame((frame) => frame.includes("任务交付") && frame.includes("对话证据") && frame.includes("Enter 提交"));
    const lines = setup.captureCharFrame().split("\n");
    assert.ok(lines.findIndex((line) => line.includes("任务交付")) >= 0);
    assert.ok(lines.findIndex((line) => line.includes("Enter 提交")) > lines.findIndex((line) => line.includes("对话证据")));
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});

test("窄屏折叠为单行阶段栏，Ctrl+K 展开当前阶段详情", async () => {
  const setup = await createTestRenderer({ width: 80, height: 24, exitOnCtrlC: false, kittyKeyboard: true });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });
  try {
    client.emit({ protocol: 1, type: "task_snapshot", task: { stage: "implementing", activeStep: "实现工作台", review: "findings", changedFileCount: 2 } });
    await setup.waitForFrame((frame) => frame.includes("阶段：实现"));
    setup.mockInput.pressKey("k", { ctrl: true });
    await setup.waitForFrame((frame) => frame.includes("实现工作台") && frame.includes("Review 状态：findings"));
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});

test("没有 task_snapshot 时不显示任务轨道，但对话和输入框仍可用", async () => {
  const setup = await createTestRenderer({ width: 80, height: 24, exitOnCtrlC: false });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });
  try {
    client.emit({ protocol: 1, type: "assistant_delta", eventId: 1, messageId: "assistant-1", delta: "无任务快照的回答" });
    await setup.waitForFrame((frame) => frame.includes("无任务快照的回答") && frame.includes("Enter 提交"));
    assert.doesNotMatch(setup.captureCharFrame(), /任务交付/u);
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});

class FakeRuntimeClient implements SakuraRuntimeClientPort {
  readonly sent: FrontendCommand[] = [];
  readonly #listeners = new Set<(event: HostEvent) => void>();
  send(command: FrontendCommand): void { this.sent.push(command); }
  onEvent(listener: (event: HostEvent) => void): () => void { this.#listeners.add(listener); return () => this.#listeners.delete(listener); }
  emit(event: HostEvent): void { for (const listener of this.#listeners) listener(event); }
}
```

- [x] **Step 2: 运行 App 测试确认布局尚未实现**

运行：

```bash
bun test test/tui/opentui-task-workbench.test.ts
```

预期：FAIL，当前 App 仍把旧任务条和 transcript 纵向排列，且没有 `任务交付` 或窄屏阶段栏。

- [x] **Step 3: 在 App 中建立稳定的工作区容器**

在 `app.ts` 中完成以下结构替换：

```ts
const workspace = new BoxRenderable(options.renderer, {
  width: "100%",
  flexGrow: 1,
  flexShrink: 1,
  minHeight: 0,
  flexDirection: "row",
});
const taskRail = createTaskRail({ renderer: options.renderer });
workspace.add(taskRail.root);
workspace.add(transcript.root);

root.add(title);
root.add(status);
root.add(detail);
root.add(statusStrip.root);
root.add(commandPalette.root);
root.add(workspace);
root.add(workingStatus);
root.add(imageAttachmentStrip.root);
root.add(composer.root);
```

`taskRail.root` 不再直接添加到 `root`；`transcript.root` 只添加到 `workspace`。`workspace`
必须保持 `flexGrow: 1`、`flexShrink: 1` 和 `minHeight: 0`，以便 Composer 固定在底部。

- [x] **Step 4: 接入响应式断点和阶段交互**

在 `app.ts` 中新增：

```ts
const updateWorkbenchLayout = () => {
  const compact = getWorkbenchLayoutMode(options.renderer.width) === "compact";
  workspace.flexDirection = compact ? "column" : "row";
  taskRail.setCompact(compact);
  options.renderer.requestRender();
};

options.renderer.on("resize", updateWorkbenchLayout);
updateWorkbenchLayout();
```

在 `render()` 中调用 `taskRail.update(state.task)`；在键盘处理前加入：

```ts
if (key.ctrl && key.name === "up") {
  key.preventDefault();
  taskRail.moveSelection(-1);
  return;
}
if (key.ctrl && key.name === "down") {
  key.preventDefault();
  taskRail.moveSelection(1);
  return;
}
if (key.ctrl && key.name === "k") {
  key.preventDefault();
  taskRail.toggleDetails();
  return;
}
```

删除旧的 `taskStrip` 创建、更新、快捷键和 dispose 逻辑；确认 `app.ts` 已经没有
`task-strip` 引用后，删除 `src/sakura/tui/opentui/components/task-strip.ts`。在 dispose 中先从 `workspace`
移除并销毁 `taskRail`，再销毁 `transcript` 和 `workspace`。同时对 `resize` 调用
`options.renderer.off("resize", updateWorkbenchLayout)`，避免重复启动 App 后监听器泄漏。

- [x] **Step 5: 运行 App 和 resize 回归测试**

运行：

```bash
bun test test/tui/opentui-task-workbench.test.ts test/tui/opentui-bootstrap.test.ts
```

预期：宽屏/窄屏/详情/无任务快照/resize 测试全部 PASS，Composer 仍位于底部。

## Task 5: 应用 Sakura 工作台视觉 token，并保持证据顺序

**Files:**

- Modify: `src/sakura/tui/opentui/app.ts`
- Modify: `src/sakura/tui/opentui/components/status-strip.ts`
- Modify: `src/sakura/tui/opentui/components/transcript.ts`
- Modify: `src/sakura/tui/opentui/components/tool-card.ts`
- Modify: `src/sakura/tui/opentui/components/composer.ts`
- Test: `test/tui/opentui-conversation.test.ts`

- [x] **Step 1: 写视觉层级和工具顺序的回归断言**

在现有 `test/tui/opentui-conversation.test.ts` 中保留已有文本断言，并增加：

```ts
test("工作台使用 Sakura 独立背景和强调色，不依赖 Pi 主题色", async () => {
  const setup = await createTestRenderer({ width: 80, height: 24, exitOnCtrlC: false });
  const client = new FakeRuntimeClient();
  const app = createSakuraTuiApp({ renderer: setup.renderer, client, uiVersion: "0.1.0-test" });
  try {
    client.emit({ protocol: 1, type: "assistant_delta", eventId: 1, messageId: "assistant-1", delta: "Sakura 证据" });
    await setup.waitForFrame((frame) => frame.includes("Sakura 证据"));
    assert.match(setup.captureCharFrame(), /Sakura 证据/u);
  } finally {
    app.dispose();
    setup.renderer.destroy();
  }
});
```

颜色具体值已经在 Task 2 的 token 测试中验证；本处对话测试继续验证用户消息、流式回答和工具卡片事件顺序，
不把颜色断言写死在整个屏幕快照中。

- [x] **Step 2: 运行对话测试确认回归基线**

运行：

```bash
bun test test/tui/opentui-conversation.test.ts
```

预期：新增回归测试和已有消息、工具、Composer、Working 测试均可运行；如果颜色尚未接入，
只在 Task 5 的实现步骤中修正，不修改消息顺序测试。

- [x] **Step 3: 替换主要可见组件的硬编码颜色**

按下列映射修改，不调整消息排序或滚动算法：

- `app.ts`：根背景使用 `background`，标题使用 `accent`，Working 使用 `waiting` 和 `panel`。
- `transcript.ts`、`tool-card.ts`、`status-strip.ts`：正文、标题和普通状态使用 `text`、
  `muted`、`accent`；工具错误使用 `error`；工具面板使用 `panelStrong`。
- `composer.ts`：边框使用 `border`，文本使用 `text`，普通和聚焦背景都使用 `panel`。

`TextRenderable` 使用 `fg`/`bg`，`BoxRenderable` 使用 `backgroundColor`；不把不兼容的属性
混用。Working 状态仍位于 transcript 和 composer 之间，工具卡片仍由 transcript 按 `order`
排序渲染。

- [x] **Step 4: 运行对话和全量 TUI 测试**

运行：

```bash
bun test test/tui/opentui-conversation.test.ts test/tui/task-rail.test.ts test/tui/opentui-task-workbench.test.ts
pnpm test:tui
```

预期：新增工作台测试和已有 TUI 测试全部 PASS；工具调用不再被追加到最底部，
输入框不出现大块空白或穿模。

## Task 6: 完成质量门槛和交付检查

**Files:**

- Verify: `src/sakura/tui/opentui/*`
- Verify: `test/tui/*`
- Verify: `docs/superpowers/specs/2026-08-11-sakura-task-workbench-design.md`

- [x] **Step 1: 做静态检查和差异检查**

运行：

```bash
pnpm check
git diff --check
rg -n "task-strip|createTaskStrip" src test
```

预期：TypeScript 检查通过，`git diff --check` 无输出，旧任务条引用无结果。

- [x] **Step 2: 运行完整回归门槛**

按顺序运行：

```bash
pnpm test:tui
pnpm test
pnpm build
pnpm test:tui:pty
pnpm test:package
```

预期：所有命令退出码为 0；PTY smoke 继续报告 `resume=sakura`；package smoke 继续报告
`aliases=sakura,skr` 和 OpenTUI entries present。

- [x] **Step 3: 做一次人工终端验收**

分别启动宽屏和窄屏 Sakura TUI，确认：

```text
sakura --tui sakura
```

宽屏能同时看到任务轨道和对话证据；缩放到 99 列以下后变成单行阶段栏；`Ctrl+K` 展开当前阶段；
`Ctrl+ArrowUp/Down` 切换阶段；工作期间 Working 动画位于对话和 Composer 之间；Composer 始终贴近底部。

- [ ] **Step 4: 提交前检查并请求用户确认**

先汇总 `git status --short`、测试结果和 `git diff --stat`，向用户分别请求提交确认；用户确认后
才执行：

```bash
git add src/sakura/tui/opentui test/tui docs/superpowers/plans/2026-08-11-sakura-task-workbench.md
git commit -m "feat(tui): turn Sakura into a task delivery workbench"
```

本计划不包含 push 或 merge；如需推送，必须在提交完成后单独取得用户确认。

## 规格覆盖自检

- A1 左侧任务轨道：Task 3、Task 4。
- 六阶段摘要、当前阶段和按需详情：Task 1、Task 3。
- 宽屏/窄屏 100 列断点：Task 2、Task 4。
- 对话、工具卡片、Working、底部 Composer 稳定性：Task 4、Task 5。
- 现有 `TaskSnapshot` 数据边界和“待接入”降级：Task 1、Task 3。
- Sakura 独立视觉 token：Task 2、Task 5。
- 不修改 Pi Agent Loop、协议和 Pi TUI：文件边界与每个集成任务的明确约束。
- 自动化测试、PTY 和打包回归：Task 6。

自检结果：计划覆盖设计规格的全部目标；没有协议扩展、门禁改造、右侧证据面板或主题同步等
超出本次范围的实现；各任务使用的函数名、类型名和路径保持一致。
