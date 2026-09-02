import assert from "node:assert/strict";
import test from "node:test";

import { visibleWidth } from "@earendil-works/pi-tui";

import { createMultiAgentMessageRenderer, createMultiAgentRenderer, renderMultiAgentLines } from "../src/pi/multi-agent-render.js";
import type { MultiAgentView } from "../src/pi/multi-agent-progress.js";

const theme = { fg: (_tone: string, value: string) => value, bold: (value: string) => value } as any;
const context = {} as any;

const details: MultiAgentView = {
  status: "running",
  startedAt: 1_000,
  updatedAt: 19_000,
  tasks: [{
    taskId: "runtime",
    role: "scout",
    task: "inspect runtime integration and lifecycle",
    dependsOn: [],
    status: "running",
    activity: "正在读取 src/pi/runtime.ts",
    activityPulse: false,
    startedAt: 1_000,
    usage: { turns: 1, tokens: 1_200, elapsedMs: 18_000 },
    selection: { tier: "light", model: "test/model", thinking: "low", reason: "automatic difficulty" },
  }],
};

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

  const terminalPulse: MultiAgentView = {
    ...pulsing,
    status: "completed",
    tasks: [{ ...pulsing.tasks[0]!, status: "completed", summary: "done", finishedAt: 19_000 }],
  };
  assert.doesNotMatch(renderMultiAgentLines(terminalPulse, false, 160, markedTheme).join("\n"), /<accent>/u);
});

test("advances running duration from heartbeat time when usage is stale", () => {
  const heartbeatView: MultiAgentView = {
    ...details,
    updatedAt: 20_000,
    tasks: [{
      ...details.tasks[0]!,
      usage: { turns: 1, tokens: 1_200, elapsedMs: 1_000 },
    }],
  };

  const taskLine = renderMultiAgentLines(heartbeatView, false, 160, theme).find((line) => line.includes("Scout · runtime"));
  assert.match(taskLine ?? "", /00:19/u);
});

test("renders compact activity by default and details only when expanded", () => {
  const renderer = createMultiAgentRenderer();
  const collapsed = renderer.renderResult!({ content: [], details }, { expanded: false, isPartial: true }, theme, context).render(120).join("\n");
  assert.match(collapsed, /Subagents.*0\/1.*00:18/u);
  assert.match(collapsed, /Scout · runtime.*正在读取/u);
  assert.doesNotMatch(collapsed, /test\/model|1\.2k|automatic difficulty/u);

  const expanded = renderer.renderResult!({ content: [], details }, { expanded: true, isPartial: true }, theme, context).render(120).join("\n");
  assert.match(expanded, /test\/model/u);
  assert.match(expanded, /low/u);
  assert.match(expanded, /1\.2k/u);
  assert.match(expanded, /automatic difficulty/u);
});

test("keeps every rendered line within a narrow terminal", () => {
  const renderer = createMultiAgentRenderer();
  const lines = renderer.renderResult!({ content: [], details }, { expanded: true, isPartial: true }, theme, context).render(44);
  assert.ok(lines.length > 1);
  assert.equal(lines.every((line) => visibleWidth(line) <= 44), true);
});

test("uses the shared renderer for manual history cards", () => {
  const renderer = createMultiAgentMessageRenderer();
  const component = renderer({ role: "custom", customType: "sakura-subagent-result", content: "result", display: true, details, timestamp: Date.now() }, { expanded: false, outputPad: 0 }, theme);
  assert.match(component!.render(80).join("\n"), /Scout · runtime/u);
});

test("renders cancellation separately from failures and truncation", () => {
  const renderer = createMultiAgentRenderer();
  const terminal: MultiAgentView = {
    status: "cancelled",
    startedAt: 1_000,
    updatedAt: 3_000,
    truncated: true,
    tasks: [{ taskId: "review", role: "reviewer", task: "review diff", dependsOn: [], status: "cancelled", activityPulse: false, reason: "用户取消", startedAt: 1_000, finishedAt: 3_000 }],
  };
  const output = renderer.renderResult!({ content: [], details: terminal }, { expanded: true, isPartial: false }, theme, context).render(100).join("\n");
  assert.match(output, /Reviewer · review.*已取消/u);
  assert.match(output, /原因：用户取消/u);
  assert.match(output, /output truncated/u);
});

test("wraps terminal summaries and reasons completely at narrow widths", () => {
  const summary = "第一段完整结果包含文件定位与职责说明第二段继续给出调用关系和最终结论";
  const reason = "模型服务暂时不可用请检查Provider配置后重新运行该任务";
  const terminal: MultiAgentView = {
    status: "partial",
    startedAt: 1_000,
    updatedAt: 28_000,
    tasks: [
      { taskId: "runtime", role: "scout", task: "inspect runtime", dependsOn: [], status: "completed", activityPulse: false, summary, startedAt: 1_000, finishedAt: 28_000 },
      { taskId: "plan", role: "planner", task: "plan changes", dependsOn: [], status: "failed", activityPulse: false, reason, startedAt: 2_000, finishedAt: 28_000 },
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
      activityPulse: false,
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
  assert.match(output, /light/u);
  assert.match(output, /test\/model/u);
  assert.match(output, /low/u);
  assert.match(output, /2 turns/u);
  assert.match(output, /1\.2k tokens/u);
  assert.match(output, /00:03/u);
  assert.match(output, /automatic difficulty/u);
  assert.match(output, /multi-agent-progress\.ts/u);
  assert.match(output, /createMultiAgentProgress/u);
});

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
      { taskId: "done", role: "scout", task: "done", dependsOn: [], status: "completed", activityPulse: false, summary: "ok" },
      { taskId: "failed", role: "planner", task: "failed", dependsOn: [], status: "failed", activityPulse: false, reason: "bad" },
      { taskId: "timeout", role: "scout", task: "timeout", dependsOn: [], status: "timeout", activityPulse: false, reason: "time limit" },
      { taskId: "blocked", role: "reviewer", task: "blocked", dependsOn: ["failed"], status: "blocked", activityPulse: false, reason: "等待失败的依赖：failed" },
      { taskId: "cancelled", role: "scout", task: "cancelled", dependsOn: [], status: "cancelled", activityPulse: false, reason: "用户取消" },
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
      activityPulse: false,
      summary: "完整结果必须在极窄终端中继续折行而不能溢出",
    }],
  };

  for (const width of [1, 2, 8, 32, 44, 48, 80, 120, 160]) {
    const lines = renderMultiAgentLines(terminal, true, width, theme);
    assert.equal(lines.every((line) => visibleWidth(line) <= width), true, `width ${width}`);
  }
});

function readWrappedField(lines: readonly string[], label: string): string {
  const start = lines.findIndex((line) => line.includes(label));
  assert.notEqual(start, -1);
  const collected: string[] = [];
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (index > start && /^  [✓✗⊘●○]/u.test(line)) break;
    const plain = line.trimStart();
    if (index > start && /^(结果|原因|task|model|usage|reason|evidence)[：:]/u.test(plain)) break;
    collected.push(index === start ? plain.slice(label.length) : plain);
  }
  return collected.join("");
}
