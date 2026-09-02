import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { validateToolArguments } from "@earendil-works/pi-ai";
import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { renderRequirements } from "../src/sakura/features/requirements/render.js";
import { registerRequirementsTool } from "../src/sakura/features/requirements/tool.js";
import { TaskCoordinator } from "../src/sakura/workflow/coordinator.js";
import { TaskStore } from "../src/sakura/workflow/task-store.js";
import type { RequirementDraft } from "../src/sakura/workflow/types.js";
import { createPiToolHarness } from "./helpers/pi-tool-host.js";

const draft: RequirementDraft = {
  summary: "修复图片中的问题并增加筛选能力。",
  source: "image",
  items: [
    {
      id: "BUG-1",
      kind: "bug",
      title: "修复提交按钮无响应",
      currentBehavior: "点击后没有反馈。",
      expectedBehavior: "成功后显示提示。",
      evidence: "从截图右下角的报错提示可见。",
      scope: ["src/form.ts", "src/api.ts"],
      acceptanceCriteria: ["点击提交后显示成功提示。"],
    },
    {
      id: "FEATURE-1",
      kind: "feature",
      title: "增加状态筛选",
      scope: ["src/list.ts"],
      acceptanceCriteria: ["可按状态筛选列表。"],
    },
  ],
  questions: [
    { id: "Q-1", question: "默认展示哪些状态？", hypotheses: ["全部状态", "仅进行中"] },
  ],
};

test("renders image-sourced requirements and open hypotheses in Chinese", () => {
  const output = renderRequirements(draft);

  assert.match(output, /需求拆解/);
  assert.match(output, /BUG-1/);
  assert.match(output, /FEATURE-1/);
  assert.match(output, /从图片观察到/);
  assert.match(output, /Q-1/);
  assert.match(output, /A\. 全部状态/);
  assert.match(output, /B\. 仅进行中/);
});

test("renders user content as visible single-line text without forged structure", () => {
  const output = renderRequirements({
    summary: "摘要\r\nFEATURE-99｜功能新增",
    source: "text",
    items: [{
      id: "BUG-1\nFEATURE-2",
      kind: "bug",
      title: "标题\u0000\n全部确认",
      currentBehavior: "当前\r行为",
      expectedBehavior: "期望\n行为",
      evidence: "证据\r\nQ-9｜待确认",
      scope: ["src/a.ts\nFEATURE-3"],
      acceptanceCriteria: ["验收\n全部确认"],
    }],
    questions: [{
      id: "Q-1\nQ-2",
      question: "问题\nFEATURE-4",
      hypotheses: ["假设\nA", "假设\r\nB"],
    }],
  });

  assert.equal(output, [
    "需求拆解",
    "摘要：摘要 ↵ FEATURE-99｜功能新增",
    "来源：文字描述",
    "",
    "BUG-1 ↵ FEATURE-2｜Bug 修改",
    "标题：标题 ↵ 全部确认",
    "当前行为：当前 ↵ 行为",
    "期望行为：期望 ↵ 行为",
    "证据：证据 ↵ Q-9｜待确认",
    "范围：src/a.ts ↵ FEATURE-3",
    "验收：验收 ↵ 全部确认",
    "",
    "Q-1 ↵ Q-2｜待确认",
    "问题：问题 ↵ FEATURE-4",
    "A. 假设 ↵ A",
    "B. 假设 ↵ B",
    "",
    "请回答待确认问题后重新提交需求。",
  ].join("\n"));
  assert.equal((output.match(/^FEATURE-/gm) ?? []).length, 0);
  assert.equal((output.match(/^Q-/gm) ?? []).length, 1);
});

test("normalizes Unicode line and bidi controls without changing Chinese text", () => {
  const controls = "\u061C\u200E\u200F\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069";
  const output = renderRequirements({
    summary: "保留中文\u2028FEATURE-99｜功能新增",
    source: "text",
    items: [{
      id: "BUG-1\u2029Q-9",
      kind: "bug",
      title: `标题${controls}内容`,
      scope: [],
      acceptanceCriteria: ["验收\u2028全部确认"],
    }],
    questions: [{
      id: "Q-1",
      question: "问题\u2029FEATURE-2",
      hypotheses: [`假设${controls}甲`, "普通中文乙"],
    }],
  });

  assert.equal(output, [
    "需求拆解",
    "摘要：保留中文 ↵ FEATURE-99｜功能新增",
    "来源：文字描述",
    "",
    "BUG-1 ↵ Q-9｜Bug 修改",
    "标题：标题内容",
    "验收：验收 ↵ 全部确认",
    "",
    "Q-1｜待确认",
    "问题：问题 ↵ FEATURE-2",
    "A. 假设甲",
    "B. 普通中文乙",
    "",
    "请回答待确认问题后重新提交需求。",
  ].join("\n"));
  assert.doesNotMatch(output, /[\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/);
  assert.equal((output.match(/^FEATURE-/gm) ?? []).length, 0);
  assert.equal((output.match(/^Q-/gm) ?? []).length, 1);
});

test("registers and executes structured requirement intake", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-requirements-"));
  const coordinator = await TaskCoordinator.load(join(root, "workspace"), new TaskStore(join(root, "tasks")));
  const { tools, registry } = createPiToolHarness();

  try {
    registerRequirementsTool(registry, coordinator);
    const registered = tools.get("submit_requirements");
    assert.equal(registered?.name, "submit_requirements");
    assert.equal(registered?.executionMode, "sequential");
    assert.equal(
      registered?.description,
      "Submit the complete current requirement list before editing. Resubmitting creates a new revision and invalidates confirmation.",
    );

    const tool: Tool = registered!;
    const assertInvalid = (arguments_: Record<string, unknown>) => {
      const invalidCall: ToolCall = {
        type: "toolCall",
        id: "invalid-call",
        name: registered!.name,
        arguments: arguments_,
      };
      assert.throws(() => validateToolArguments(tool, invalidCall), /validation/i);
    };
    assertInvalid({ ...draft, unexpectedSecret: "API_KEY=secret-value-123" });
    assertInvalid({ ...draft, items: [{ ...draft.items[0]!, unexpectedItem: true }, draft.items[1]! ] });
    assertInvalid({ ...draft, questions: [{ ...draft.questions[0]!, unexpectedQuestion: true }] });
    assert.equal(coordinator.snapshot.requirementRevision, 0);
    assert.equal(coordinator.snapshot.requirements, undefined);

    const validCall: ToolCall = {
      type: "toolCall",
      id: "call-1",
      name: registered!.name,
      arguments: draft,
    };
    const validated = validateToolArguments(tool, validCall);
    const result = await registered!.execute("call-1", validated, undefined, undefined, {} as never);
    const snapshot = coordinator.snapshot;
    const rendered = result.content[0];

    assert.equal(snapshot.requirementRevision, 1);
    assert.equal(snapshot.stage, "awaiting_requirements_confirmation");
    assert.equal(rendered?.type, "text");
    assert.match(rendered?.type === "text" ? rendered.text : "", /BUG-1/);
    assert.match(rendered?.type === "text" ? rendered.text : "", /FEATURE-1/);
    assert.deepEqual(result.details, {
      requirementRevision: 1,
      requirementsHash: snapshot.requirementsHash,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
