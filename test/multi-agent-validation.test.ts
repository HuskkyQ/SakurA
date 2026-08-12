import assert from "node:assert/strict";
import test from "node:test";

import { validateSubagentBatch } from "../src/sakura/features/multi-agent/validation.js";

const gate = { stage: "intake" as const, hasDiff: false, cancelled: false };
const scout = (id: string, dependsOn: string[] = []) => ({ id, role: "scout" as const, task: `inspect ${id}`, dependsOn });

test("rejects invalid subagent DAGs before execution", () => {
  assert.throws(() => validateSubagentBatch({ tasks: [scout("a"), scout("a")] }, gate), /unique/i);
  assert.throws(() => validateSubagentBatch({ tasks: [scout("a", ["missing"])] }, gate), /unknown dependency/i);
  assert.throws(() => validateSubagentBatch({ tasks: [scout("a", ["b"]), scout("b", ["a"])] }, gate), /cycle/i);
  assert.throws(() => validateSubagentBatch({ tasks: Array.from({ length: 7 }, (_, index) => scout(`s${index}`)) }, gate), /one to six/i);
});

test("enforces role phase gates", () => {
  assert.throws(() => validateSubagentBatch({ tasks: [{ id: "p", role: "planner", task: "plan", dependsOn: [] }] }, { stage: "awaiting_requirements_confirmation", hasDiff: false, cancelled: false }), /confirmed/i);
  assert.throws(() => validateSubagentBatch({ tasks: [{ id: "r", role: "reviewer", task: "review", dependsOn: [] }] }, { stage: "implementing", hasDiff: false, cancelled: false }), /diff/i);
  assert.throws(() => validateSubagentBatch({ tasks: [scout("s")] }, { stage: "blocked", hasDiff: false, cancelled: false }), /inactive|blocked/i);
  assert.throws(() => validateSubagentBatch({ tasks: [scout("s")] }, { stage: "intake", hasDiff: false, cancelled: true }), /inactive|blocked/i);
});

test("normalizes a valid two-Scout-to-Planner graph", () => {
  const tasks = validateSubagentBatch({
    tasks: [
      scout("s1"),
      { id: "s2", role: "scout", task: "inspect s2" },
      { id: "p", role: "planner", task: "plan", dependsOn: ["s1", "s2"] },
    ],
  }, { stage: "implementing", hasDiff: false, cancelled: false });
  assert.deepEqual(tasks[1]?.dependsOn, []);
  assert.deepEqual(tasks[2]?.dependsOn, ["s1", "s2"]);
});
