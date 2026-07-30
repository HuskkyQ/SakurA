import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { decideToolCall } from "../src/workflow/policy.js";
import { TaskCoordinator } from "../src/workflow/coordinator.js";
import { TaskStateConflictError, TaskStore } from "../src/workflow/task-store.js";
import type { RequirementDraft, TaskState } from "../src/workflow/types.js";

class FailingTaskStore extends TaskStore {
  failSaves = false;

  override async save(state: TaskState, expectedState: TaskState | undefined): Promise<void> {
    if (this.failSaves) {
      throw new Error("storage unavailable");
    }
    await super.save(state, expectedState);
  }
}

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
    assert.deepEqual(coordinator.snapshot.confirmedRequirementIds, []);
    assert.equal(coordinator.canMutate(), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects undeclared requirement fields before persistence", async () => {
  const { root, coordinator } = await createCoordinator();
  const store = new TaskStore(join(root, "tasks"));
  const unsafeDraft = {
    ...completeDraft,
    secret: "API_KEY=secret-value-123",
    items: [{ ...completeDraft.items[0]!, credential: "sk-test-secret-1234567890" }],
  };

  try {
    await assert.rejects(
      coordinator.submitRequirements(unsafeDraft as RequirementDraft),
      /Invalid requirements:.*undeclared/i,
    );
    assert.equal(coordinator.snapshot.requirements, undefined);
    await assert.rejects(readFile(store.pathFor(coordinator.snapshot.workspace), "utf8"), /ENOENT/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects invalid requirement semantics before persistence", async () => {
  const { root, coordinator } = await createCoordinator();
  const invalidDrafts: Array<{ draft: RequirementDraft; message: RegExp }> = [
    {
      draft: { ...completeDraft, summary: " " },
      message: /Invalid requirements: summary/i,
    },
    {
      draft: {
        ...completeDraft,
        items: [completeDraft.items[0]!, { ...completeDraft.items[0]!, title: "duplicate" }],
      },
      message: /Invalid requirements: duplicate item ID/i,
    },
    {
      draft: {
        ...completeDraft,
        items: [{ ...completeDraft.items[0]!, kind: "feature" }],
      },
      message: /Invalid requirements: items\[0\] ID-kind mismatch/i,
    },
    {
      draft: {
        ...completeDraft,
        questions: [
          { id: "Q-1", question: "x", hypotheses: ["a", "b"] },
          { id: "Q-1", question: "y", hypotheses: ["a", "b"] },
        ],
      },
      message: /Invalid requirements: duplicate question ID/i,
    },
    {
      draft: {
        ...completeDraft,
        items: [{ ...completeDraft.items[0]!, acceptanceCriteria: [""] }],
      },
      message: /Invalid requirements: items\[0\].acceptanceCriteria\[0\]/i,
    },
    {
      draft: {
        ...completeDraft,
        questions: [{ id: "Q-1", question: "x", hypotheses: ["only one"] }],
      },
      message: /Invalid requirements: questions\[0\].hypotheses/i,
    },
  ];

  try {
    for (const { draft, message } of invalidDrafts) {
      await assert.rejects(coordinator.submitRequirements(draft), message);
    }
    assert.equal(coordinator.snapshot.requirements, undefined);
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

    assert.deepEqual(coordinator.snapshot.confirmedRequirementIds, []);
    assert.equal(coordinator.snapshot.requirementRevision, 2);
    assert.equal(coordinator.canMutate(), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refreshes revision two instead of letting a stale revision-one confirmation overwrite it", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-coordinator-cas-"));
  const workspace = join(root, "workspace");
  const storeRoot = join(root, "tasks");
  const coordinatorA = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));

  try {
    await coordinatorA.submitRequirements(completeDraft);
    const coordinatorB = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    await coordinatorB.submitRequirements({ ...completeDraft, summary: "Revision two." });

    await assert.rejects(coordinatorA.confirm("确认全部"), TaskStateConflictError);
    assert.equal(coordinatorA.snapshot.requirementRevision, 2);
    assert.equal(coordinatorA.snapshot.requirements?.summary, "Revision two.");
    assert.equal(coordinatorA.snapshot.stage, "awaiting_requirements_confirmation");

    const disk = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    assert.equal(disk.snapshot.requirementRevision, 2);
    assert.equal(disk.snapshot.stage, "awaiting_requirements_confirmation");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("allows only one of two initial coordinators to submit and refreshes the loser", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-coordinator-initial-cas-"));
  const workspace = join(root, "workspace");
  const storeRoot = join(root, "tasks");
  const coordinatorA = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
  const coordinatorB = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));

  try {
    const submissions = await Promise.allSettled([
      coordinatorA.submitRequirements({ ...completeDraft, summary: "Coordinator A." }),
      coordinatorB.submitRequirements({ ...completeDraft, summary: "Coordinator B." }),
    ]);

    assert.equal(submissions.filter((result) => result.status === "fulfilled").length, 1);
    const rejected = submissions.find((result) => result.status === "rejected");
    assert.ok(rejected?.status === "rejected");
    assert.ok(rejected.reason instanceof TaskStateConflictError);
    assert.deepEqual(coordinatorA.snapshot, coordinatorB.snapshot);
    assert.equal(coordinatorA.snapshot.requirementRevision, 1);
    assert.equal(coordinatorA.snapshot.stage, "awaiting_requirements_confirmation");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fails closed in memory when recording a changed file cannot be persisted", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-coordinator-record-failure-"));
  const workspace = join(root, "workspace");
  const store = new FailingTaskStore(join(root, "tasks"));
  const coordinator = await TaskCoordinator.load(workspace, store);

  try {
    await coordinator.submitRequirements(completeDraft);
    await coordinator.confirm("确认全部");
    store.failSaves = true;

    await assert.rejects(coordinator.recordChangedFile("src/a.ts"), /storage unavailable/);
    assert.equal(coordinator.snapshot.stage, "blocked");
    assert.match(coordinator.snapshot.blockedReason ?? "", /record|change/i);
    assert.doesNotMatch(coordinator.snapshot.blockedReason ?? "", /storage unavailable/i);
    assert.equal(coordinator.canMutate(), false);
    store.failSaves = false;
    await coordinator.refresh();
    assert.equal(coordinator.snapshot.stage, "blocked");
    assert.equal(coordinator.canMutate(), false);
    for (const tool of [
      ["edit", {}],
      ["write", {}],
      ["bash", { command: "pnpm test" }],
    ] as const) {
      assert.equal(decideToolCall(coordinator.snapshot.stage, tool[0], tool[1]).allowed, false);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("does not publish a failed persistence update", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-coordinator-"));
  const workspace = join(root, "workspace");
  const store = new FailingTaskStore(join(root, "tasks"));
  const coordinator = await TaskCoordinator.load(workspace, store);

  try {
    await coordinator.submitRequirements(completeDraft);
    const beforeConfirm = coordinator.snapshot;
    store.failSaves = true;

    await assert.rejects(coordinator.confirm("确认 BUG-1"), /storage unavailable/);
    assert.deepEqual(coordinator.snapshot, beforeConfirm);
    assert.equal(coordinator.canMutate(), false);
    assert.equal(coordinator.snapshot.stage, "awaiting_requirements_confirmation");

    await assert.rejects(coordinator.submitRequirements({ ...completeDraft, summary: "Changed" }), /storage unavailable/);
    await assert.rejects(coordinator.recordChangedFile("src/a.ts"), /storage unavailable/);
    assert.deepEqual(coordinator.snapshot, beforeConfirm);

    store.failSaves = false;
    await coordinator.recordChangedFile("src/a.ts");
    assert.deepEqual(coordinator.snapshot.changedFiles, ["src/a.ts"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("serializes concurrent changed-file updates and persists both paths", async () => {
  const { root, coordinator } = await createCoordinator();

  try {
    await Promise.all([
      coordinator.recordChangedFile("src/z.ts"),
      coordinator.recordChangedFile("src/a.ts"),
      coordinator.recordChangedFile("src/z.ts"),
    ]);

    assert.deepEqual(coordinator.snapshot.changedFiles, ["src/a.ts", "src/z.ts"]);
    const restored = await TaskCoordinator.load(coordinator.snapshot.workspace, new TaskStore(join(root, "tasks")));
    assert.deepEqual(restored.snapshot.changedFiles, ["src/a.ts", "src/z.ts"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sanitizes requirement secrets before retaining or persisting them", async () => {
  const { root, coordinator } = await createCoordinator();
  const draft: RequirementDraft = {
    ...completeDraft,
    summary: "sk-test-secret-1234567890 API_KEY=secret-value-123 Bearer bearer-secret-123 token: token-secret-123",
  };

  try {
    await coordinator.submitRequirements(draft);
    const snapshot = coordinator.snapshot;
    const serialized = JSON.stringify(snapshot);
    const persisted = await readFile(new TaskStore(join(root, "tasks")).pathFor(snapshot.workspace), "utf8");
    for (const secret of ["sk-test-secret-1234567890", "secret-value-123", "bearer-secret-123", "token-secret-123"]) {
      assert.doesNotMatch(serialized, new RegExp(secret));
      assert.doesNotMatch(persisted, new RegExp(secret));
    }
    assert.match(snapshot.requirements?.summary ?? "", /\[REDACTED\]/);
    assert.equal(snapshot.requirements?.items[0]?.title, "Fix the broken command.");

    const restored = await TaskCoordinator.load(snapshot.workspace, new TaskStore(join(root, "tasks")));
    assert.deepEqual(restored.snapshot.requirements, snapshot.requirements);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("normalizes all-confirmation input and rejects embedded requirement IDs", async () => {
  const { root, coordinator } = await createCoordinator();

  try {
    await coordinator.submitRequirements(completeDraft);
    await assert.rejects(coordinator.confirm("XBUG-1"), /no valid requirement IDs/i);
    await assert.rejects(coordinator.confirm("xBUG-1"), /no valid requirement IDs/i);
    const result = await coordinator.confirm("  确认全部  ");
    assert.equal(result.completed, true);
    assert.equal(coordinator.canMutate(), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("preserves short schema prose while redacting only credential-shaped values", async () => {
  const { root, coordinator } = await createCoordinator();
  const summary = "token: string; token: AuthenticationToken; secret=false; secret=environmentVariable; access_token: optional; access_token: OptionalCredential; Bearer token text; Bearer authentication; API_KEY=<placeholder>; access_token=long-access-token-123";

  try {
    await coordinator.submitRequirements({ ...completeDraft, summary });
    const snapshot = coordinator.snapshot;
    const persisted = await readFile(new TaskStore(join(root, "tasks")).pathFor(snapshot.workspace), "utf8");

    assert.match(snapshot.requirements?.summary ?? "", /token: string; token: AuthenticationToken; secret=false; secret=environmentVariable; access_token: optional; access_token: OptionalCredential; Bearer token text; Bearer authentication; API_KEY=<placeholder>/);
    assert.doesNotMatch(snapshot.requirements?.summary ?? "", /long-access-token-123/);
    assert.doesNotMatch(persisted, /long-access-token-123/);
    assert.equal(snapshot.requirementsHash?.length, 64);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
