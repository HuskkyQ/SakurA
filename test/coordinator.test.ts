import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { TaskCoordinator } from "../src/workflow/coordinator.js";
import { TaskStore } from "../src/workflow/task-store.js";
import type { RequirementDraft } from "../src/workflow/types.js";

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

async function createCoordinator() {
  const root = await mkdtemp(join(tmpdir(), "sakura-coordinator-"));
  const workspace = join(root, "workspace");
  return {
    root,
    coordinator: await TaskCoordinator.load(workspace, new TaskStore(join(root, "tasks"))),
  };
}

test("requires every item confirmation before mutation", async () => {
  const { root, coordinator } = await createCoordinator();

  try {
    await coordinator.submitRequirements(completeDraft);
    assert.equal(coordinator.canMutate(), false);

    const partial = await coordinator.confirm("确认 BUG-1");
    assert.deepEqual(partial, { confirmedIds: ["BUG-1"], completed: false });
    assert.equal(coordinator.canMutate(), false);

    const completed = await coordinator.confirm("确认 FEATURE-1");
    assert.deepEqual(completed, { confirmedIds: ["BUG-1", "FEATURE-1"], completed: true });
    assert.equal(coordinator.canMutate(), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("does not confirm a draft while questions remain", async () => {
  const { root, coordinator } = await createCoordinator();
  const draft: RequirementDraft = {
    ...completeDraft,
    questions: [{ id: "Q-1", question: "Which behavior is intended?", hypotheses: ["A", "B"] }],
  };

  try {
    await coordinator.submitRequirements(draft);

    await assert.rejects(coordinator.confirm("全部确认"), /unresolved questions/i);
    assert.deepEqual(coordinator.snapshot().confirmedRequirementIds, []);
    assert.equal(coordinator.canMutate(), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resubmitting requirements clears confirmations and starts revision two", async () => {
  const { root, coordinator } = await createCoordinator();

  try {
    await coordinator.submitRequirements(completeDraft);
    await coordinator.confirm("确认全部");
    assert.equal(coordinator.canMutate(), true);

    await coordinator.submitRequirements({ ...completeDraft, summary: "Changed summary." });

    assert.deepEqual(coordinator.snapshot().confirmedRequirementIds, []);
    assert.equal(coordinator.snapshot().requirementRevision, 2);
    assert.equal(coordinator.canMutate(), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
