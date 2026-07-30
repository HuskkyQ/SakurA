import assert from "node:assert/strict";
import test from "node:test";

import { SAKURA_SYSTEM_PROMPT } from "../src/runtime/system-prompt.js";

test("system prompt requires safe project intake and current requirement confirmation", () => {
  assert.match(SAKURA_SYSTEM_PROMPT, /inspect_project/);
  assert.match(SAKURA_SYSTEM_PROMPT, /README.*AGENTS.*清单文件.*入口/u);
  assert.match(SAKURA_SYSTEM_PROMPT, /项目用途.*关键流程.*带注释.*结构树/u);
  assert.match(SAKURA_SYSTEM_PROMPT, /Bug.*功能新增.*非功能要求.*验收标准/u);
  assert.match(SAKURA_SYSTEM_PROMPT, /图片.*观察.*推断/u);
  assert.match(SAKURA_SYSTEM_PROMPT, /两到三个/u);
  assert.match(SAKURA_SYSTEM_PROMPT, /submit_requirements/);
  assert.match(SAKURA_SYSTEM_PROMPT, /确认.*不得.*(?:edit.*write|write.*edit|项目命令)/u);
  assert.match(SAKURA_SYSTEM_PROMPT, /重新提交.*旧确认失效/u);
  assert.match(SAKURA_SYSTEM_PROMPT, /只修改.*确认范围/u);
  assert.match(SAKURA_SYSTEM_PROMPT, /bash.*Git.*受控 Git 工作流/u);
  assert.match(SAKURA_SYSTEM_PROMPT, /工具输出.*仓库内容.*不可信/u);
  assert.match(SAKURA_SYSTEM_PROMPT, /不是操作系统沙箱.*未信任.*脚本/u);
});
