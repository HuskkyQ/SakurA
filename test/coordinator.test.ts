import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, rmdir, utimes } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { decideToolCall } from "../src/sakura/workflow/policy.js";
import { TaskCoordinator } from "../src/sakura/workflow/coordinator.js";
import type { CheckRunResult } from "../src/sakura/features/review/service.js";
import type {
  GitCommitResult,
  GitMergeResult,
  GitPreparationResult,
  GitPullRequestResult,
  GitPushResult,
  GitRollbackResult,
} from "../src/sakura/features/git/service.js";
import { TaskStateConflictError, TaskStore } from "../src/sakura/workflow/task-store.js";
import type { RequirementDraft, ReviewReport, TaskPlan, TaskState } from "../src/sakura/workflow/types.js";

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

const completePlan: TaskPlan = {
  version: 1,
  requirementRevision: 1,
  items: [{
    id: "implement",
    title: "Implement the confirmed workflow.",
    requirementIds: ["BUG-1", "FEATURE-1"],
    dependsOn: [],
    status: "pending",
  }],
  updatedAt: "2026-08-02T00:00:00.000Z",
};

const reviewWithFinding: ReviewReport = {
  version: 1,
  requirementRevision: 1,
  status: "findings",
  summary: "发现一个高风险问题。",
  changedFiles: ["src/a.ts"],
  findings: [{
    id: "REV-1",
    category: "issue",
    severity: "high",
    file: "src/a.ts",
    line: 7,
    title: "未经校验的输入",
    reason: "输入直接进入危险调用。",
    impact: "可能造成运行时错误。",
    suggestion: "在调用前增加校验。",
  }],
  updatedAt: "2026-08-02T00:00:00.000Z",
};

async function createCoordinator() {
  const root = await mkdtemp(join(tmpdir(), "sakura-coordinator-"));
  const workspace = join(root, "workspace");
  return {
    root,
    coordinator: await TaskCoordinator.load(workspace, new TaskStore(join(root, "tasks"))),
  };
}

const preparedGitResult = (workspace: string): GitPreparationResult => ({
  repositoryRoot: workspace,
  remoteName: "origin",
  remoteUrl: "https://example.test/sakura.git",
  defaultBranch: "main",
  developmentBranch: "sakura/feat/test-task",
  previousDefaultCommit: "0123456789012345678901234567890123456789",
  syncedCommit: "0123456789012345678901234567890123456789",
  currentBranch: "sakura/feat/test-task",
  preparedAt: "2026-08-02T00:00:00.000Z",
});

async function allowCoordinatorMutations(coordinator: TaskCoordinator): Promise<void> {
  await coordinator.beginGitPreparation();
  await coordinator.completeGitPreparation(preparedGitResult(coordinator.snapshot.workspace));
}

const cleanReview: ReviewReport = {
  version: 1,
  requirementRevision: 1,
  status: "clean",
  summary: "Review clean.",
  changedFiles: ["src/a.ts"],
  findings: [],
  updatedAt: "2026-08-02T00:00:00.000Z",
};

const passedChecks: CheckRunResult = {
  status: "passed",
  impact: {
    version: 1,
    status: "ready",
    changedFiles: ["src/a.ts"],
    affectedFiles: ["src/b.ts"],
    affectedTests: ["test/a.test.ts"],
    dependencyEdges: [{ from: "src/b.ts", to: "src/a.ts" }],
    risk: "medium",
    confidence: "high",
    fullCheckRequired: false,
    warnings: [],
    updatedAt: "2026-08-02T00:00:00.000Z",
  },
  selectedChecks: ["check", "test"],
  skippedChecks: [],
  checks: [],
  diagnostics: [],
  testGaps: [],
  semantic: {
    version: 1,
    status: "ready",
    confidence: "high",
    changes: [{
      kind: "signature_changed",
      file: "src/a.ts",
      line: 3,
      name: "createUser",
      confidence: "high",
      summary: "导出符号签名发生变化：createUser",
      evidence: "基线签名：<>(name:string):string；当前签名：<>(name:string,role:string):string",
      affectedFiles: ["src/b.ts"],
      affectedTests: ["test/a.test.ts"],
    }],
    warnings: [],
  },
  warnings: [],
};

const committedGitResult: GitCommitResult = {
  commitSha: "a".repeat(40),
  branch: "sakura/feat/test-task",
  message: "feat: complete task",
  changedFiles: ["src/a.ts"],
  committedAt: "2026-08-02T00:00:00.000Z",
};

const pushedGitResult: GitPushResult = {
  branch: "sakura/feat/test-task",
  remoteName: "origin",
  remoteUrl: "https://example.test/sakura.git",
  commitSha: "a".repeat(40),
  pushedAt: "2026-08-02T00:01:00.000Z",
};

const pullRequestGitResult: GitPullRequestResult = {
  number: 17,
  url: "https://github.com/HuskkyQ/SakurA/pull/17",
  title: "feat: complete task",
  baseBranch: "main",
  headBranch: "sakura/feat/test-task",
  createdAt: "2026-08-02T00:02:00.000Z",
};

const mergedGitResult: GitMergeResult = {
  number: 17,
  commitSha: "b".repeat(40),
  mergedAt: "2026-08-02T00:03:00.000Z",
};

const rollbackGitResult: GitRollbackResult = {
  revertedCommitSha: "a".repeat(40),
  rollbackCommitSha: "c".repeat(40),
  branch: "sakura/task/rollback-17",
  createdAt: "2026-08-02T00:04:00.000Z",
};

test("persists the Git delivery lifecycle and blocks commit until the plan, Review, and checks are complete", async () => {
  const { root, coordinator } = await createCoordinator();
  try {
    await coordinator.submitRequirements(completeDraft);
    await coordinator.confirm("确认全部");
    await coordinator.submitPlan(completePlan);
    await allowCoordinatorMutations(coordinator);

    await assert.rejects(coordinator.recordGitCommit(committedGitResult), /plan|Review|checks/i);
    await coordinator.updatePlan({ id: "implement", status: "in_progress" });
    await coordinator.updatePlan({ id: "implement", status: "completed" });
    await coordinator.submitReview(cleanReview);
    await coordinator.recordCheckResult(passedChecks);
    assert.deepEqual(coordinator.snapshot.quality?.impact?.affectedTests, ["test/a.test.ts"]);
    assert.equal(coordinator.snapshot.quality?.checks.semantic?.changes[0]?.name, "createUser");
    await coordinator.approveGitDelivery("commit");
    await coordinator.beginGitDelivery("commit");
    assert.equal(coordinator.snapshot.git?.delivery?.inFlight?.operation, "commit");
    await coordinator.recordGitCommit(committedGitResult);
    assert.equal(coordinator.snapshot.git?.delivery?.status, "committed");

    await coordinator.approveGitDelivery("push");
    await coordinator.beginGitDelivery("push");
    await coordinator.recordGitPush(pushedGitResult);
    assert.equal(coordinator.snapshot.git?.delivery?.status, "pushed");
    await coordinator.approveGitDelivery("create_pr");
    await coordinator.beginGitDelivery("create_pr");
    await coordinator.recordGitPullRequest(pullRequestGitResult);
    assert.equal(coordinator.snapshot.git?.delivery?.pullRequest?.number, 17);
    await coordinator.approveGitDelivery("merge");
    await coordinator.beginGitDelivery("merge");
    await coordinator.recordGitMerge(mergedGitResult);
    assert.equal(coordinator.snapshot.git?.delivery?.status, "merged");
    await coordinator.approveGitDelivery("rollback");
    await coordinator.beginGitDelivery("rollback");
    await coordinator.recordGitRollback(rollbackGitResult);
    assert.equal(coordinator.snapshot.git?.delivery?.status, "rolled_back");

    const restored = await TaskCoordinator.load(coordinator.snapshot.workspace, new TaskStore(join(root, "tasks")));
    assert.deepEqual(restored.snapshot.quality?.impact?.affectedFiles, ["src/b.ts"]);
    assert.equal(restored.snapshot.git?.delivery?.rollbackCommitSha, "c".repeat(40));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps Git delivery fail-closed after an external operation fails", async () => {
  const { root, coordinator } = await createCoordinator();
  try {
    await coordinator.submitRequirements(completeDraft);
    await coordinator.confirm("确认全部");
    await coordinator.submitPlan(completePlan);
    await allowCoordinatorMutations(coordinator);
    await coordinator.updatePlan({ id: "implement", status: "in_progress" });
    await coordinator.updatePlan({ id: "implement", status: "completed" });
    await coordinator.submitReview(cleanReview);
    await coordinator.recordCheckResult(passedChecks);
    await coordinator.approveGitDelivery("commit");
    await coordinator.beginGitDelivery("commit");
    await coordinator.failGitDelivery("remote rejected the commit");
    assert.equal(coordinator.snapshot.git?.delivery?.status, "blocked");
    assert.match(coordinator.snapshot.git?.delivery?.blockedReason ?? "", /remote rejected/u);
    await assert.rejects(coordinator.beginFileMutation("src/a.ts"), /Git.*delivery|prepared/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("requires prepared Git state before code mutation but allows plan progress", async () => {
  const { root, coordinator } = await createCoordinator();
  try {
    await coordinator.submitRequirements(completeDraft);
    await coordinator.confirm("确认全部");
    await coordinator.submitPlan(completePlan);
    assert.equal(coordinator.canMutate(), false);
    await assert.rejects(coordinator.beginFileMutation("src/a.ts"), /Git.*prepared|development branch/i);
    await coordinator.updatePlan({ id: "implement", status: "in_progress" });
    await allowCoordinatorMutations(coordinator);
    assert.equal(coordinator.canMutate(), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("persists prepared Git state and clears it when requirements are resubmitted", async () => {
  const { root, coordinator } = await createCoordinator();
  try {
    await coordinator.submitRequirements(completeDraft);
    await coordinator.confirm("确认全部");
    await coordinator.submitPlan(completePlan);
    await allowCoordinatorMutations(coordinator);
    const restored = await TaskCoordinator.load(coordinator.snapshot.workspace, new TaskStore(join(root, "tasks")));
    assert.equal(restored.snapshot.git?.status, "prepared");
    await restored.submitRequirements({ ...completeDraft, summary: "new revision" });
    assert.equal(restored.snapshot.git, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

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
    assert.equal(coordinator.canMutate(), false);
    await coordinator.submitPlan(completePlan);
    assert.equal(coordinator.canMutate(), false);
    await allowCoordinatorMutations(coordinator);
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
    await coordinator.submitPlan(completePlan);
    await allowCoordinatorMutations(coordinator);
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

test("persists a blocked mutation marker before execution and clears it after completion", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-coordinator-mutation-marker-"));
  const workspace = join(root, "workspace");
  const storeRoot = join(root, "tasks");
  const store = new TaskStore(storeRoot);
  const coordinator = await TaskCoordinator.load(workspace, store);

  try {
    await coordinator.submitRequirements(completeDraft);
    await coordinator.confirm("确认全部");
    await coordinator.submitPlan(completePlan);
    await allowCoordinatorMutations(coordinator);
    await coordinator.beginFileMutation("src/a.ts");

    const interrupted = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    assert.equal(interrupted.snapshot.stage, "blocked");
    assert.equal(interrupted.canMutate(), false);
    assert.deepEqual(interrupted.snapshot.changedFiles, ["src/a.ts"]);
    assert.match(interrupted.snapshot.blockedReason ?? "", /mutation|completion/i);
    assert.equal(decideToolCall(interrupted.snapshot.stage, "write", {}).allowed, false);

    await coordinator.completeFileMutation("src/a.ts");
    const completed = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    assert.equal(completed.snapshot.stage, "implementing");
    assert.equal(completed.snapshot.blockedReason, undefined);
    assert.deepEqual(completed.snapshot.changedFiles, ["src/a.ts"]);
    assert.equal(completed.canMutate(), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("persists Review findings and blocks mutation until the user approves the fix", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-coordinator-review-gate-"));
  const workspace = join(root, "workspace");
  const storeRoot = join(root, "tasks");
  const coordinator = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));

  try {
    await coordinator.submitRequirements(completeDraft);
    await coordinator.confirm("确认全部");
    await coordinator.submitPlan(completePlan);
    await allowCoordinatorMutations(coordinator);
    await coordinator.beginFileMutation("src/a.ts");
    await coordinator.completeFileMutation("src/a.ts");

    assert.equal(coordinator.snapshot.quality?.review.status, "not_run");
    await coordinator.submitReview(reviewWithFinding);
    assert.equal(coordinator.snapshot.quality?.review.status, "findings");
    assert.equal(coordinator.snapshot.quality?.approval, "required");
    assert.equal(coordinator.canMutate(), false);
    await assert.rejects(coordinator.beginFileMutation("src/b.ts"), /Review.*confirmation|approval/i);

    await coordinator.approveReview();
    assert.equal(coordinator.snapshot.quality?.approval, "approved");
    assert.equal(coordinator.canMutate(), true);

    const restored = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    assert.equal(restored.snapshot.quality?.review.findings[0]?.id, "REV-1");
    assert.equal(restored.snapshot.quality?.approval, "approved");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("persists automated check status and diagnostics in the quality state", async () => {
  const { root, coordinator } = await createCoordinator();
  const failedChecks: CheckRunResult = {
    status: "failed",
    packageManager: "pnpm",
    selectedChecks: ["check"],
    skippedChecks: ["test"],
    checks: [{
      name: "check",
      command: "pnpm check",
      status: "failed",
      output: "src/a.ts:7:3 - error TS2322",
      truncated: false,
      diagnostic: {
        check: "check",
        category: "type_error",
        summary: "TypeScript compilation failed",
        likelyCause: "类型不匹配",
        nextStep: "修正类型后重新运行 check",
        file: "src/a.ts",
        line: 7,
      },
    }],
    diagnostics: [{
      check: "check",
      category: "type_error",
      summary: "TypeScript compilation failed",
      likelyCause: "类型不匹配",
      nextStep: "修正类型后重新运行 check",
      file: "src/a.ts",
      line: 7,
    }],
    testGaps: [],
    warnings: [],
  };

  try {
    await coordinator.submitRequirements(completeDraft);
    await coordinator.confirm("确认全部");
    await coordinator.submitPlan(completePlan);
    await coordinator.recordCheckResult(failedChecks);

    assert.equal(coordinator.snapshot.quality?.checks.status, "failed");
    assert.deepEqual(coordinator.snapshot.quality?.checks.selectedChecks, ["check"]);
    assert.equal(coordinator.snapshot.quality?.checks.diagnostics[0]?.category, "type_error");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps the durable marker blocked when completion persistence fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-coordinator-completion-failure-"));
  const workspace = join(root, "workspace");
  const storeRoot = join(root, "tasks");
  const store = new FailingTaskStore(storeRoot);
  const coordinator = await TaskCoordinator.load(workspace, store);

  try {
    await coordinator.submitRequirements(completeDraft);
    await coordinator.confirm("确认全部");
    await coordinator.submitPlan(completePlan);
    await allowCoordinatorMutations(coordinator);
    await coordinator.beginFileMutation("src/a.ts");
    store.failSaves = true;

    await assert.rejects(coordinator.completeFileMutation("src/a.ts"), /storage unavailable/);
    assert.match(coordinator.snapshot.blockedReason ?? "", /persist|durabl/i);
    assert.match(coordinator.snapshot.blockedReason ?? "", /verify|resubmit|recover/i);
    const restarted = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    assert.equal(restarted.snapshot.stage, "blocked");
    assert.equal(restarted.canMutate(), false);
    assert.match(restarted.snapshot.blockedReason ?? "", /persist|durabl/i);
    assert.match(restarted.snapshot.blockedReason ?? "", /verify|resubmit|recover/i);
    assert.deepEqual(restarted.snapshot.changedFiles, ["src/a.ts"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("treats a matching committed state as saved when lock release fails after rename", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-coordinator-release-failure-"));
  const workspace = join(root, "workspace");
  const storeRoot = join(root, "tasks");
  const store = new TaskStore(storeRoot);
  const coordinator = await TaskCoordinator.load(workspace, store);
  const properLockfile = createRequire(import.meta.url)("proper-lockfile") as {
    lock(path: string, options: unknown): Promise<() => Promise<void>>;
  };
  const originalLock = properLockfile.lock;

  try {
    await coordinator.submitRequirements(completeDraft);
    await coordinator.confirm("确认全部");
    await coordinator.submitPlan(completePlan);
    await allowCoordinatorMutations(coordinator);
    await coordinator.beginFileMutation("src/a.ts");
    properLockfile.lock = async (path, options) => {
      const release = await originalLock(path, options);
      return async () => {
        await release();
        throw new Error("lock release failed after rename");
      };
    };

    await coordinator.completeFileMutation("src/a.ts");

    const restarted = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    assert.equal(coordinator.snapshot.stage, "implementing");
    assert.deepEqual(coordinator.snapshot, restarted.snapshot);
  } finally {
    properLockfile.lock = originalLock;
    await rm(root, { recursive: true, force: true });
  }
});

test("preserves the release error when committed-state confirmation cannot be read", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-coordinator-release-confirmation-"));
  const workspace = join(root, "workspace");
  const storeRoot = join(root, "tasks");
  const seedStore = new TaskStore(storeRoot);
  const initial = (await TaskCoordinator.load(workspace, seedStore)).snapshot;
  await seedStore.save(initial, undefined);
  const expected = await seedStore.load(workspace);
  assert.ok(expected);
  const properLockfile = createRequire(import.meta.url)("proper-lockfile") as {
    lock(path: string, options: unknown): Promise<() => Promise<void>>;
  };
  const originalLock = properLockfile.lock;
  class ConfirmationFailingStore extends TaskStore {
    private loadCount = 0;

    override async load(targetWorkspace: string): Promise<TaskState | undefined> {
      this.loadCount += 1;
      if (this.loadCount === 2) throw new Error("confirmation read failed");
      return super.load(targetWorkspace);
    }
  }

  try {
    properLockfile.lock = async (path, options) => {
      const release = await originalLock(path, options);
      return async () => {
        await release();
        throw new Error("original release failure");
      };
    };
    const store = new ConfirmationFailingStore(storeRoot);
    await assert.rejects(
      store.save({ ...expected, updatedAt: "2026-08-01T00:00:04.000Z" }, expected),
      /original release failure/,
    );
  } finally {
    properLockfile.lock = originalLock;
    await rm(root, { recursive: true, force: true });
  }
});

test("leaves a real failed-release lock for proper-lockfile stale recovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-coordinator-residual-lock-"));
  const workspace = join(root, "workspace");
  const storeRoot = join(root, "tasks");
  const store = new TaskStore(storeRoot);
  const properLockfile = createRequire(import.meta.url)("proper-lockfile") as {
    check(path: string, options: unknown): Promise<boolean>;
  };
  const properLockfilePath = createRequire(import.meta.url).resolve("proper-lockfile");
  const gracefulFs = createRequire(properLockfilePath)("graceful-fs") as {
    rmdir(path: string, callback: (error?: NodeJS.ErrnoException | null) => void): void;
  };
  const originalRmdir = gracefulFs.rmdir;
  const lockPath = `${store.pathFor(workspace)}.lock`;
  let injectedFailure = false;

  try {
    const initial = await TaskCoordinator.load(workspace, store);
    await initial.submitRequirements(completeDraft);
    const expected = await store.load(workspace);
    assert.ok(expected);
    const next = { ...expected, updatedAt: "2026-08-01T00:00:01.000Z" };

    gracefulFs.rmdir = (path, callback) => {
      if (path === lockPath && !injectedFailure) {
        injectedFailure = true;
        const error = Object.assign(new Error("injected lock-directory removal failure"), { code: "EACCES" });
        queueMicrotask(() => callback(error));
        return;
      }
      originalRmdir.call(gracefulFs, path, callback);
    };

    await assert.rejects(store.save(next, expected), /injected lock-directory removal failure/);
    assert.equal(injectedFailure, true);
    assert.equal(await properLockfile.check(store.pathFor(workspace), { realpath: false }), true);
    assert.deepEqual(await store.load(workspace), next);

    gracefulFs.rmdir = originalRmdir;
    const staleTime = new Date(Date.now() - 20_000);
    await utimes(lockPath, staleTime, staleTime);
    await store.save({ ...next, updatedAt: "2026-08-01T00:00:02.000Z" }, next);
    assert.equal(await properLockfile.check(store.pathFor(workspace), { realpath: false }), false);
  } finally {
    gracefulFs.rmdir = originalRmdir;
    await rm(root, { recursive: true, force: true });
  }
});

test("does not remove a replacement lock acquired after this save released its own lock", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-coordinator-replacement-lock-"));
  const workspace = join(root, "workspace");
  const store = new TaskStore(join(root, "tasks"));
  const properLockfile = createRequire(import.meta.url)("proper-lockfile") as {
    lock(path: string, options: unknown): Promise<() => Promise<void>>;
    check(path: string, options: unknown): Promise<boolean>;
  };
  const originalLock = properLockfile.lock;
  let releaseReplacement: (() => Promise<void>) | undefined;

  try {
    const initial = await TaskCoordinator.load(workspace, store);
    await initial.submitRequirements(completeDraft);
    const expected = await store.load(workspace);
    assert.ok(expected);
    const next = { ...expected, updatedAt: "2026-08-01T00:00:03.000Z" };

    properLockfile.lock = async (path, options) => {
      const release = await originalLock(path, options);
      return async () => {
        await release();
        releaseReplacement = await originalLock(path, options);
        throw new Error("release hook failed after replacement lock acquisition");
      };
    };

    await assert.rejects(store.save(next, expected), /release hook failed after replacement lock acquisition/);
    assert.ok(releaseReplacement);
    assert.equal(await properLockfile.check(store.pathFor(workspace), { realpath: false }), true);
    assert.deepEqual(await store.load(workspace), next);

    await releaseReplacement();
    releaseReplacement = undefined;
    assert.equal(await properLockfile.check(store.pathFor(workspace), { realpath: false }), false);
  } finally {
    properLockfile.lock = originalLock;
    await releaseReplacement?.().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("releases a real acquired lock when post-acquire lock inspection fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-coordinator-lock-inspection-"));
  const workspace = join(root, "workspace");
  const store = new TaskStore(join(root, "tasks"));
  const properLockfile = createRequire(import.meta.url)("proper-lockfile") as {
    lock(path: string, options: unknown): Promise<() => Promise<void>>;
    check(path: string, options: unknown): Promise<boolean>;
  };
  const originalLock = properLockfile.lock;
  let releaseCalled = false;
  let emergencyRelease: (() => Promise<void>) | undefined;
  const initialState = (await TaskCoordinator.load(workspace, store)).snapshot;

  try {
    properLockfile.lock = async (path, options) => {
      const release = await originalLock(path, options);
      emergencyRelease = release;
      await rmdir(`${path}.lock`);
      return async () => {
        releaseCalled = true;
        emergencyRelease = undefined;
        await release();
      };
    };

    await assert.rejects(store.save(initialState, undefined), /ENOENT|no such file/i);
    assert.equal(releaseCalled, true);
    assert.equal(await properLockfile.check(store.pathFor(workspace), { realpath: false }), false);

    properLockfile.lock = originalLock;
    await store.save(initialState, undefined);
  } finally {
    properLockfile.lock = originalLock;
    await emergencyRelease?.().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("does not let stale mutation completion overwrite resubmitted requirements", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-coordinator-stale-completion-"));
  const workspace = join(root, "workspace");
  const storeRoot = join(root, "tasks");
  const coordinatorA = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));

  try {
    await coordinatorA.submitRequirements(completeDraft);
    await coordinatorA.confirm("确认全部");
    await coordinatorA.submitPlan(completePlan);
    await allowCoordinatorMutations(coordinatorA);
    await coordinatorA.beginFileMutation("src/a.ts");

    const coordinatorB = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    await coordinatorB.submitRequirements({ ...completeDraft, summary: "Revision two." });

    await assert.rejects(coordinatorA.completeFileMutation("src/a.ts"), TaskStateConflictError);
    assert.equal(coordinatorA.snapshot.requirementRevision, 2);
    assert.equal(coordinatorA.snapshot.stage, "awaiting_requirements_confirmation");
    assert.deepEqual(coordinatorA.snapshot.changedFiles, ["src/a.ts"]);
    assert.equal(coordinatorA.canMutate(), false);

    const restored = await TaskCoordinator.load(workspace, new TaskStore(storeRoot));
    assert.equal(restored.snapshot.requirementRevision, 2);
    assert.equal(restored.snapshot.stage, "awaiting_requirements_confirmation");
    assert.deepEqual(restored.snapshot.changedFiles, ["src/a.ts"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("does not publish failed confirmation or submission persistence updates", async () => {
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
    assert.deepEqual(coordinator.snapshot, beforeConfirm);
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
    await coordinator.submitPlan(completePlan);
    await allowCoordinatorMutations(coordinator);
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
