import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { TaskStore } from "../src/workflow/task-store.js";
import type { TaskState } from "../src/workflow/types.js";

test("saves and reloads a version-1 intake state without secrets", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-task-store-"));
  const workspace = join(root, "workspace");
  const state: TaskState = {
    version: 1,
    workspace,
    stage: "intake",
    requirementRevision: 0,
    confirmedRequirementIds: [],
    changedFiles: [],
    updatedAt: "2026-07-31T00:00:00.000Z",
  };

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
