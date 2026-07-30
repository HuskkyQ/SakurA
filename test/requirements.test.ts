import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

import { renderRequirements } from "../src/requirements/render.js";
import { registerRequirementsTool } from "../src/requirements/tool.js";
import { TaskCoordinator } from "../src/workflow/coordinator.js";
import { TaskStore } from "../src/workflow/task-store.js";
import type { RequirementDraft } from "../src/workflow/types.js";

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

test("registers and executes structured requirement intake", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-requirements-"));
  const coordinator = await TaskCoordinator.load(join(root, "workspace"), new TaskStore(join(root, "tasks")));
  let registered: ToolDefinition | undefined;
  const pi = {
    registerTool(tool: ToolDefinition) {
      registered = tool;
    },
  };

  try {
    registerRequirementsTool(pi as never, coordinator);
    assert.equal(registered?.name, "submit_requirements");
    assert.equal(
      registered?.description,
      "Submit the complete current requirement list before editing. Resubmitting creates a new revision and invalidates confirmation.",
    );

    const result = await registered!.execute("call-1", draft, undefined, undefined, {} as never);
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
