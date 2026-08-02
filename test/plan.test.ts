import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { renderTaskPlan } from "../src/workflow/plan.js";
import { TaskCoordinator } from "../src/workflow/coordinator.js";
import { TaskStore } from "../src/workflow/task-store.js";
import type { RequirementDraft, TaskPlan } from "../src/workflow/types.js";

const completeDraft: RequirementDraft = {
  summary: "Implement saved requirements.",
  source: "text",
  items: [
    {
      id: "BUG-1",
      kind: "bug",
      title: "Fix the broken command.",
      scope: ["src/main.ts"],
      acceptanceCriteria: ["The command exits successfully."],
    },
    {
      id: "FEATURE-1",
      kind: "feature",
      title: "Add the requested workflow.",
      scope: ["src/workflow"],
      acceptanceCriteria: ["Requirements can be confirmed."],
    },
  ],
  questions: [],
};

const plan: TaskPlan = {
  version: 1,
  requirementRevision: 1,
  items: [
    { id: "inspect", title: "Inspect the affected code.", requirementIds: ["BUG-1"], dependsOn: [], status: "pending" },
    { id: "implement", title: "Implement and verify the workflow.", requirementIds: ["FEATURE-1"], dependsOn: ["inspect"], status: "pending" },
  ],
  updatedAt: "2026-08-02T00:00:00.000Z",
};

async function createCoordinator() {
  const root = await mkdtemp(join(tmpdir(), "sakura-plan-"));
  const workspace = join(root, "workspace");
  return {
    root,
    coordinator: await TaskCoordinator.load(workspace, new TaskStore(join(root, "tasks"))),
  };
}

async function confirmRequirements(coordinator: TaskCoordinator): Promise<void> {
  await coordinator.submitRequirements(completeDraft);
  await coordinator.confirm("全部确认");
}

test("persists a dependency plan only after requirements are confirmed", async () => {
  const { root, coordinator } = await createCoordinator();

  try {
    await assert.rejects(coordinator.submitPlan(plan), /confirmed requirements/i);
    await confirmRequirements(coordinator);
    assert.equal(coordinator.canMutate(), false);
    await assert.rejects(coordinator.beginFileMutation("src/a.ts"), /task plan/i);
    await coordinator.submitPlan(plan);

    assert.equal(coordinator.snapshot.plan?.requirementRevision, 1);
    assert.equal(coordinator.canMutate(), false);
    await assert.rejects(coordinator.beginFileMutation("src/a.ts"), /Git.*prepared|development branch/i);
    assert.deepEqual(coordinator.snapshot.plan?.items, plan.items);
    const reloaded = await TaskCoordinator.load(coordinator.snapshot.workspace, new TaskStore(join(root, "tasks")));
    assert.deepEqual(reloaded.snapshot.plan?.items, plan.items);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects unknown references, duplicate IDs, and dependency cycles", async () => {
  const { root, coordinator } = await createCoordinator();

  try {
    await confirmRequirements(coordinator);
    await assert.rejects(
      coordinator.submitPlan({ ...plan, items: [{ ...plan.items[0]!, requirementIds: ["MISSING"] }, plan.items[1]!] }),
      /requirement ID/i,
    );
    await assert.rejects(
      coordinator.submitPlan({ ...plan, items: [{ ...plan.items[0]!, id: "same" }, { ...plan.items[1]!, id: "same" }] }),
      /duplicate.*plan ID/i,
    );
    await assert.rejects(
      coordinator.submitPlan({ ...plan, items: [{ ...plan.items[0]!, dependsOn: ["implement"] }, plan.items[1]!] }),
      /cycle/i,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("enforces dependency order and persists progress updates", async () => {
  const { root, coordinator } = await createCoordinator();

  try {
    await confirmRequirements(coordinator);
    await coordinator.submitPlan(plan);
    await assert.rejects(coordinator.updatePlan({ id: "implement", status: "in_progress" }), /dependencies.*completed/i);

    await coordinator.updatePlan({ id: "inspect", status: "in_progress" });
    assert.equal(coordinator.snapshot.plan?.items[0]?.status, "in_progress");
    await coordinator.updatePlan({ id: "inspect", status: "completed", note: "Inspection passed." });
    await coordinator.updatePlan({ id: "implement", status: "in_progress" });

    const item = coordinator.snapshot.plan?.items.find(({ id }) => id === "implement");
    assert.equal(item?.status, "in_progress");
    assert.equal(item?.note, undefined);
    const reloaded = await TaskCoordinator.load(coordinator.snapshot.workspace, new TaskStore(join(root, "tasks")));
    assert.equal(reloaded.snapshot.plan?.items.find(({ id }) => id === "inspect")?.status, "completed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resubmitting requirements clears the previous plan", async () => {
  const { root, coordinator } = await createCoordinator();

  try {
    await confirmRequirements(coordinator);
    await coordinator.submitPlan(plan);
    await coordinator.submitRequirements({ ...completeDraft, summary: "New revision." });
    assert.equal(coordinator.snapshot.plan, undefined);
    assert.equal(coordinator.snapshot.requirementRevision, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("renders status, progress, dependencies, and requirement links", () => {
  const rendered = renderTaskPlan({
    ...plan,
    items: [
      { ...plan.items[0]!, status: "completed" },
      { ...plan.items[1]!, status: "in_progress" },
    ],
  });

  assert.match(rendered, /任务计划/);
  assert.match(rendered, /进度：1\/2/);
  assert.match(rendered, /已完成/);
  assert.match(rendered, /进行中/);
  assert.match(rendered, /依赖：inspect/);
  assert.match(rendered, /需求：FEATURE-1/);
});
