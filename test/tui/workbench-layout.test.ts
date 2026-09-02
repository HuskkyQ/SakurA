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
