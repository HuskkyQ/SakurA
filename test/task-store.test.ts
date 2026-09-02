import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { hashRequirements, TaskStateConflictError, TaskStore } from "../src/sakura/workflow/task-store.js";
import type { RequirementDraft, TaskState } from "../src/sakura/workflow/types.js";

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

function implementingState(
  workspace: string,
  requirements: RequirementDraft,
  confirmedRequirementIds = requirements.items.map((item) => item.id),
): TaskState {
  return {
    ...intakeState(workspace),
    stage: "implementing",
    requirementRevision: 1,
    requirements,
    requirementsHash: hashRequirements(requirements),
    confirmedRequirementIds,
  };
}

test("saves and reloads a version-1 intake state without secrets", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-task-store-"));
  const workspace = join(root, "workspace");
  const state = intakeState(workspace);

  try {
    const store = new TaskStore(root);

    assert.equal(await store.load(workspace), undefined);
    await store.save(state, undefined);

    const stored = await readFile(store.pathFor(workspace), "utf8");
    assert.match(stored, /"stage": "intake"/);
    assert.equal(stored.endsWith("\n"), true);
    assert.doesNotMatch(stored, /api[_-]?key|sk-[a-z0-9]{20,}/i);
    assert.deepEqual(await store.load(workspace), state);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("drops the removed preflight marker when loading a legacy task state", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-task-store-legacy-"));
  const workspace = join(root, "workspace");
  const store = new TaskStore(root);
  const legacyState = {
    ...intakeState(workspace),
    preflight: {
      status: "required",
      inputHash: "0".repeat(64),
      updatedAt: "2026-08-08T00:00:00.000Z",
    },
  };

  try {
    await writeFile(store.pathFor(workspace), JSON.stringify(legacyState));
    assert.deepEqual(await store.load(workspace), intakeState(workspace));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("saves and reloads prepared Git state only with a matching confirmed plan", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-task-store-git-"));
  const workspace = join(root, "workspace");
  const requirements: RequirementDraft = {
    summary: "Prepare Git safely.",
    source: "text",
    items: [{ id: "FEATURE-1", kind: "feature", title: "Prepare Git", scope: [], acceptanceCriteria: ["branch is created"] }],
    questions: [],
  };
  const state: TaskState = {
    ...implementingState(workspace, requirements),
    plan: {
      version: 1,
      requirementRevision: 1,
      items: [{ id: "git", title: "Prepare Git", requirementIds: ["FEATURE-1"], dependsOn: [], status: "pending" }],
      updatedAt: "2026-08-02T00:00:00.000Z",
    },
    git: {
      requirementRevision: 1,
      status: "prepared",
      repositoryRoot: workspace,
      remoteName: "origin",
      defaultBranch: "main",
      developmentBranch: "sakura/feat/prepare-git",
      syncedCommit: "0123456789012345678901234567890123456789",
      preparedAt: "2026-08-02T00:00:00.000Z",
    },
  };

  try {
    const store = new TaskStore(join(root, "tasks"));
    await store.save(state, undefined);
    assert.deepEqual(await store.load(workspace), state);

    const malformed = [
      { ...state, git: { ...state.git, requirementRevision: 2 } },
      { ...state, git: { ...state.git, developmentBranch: "/tmp/unsafe" } },
      { ...state, git: { ...state.git, syncedCommit: "not-a-commit" } },
      { ...state, git: { requirementRevision: 1, status: "prepared" } },
      { ...state, plan: undefined },
    ];
    for (const candidate of malformed) {
      await assert.rejects(store.save(candidate as TaskState, state), /Git|plan|invalid/i);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("serializes concurrent compare-and-swap writes so only one stale snapshot wins", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-task-store-"));
  const workspace = join(root, "workspace");
  const store = new TaskStore(root);
  const initial = intakeState(workspace);

  try {
    await store.save(initial, undefined);
    const writes = await Promise.allSettled([
      store.save({ ...initial, updatedAt: "2026-07-31T00:00:01.000Z" }, initial),
      store.save({ ...initial, updatedAt: "2026-07-31T00:00:02.000Z" }, initial),
    ]);

    assert.equal(writes.filter((result) => result.status === "fulfilled").length, 1);
    const rejected = writes.find((result) => result.status === "rejected");
    assert.ok(rejected?.status === "rejected");
    assert.ok(rejected.reason instanceof TaskStateConflictError);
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
    { ...intakeState(workspace), unexpectedSecret: "API_KEY=secret-value-123" },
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
    implementingState(workspace, { summary: "x", source: "text", items: [], questions: [] }),
    implementingState(workspace, {
        summary: "x",
        source: "text",
        items: [
          { id: "BUG-1", kind: "bug", title: "x", scope: [], acceptanceCriteria: ["ok"] },
          { id: "BUG-1", kind: "bug", title: "x", scope: [], acceptanceCriteria: ["ok"] },
        ],
        questions: [],
      }),
    implementingState(workspace, {
        summary: "x",
        source: "text",
        items: [{ id: "NOT-1", kind: "bug", title: "x", scope: [], acceptanceCriteria: ["ok"] }],
        questions: [],
      }),
    implementingState(workspace, {
        summary: "x",
        source: "text",
        items: [{ id: "BUG-1", kind: "bug", title: "x", scope: [], acceptanceCriteria: ["ok"] }],
        questions: [],
      }, ["BUG-1", "FEATURE-1"]),
    implementingState(workspace, {
      summary: "x",
      source: "text",
      items: [{ id: "BUG-0", kind: "bug", title: "x", scope: [], acceptanceCriteria: ["ok"] }],
      questions: [],
    }),
    implementingState(workspace, {
      summary: "x",
      source: "text",
      items: [{ id: "BUG-01", kind: "bug", title: "x", scope: [], acceptanceCriteria: ["ok"] }],
      questions: [],
    }),
    implementingState(workspace, {
      summary: "x",
      source: "text",
      items: [{ id: "BUG-1", kind: "feature", title: "x", scope: [], acceptanceCriteria: ["ok"] }],
      questions: [],
    }),
    implementingState(workspace, {
      summary: "x",
      source: "text",
      items: [{ id: "BUG-1", kind: "bug", title: "x", scope: [], acceptanceCriteria: [] }],
      questions: [],
    }),
    {
      ...implementingState(workspace, {
        summary: "x",
        source: "text",
        items: [{ id: "BUG-1", kind: "bug", title: "x", scope: [], acceptanceCriteria: ["ok"] }],
        questions: [{ id: "Q-0", question: "x", hypotheses: ["a"] }],
      }),
      stage: "awaiting_requirements_confirmation",
    },
    {
      ...implementingState(workspace, {
        summary: "x",
        source: "text",
        items: [{ id: "BUG-1", kind: "bug", title: "x", scope: [], acceptanceCriteria: ["ok"] }],
        questions: [],
      }),
      requirementsHash: "a".repeat(64),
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

test("does not retain undeclared task-state fields when saving", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-task-store-"));
  const workspace = join(root, "workspace");
  const store = new TaskStore(root);
  const state = { ...intakeState(workspace), leakedCredential: "API_KEY=secret-value-123" };

  try {
    await store.save(state, undefined);
    const persisted = await readFile(store.pathFor(workspace), "utf8");
    assert.doesNotMatch(persisted, /leakedCredential|secret-value-123/);
    assert.deepEqual(await store.load(workspace), intakeState(workspace));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects tampered unsafe text before returning it", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-task-store-"));
  const workspace = join(root, "workspace");
  const store = new TaskStore(root);
  const redactedRequirements: RequirementDraft = {
    summary: "API_KEY=[REDACTED]",
    source: "text",
    items: [{ id: "BUG-1", kind: "bug", title: "x", scope: [], acceptanceCriteria: ["ok"] }],
    questions: [],
  };
  const unsafeState: TaskState = {
    ...implementingState(workspace, redactedRequirements),
    requirements: { ...redactedRequirements, summary: "API_KEY=secret-value-123" },
  };

  try {
    await writeFile(store.pathFor(workspace), JSON.stringify(unsafeState));
    await assert.rejects(store.load(workspace), /invalid|unsafe/i);

    await writeFile(store.pathFor(workspace), JSON.stringify({
      ...intakeState(workspace),
      stage: "blocked",
      blockedReason: "API_KEY=blocked-secret-123",
    }));
    await assert.rejects(store.load(workspace), /invalid|unsafe/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sanitizes blocked reasons and recomputes requirement hashes before saving", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-task-store-"));
  const workspace = join(root, "workspace");
  const store = new TaskStore(root);
  const state: TaskState = {
    ...intakeState(workspace),
    stage: "blocked",
    blockedReason: "API_KEY=blocked-secret-123",
    requirementRevision: 1,
    requirements: {
      summary: "API_KEY=secret-value-123",
      source: "text",
      items: [{ id: "BUG-1", kind: "bug", title: "x", scope: [], acceptanceCriteria: ["ok"] }],
      questions: [],
    },
    requirementsHash: "stale",
  };

  try {
    await store.save(state, undefined);
    const persisted = await readFile(store.pathFor(workspace), "utf8");
    const restored = await store.load(workspace);

    assert.doesNotMatch(persisted, /blocked-secret-123|secret-value-123/);
    assert.doesNotMatch(restored?.blockedReason ?? "", /blocked-secret-123/);
    assert.notEqual(restored?.requirementsHash, "stale");
    assert.equal(restored?.requirementsHash, hashRequirements(restored?.requirements!));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
