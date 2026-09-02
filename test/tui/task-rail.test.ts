import assert from "node:assert/strict";
import test from "node:test";

import { createTestRenderer } from "@opentui/core/testing";

import { createTaskRail } from "../../src/sakura/tui/opentui/components/task-rail.js";

const snapshot = {
  stage: "implementing",
  activeStep: "补充 OpenTUI 测试",
  review: "findings",
  changedFileCount: 3,
} as const;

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

test("默认显示六阶段摘要，详情展开当前阶段", async () => {
  const setup = await createTestRenderer({ width: 120, height: 24 });
  const rail = createTaskRail({ renderer: setup.renderer });
  setup.renderer.root.add(rail.root);
  try {
    rail.update(snapshot);
    await setup.waitForFrame((frame) => frame.includes("任务交付") && frame.includes("Git 交付"));
    assert.match(setup.captureCharFrame(), /当前/u);
    rail.toggleDetails();
    await setup.waitForFrame((frame) => frame.includes("补充") && frame.includes("OpenTUI") && frame.includes("findings"));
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

test("没有手动选择时，任务快照变化会更新当前阶段", async () => {
  const setup = await createTestRenderer({ width: 120, height: 24 });
  const rail = createTaskRail({ renderer: setup.renderer });
  setup.renderer.root.add(rail.root);
  try {
    rail.update({ stage: "implementing", activeStep: "实现", review: "not_started", changedFileCount: 1 });
    rail.update({ stage: "completed", review: "clean", changedFileCount: 1 });
    await setup.waitForFrame((frame) => frame.includes("› ● Git 交付 · 待接入"));
  } finally {
    setup.renderer.root.remove(rail.root);
    rail.dispose();
    setup.renderer.destroy();
  }
});

test("紧凑模式只显示顶部阶段摘要", async () => {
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
