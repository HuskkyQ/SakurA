import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { TaskCoordinator } from "../src/sakura/workflow/coordinator.js";
import { TaskStore } from "../src/sakura/workflow/task-store.js";
import type { TaskState } from "../src/sakura/workflow/types.js";

class FailingTaskStore extends TaskStore {
  failSaves = false;
  override async save(state: TaskState, expectedState: TaskState | undefined): Promise<void> {
    if (this.failSaves) throw new Error("storage unavailable");
    await super.save(state, expectedState);
  }
}

test("persists, excludes, releases, and explicitly recovers a multi-agent lease", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-multi-agent-lease-"));
  const workspace = join(root, "workspace");
  const storeRoot = join(root, "tasks");
  try {
    const coordinator = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    const lease = await coordinator.acquireMultiAgentLease("batch-1", "owner-1", ["s1", "s2"]);
    assert.equal(lease.status, "active");
    assert.equal(coordinator.canMutate(), false);
    assert.equal(coordinator.canUpdatePlan(), false);
    await assert.rejects(coordinator.acquireMultiAgentLease("batch-2", "owner-1", ["s3"]), /already active/i);

    const restored = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    assert.equal(restored.snapshot.multiAgentLease?.batchId, "batch-1");
    await restored.markMultiAgentLeaseStale();
    assert.equal(restored.snapshot.multiAgentLease?.status, "stale");
    await assert.rejects(restored.releaseMultiAgentLease("batch-1", "owner-1"), /active/i);
    await assert.rejects(restored.recoverMultiAgentLease("wrong"), /matching/i);
    await restored.recoverMultiAgentLease("batch-1");
    assert.equal(restored.snapshot.multiAgentLease, undefined);

    const fresh = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    await fresh.acquireMultiAgentLease("batch-2", "owner-2", ["s3"]);
    await fresh.releaseMultiAgentLease("batch-2", "owner-2");
    assert.equal(fresh.snapshot.multiAgentLease, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps mutations fail-closed when lease release persistence fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-multi-agent-lease-fail-"));
  const workspace = join(root, "workspace");
  const storeRoot = join(root, "tasks");
  const store = new FailingTaskStore(storeRoot);
  try {
    const coordinator = await TaskCoordinator.load(workspace, store);
    await coordinator.acquireMultiAgentLease("batch-1", "owner-1", ["s1"]);
    store.failSaves = true;
    await assert.rejects(coordinator.releaseMultiAgentLease("batch-1", "owner-1"), /storage unavailable/);
    assert.equal(coordinator.snapshot.multiAgentLease?.batchId, "batch-1");
    const restored = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    assert.equal(restored.snapshot.multiAgentLease?.batchId, "batch-1");
    assert.equal(restored.canMutate(), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
