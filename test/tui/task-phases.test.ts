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
