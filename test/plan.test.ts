import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createTaskPlanFromRequirements, getTaskPlanReadiness, isTaskPlan, renderTaskPlan, renderTaskPlanReadiness, updateTaskPlanItem } from "../src/workflow/plan.js";
import { TaskCoordinator } from "../src/workflow/coordinator.js";
import { registerPlanTools } from "../src/workflow/plan-tool.js";
import { registerTaskReadinessTool } from "../src/workflow/task-readiness-tool.js";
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

test("automatically decomposes confirmed requirements into milestones and dependency-ordered subtasks", () => {
  const generated = createTaskPlanFromRequirements(completeDraft, 1, new Date("2026-08-05T00:00:00.000Z"));

  assert.equal(generated.version, 1);
  assert.equal(isTaskPlan(generated, completeDraft, 1), true);
  assert.deepEqual(generated.milestones?.map(({ id, status }) => ({ id, status })), [
    { id: "understand", status: "pending" },
    { id: "implement", status: "pending" },
    { id: "verify", status: "pending" },
    { id: "review", status: "pending" },
  ]);
  assert.deepEqual(generated.items.map(({ id }) => id), [
    "inspect-BUG-1",
    "implement-BUG-1",
    "verify-BUG-1",
    "inspect-FEATURE-1",
    "implement-FEATURE-1",
    "verify-FEATURE-1",
    "review-all",
  ]);
  assert.equal(generated.items[0]?.kind, "inspect");
  assert.equal(generated.items[0]?.milestoneId, "understand");
  assert.deepEqual(generated.items[1]?.dependsOn, ["inspect-BUG-1"]);
  assert.deepEqual(generated.items[2]?.dependsOn, ["implement-BUG-1"]);
  assert.deepEqual(generated.items.at(-1)?.dependsOn, ["verify-BUG-1", "verify-FEATURE-1"]);
  assert.equal(generated.items.at(-1)?.kind, "review");
  assert.ok(generated.items.every(({ status }) => status === "pending"));
});

test("keeps milestone status aligned with subtask progress and rejects broken milestone mappings", async () => {
  const { root, coordinator } = await createCoordinator();

  try {
    await confirmRequirements(coordinator);
    const generated = createTaskPlanFromRequirements(completeDraft, 1);
    await coordinator.submitPlan(generated);
    await coordinator.updatePlan({ id: "inspect-BUG-1", status: "in_progress" });
    assert.equal(coordinator.snapshot.plan?.milestones?.find(({ id }) => id === "understand")?.status, "in_progress");
    await coordinator.updatePlan({ id: "inspect-BUG-1", status: "completed" });
    assert.equal(coordinator.snapshot.plan?.milestones?.find(({ id }) => id === "understand")?.status, "in_progress");

    const brokenContext = await createCoordinator();
    try {
      await confirmRequirements(brokenContext.coordinator);
      const broken = createTaskPlanFromRequirements(completeDraft, 1);
      broken.milestones![0]!.taskIds = ["missing-task"];
      await assert.rejects(brokenContext.coordinator.submitPlan(broken), /milestone|task ID/i);
    } finally {
      await rm(brokenContext.root, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("suggest_plan exposes the deterministic decomposition before submission", async () => {
  const { root, coordinator } = await createCoordinator();
  const registered = new Map<string, { execute: (...args: never[]) => Promise<{ content: Array<{ type: string; text?: string }> }> }>();

  try {
    await confirmRequirements(coordinator);
    registerPlanTools({
      registerTool(tool: { name: string; execute: (...args: never[]) => Promise<{ content: Array<{ type: string; text?: string }> }> }) {
        registered.set(tool.name, tool);
      },
    } as never, coordinator);
    assert.ok(registered.has("suggest_plan"));
    const execute = registered.get("suggest_plan")!.execute as unknown as (id: string, params: Record<string, never>) => Promise<{ content: Array<{ type: string; text?: string }> }>;
    const result = await execute("suggest", {});
    assert.match(result.content[0]?.text ?? "", /里程碑/u);
    assert.match(result.content[0]?.text ?? "", /inspect-BUG-1/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("finds the current task, serial next task, ready tasks, and dependency blockers", () => {
  const generated = createTaskPlanFromRequirements(completeDraft, 1, new Date("2026-08-05T00:00:00.000Z"));
  const initial = getTaskPlanReadiness(generated);

  assert.equal(initial.status, "ready");
  assert.equal(initial.next?.id, "inspect-BUG-1");
  assert.deepEqual(initial.ready.map(({ id }) => id), ["inspect-BUG-1", "inspect-FEATURE-1"]);
  assert.deepEqual(initial.blocked.find(({ id }) => id === "implement-BUG-1")?.blockers, ["inspect-BUG-1"]);
  assert.deepEqual(initial.blocked.find(({ id }) => id === "review-all")?.blockers, ["verify-BUG-1", "verify-FEATURE-1"]);

  const inProgress = updateTaskPlanItem(generated, { id: "inspect-BUG-1", status: "in_progress" });
  const active = getTaskPlanReadiness(inProgress);
  assert.equal(active.status, "in_progress");
  assert.equal(active.current?.id, "inspect-BUG-1");
  assert.equal(active.next, undefined);

  const afterInspection = updateTaskPlanItem(inProgress, { id: "inspect-BUG-1", status: "completed" });
  const next = getTaskPlanReadiness(afterInspection);
  assert.equal(next.status, "ready");
  assert.equal(next.next?.id, "implement-BUG-1");
  assert.deepEqual(next.ready.map(({ id }) => id), ["implement-BUG-1", "inspect-FEATURE-1"]);
});

test("task_readiness exposes a read-only execution hint", async () => {
  const generated = createTaskPlanFromRequirements(completeDraft, 1);
  const registered = new Map<string, { execute: (...args: never[]) => Promise<{ content: Array<{ type: string; text?: string }>; details?: unknown }> }>();
  registerTaskReadinessTool({
    registerTool(tool: { name: string; execute: (...args: never[]) => Promise<{ content: Array<{ type: string; text?: string }>; details?: unknown }> }) {
      registered.set(tool.name, tool);
    },
  } as never, { snapshot: { plan: generated } } as never);

  const tool = registered.get("task_readiness");
  assert.ok(tool);
  const result = await tool.execute();
  assert.match(result.content[0]?.text ?? "", /下一任务/u);
  assert.equal((result.details as { next?: { id: string } }).next?.id, "inspect-BUG-1");
});

test("task readiness previews only scope-disjoint parallel groups", () => {
  const readiness = getTaskPlanReadiness({
    version: 1,
    requirementRevision: 1,
    items: [
      { id: "a", title: "A", requirementIds: ["BUG-1"], dependsOn: [], status: "pending", scope: ["src/a.ts"] },
      { id: "b", title: "B", requirementIds: ["FEATURE-1"], dependsOn: [], status: "pending", scope: ["src/b.ts"] },
      { id: "c", title: "C", requirementIds: ["FEATURE-1"], dependsOn: [], status: "pending", scope: ["src"] },
      { id: "d", title: "D", requirementIds: ["FEATURE-1"], dependsOn: ["a"], status: "pending", scope: ["src/d.ts"] },
    ],
    updatedAt: "2026-08-05T00:00:00.000Z",
  });

  assert.deepEqual(readiness.parallelGroups.map(({ tasks }) => tasks.map(({ id }) => id)), [["a", "b"], ["c"]]);
  assert.match(renderTaskPlanReadiness(readiness), /并行预览/u);
});
