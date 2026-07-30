import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { TaskStore } from "../src/workflow/task-store.js";
import type { TaskState } from "../src/workflow/types.js";

function intakeState(workspace: string): TaskState {
  return {
    version: 1,
    workspace,
    stage: "intake",
    requirementRevision: 0,
    confirmedRequirementIds: [],
    changedFiles: [],
    updatedAt: "2026-07-31T00:00:00.000Z",
  };
}

test("saves and reloads a version-1 intake state without secrets", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-task-store-"));
  const workspace = join(root, "workspace");
  const state = intakeState(workspace);

  try {
    const store = new TaskStore(root);

    assert.equal(await store.load(workspace), undefined);
    await store.save(state);

    const stored = await readFile(store.pathFor(workspace), "utf8");
    assert.match(stored, /"stage": "intake"/);
    assert.equal(stored.endsWith("\n"), true);
    assert.doesNotMatch(stored, /api[_-]?key|sk-[a-z0-9]{20,}/i);
    assert.deepEqual(await store.load(workspace), state);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("concurrent saves use independent temporary files", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-task-store-"));
  const workspace = join(root, "workspace");
  const store = new TaskStore(root);

  try {
    await Promise.all([
      store.save({ ...intakeState(workspace), updatedAt: "2026-07-31T00:00:01.000Z" }),
      store.save({ ...intakeState(workspace), updatedAt: "2026-07-31T00:00:02.000Z" }),
    ]);

    const state = await store.load(workspace);
    assert.ok(state);
    assert.ok(["2026-07-31T00:00:01.000Z", "2026-07-31T00:00:02.000Z"].includes(state.updatedAt));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects malformed states and incomplete implementing states", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-task-store-"));
  const workspace = join(root, "workspace");
  const store = new TaskStore(root);
  const malformedStates: unknown[] = [
    { ...intakeState(workspace), stage: "unknown" },
    { ...intakeState(workspace), changedFiles: [1] },
    { ...intakeState(workspace), blockedReason: 1 },
    { ...intakeState(workspace), stage: "implementing", requirementRevision: 1 },
    {
      ...intakeState(workspace),
      stage: "implementing",
      requirementRevision: 1,
      requirementsHash: "hash",
      requirements: {
        summary: "x",
        source: "text",
        items: [{ id: "BUG-1", kind: "bug", title: "x", scope: [1], acceptanceCriteria: [] }],
        questions: [],
      },
      confirmedRequirementIds: ["BUG-1"],
    },
  ];

  try {
    for (const malformed of malformedStates) {
      await writeFile(store.pathFor(workspace), JSON.stringify(malformed));
      await assert.rejects(store.load(workspace), /invalid|unsupported/i);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
