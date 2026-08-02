# Sakura Git 工作区准备实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Each task uses test-first development and ends with a focused local commit.

**Goal:** 在需求和任务计划确认后，让 Sakura 安全同步远端默认分支并创建受保护的 `sakura/*` 开发分支，同时把 Git 准备状态持久化并在真实仓库状态漂移时 fail-closed。

**Architecture:** 新增职责单一的 `GitService` 执行固定 Git 子命令，`prepare_git_workspace` 负责完整编排；`TaskCoordinator` 持久化 Git 准备状态并把代码修改门禁绑定到已准备的开发分支；工作流扩展在每次真实修改前再次验证当前分支和同步提交。模型只能调用高层工具，不能传入任意 Git 命令或参数。

**Tech Stack:** TypeScript、Node.js `node:child_process`、Node test runner、`tsx`、TypeBox、现有 `TaskStore` CAS 持久化和 Pi Extension API。

---

## 现有代码边界

- `src/workflow/types.ts`：任务状态、需求、计划和质量状态的类型定义。
- `src/workflow/task-store.ts`：任务状态校验、脱敏、原子写入和跨进程 CAS。
- `src/workflow/coordinator.ts`：需求确认、计划、Review、修改 barrier 和状态转换。
- `src/workflow/policy.ts`：工具调用策略；目前已有需求、计划和 Review 门禁。
- `src/workflow/extension.ts`：注册 Sakura 工具、处理命令和拦截 Pi 工具调用。
- `src/review/tool.ts`：Review 和自动检查工具的注册模式，可作为 Git 工具注册参考。
- `src/runtime/create-runtime.ts`：运行时激活工具白名单。
- `src/runtime/system-prompt.ts`：告诉模型工作流顺序和安全边界。
- `test/coordinator.test.ts`、`test/task-store.test.ts`、`test/policy.test.ts`：现有状态、门禁和持久化测试模式。

本计划不改动模型 Provider、网络工具、Review 诊断算法，也不实现 commit、push、PR、合并、回滚或托管平台 API。

## 执行约定

- 每个“写失败测试”步骤之后立即运行对应的测试文件，确认是功能缺失导致的失败。
- 每个实现步骤只写通过当前失败测试所需的最小代码。
- 每个任务完成后运行该任务的测试和 `pnpm check`，再创建一个只包含该任务文件的本地 commit。
- 只使用明确路径 `git add`，不使用 `git add .` 或 `git add -A`。
- 所有 commit 都保留在本地；完整实现和验证后单独向用户展示远端、分支和 commit，得到确认才允许 push。

### Task 1: 生成安全的开发分支名称

**Files:**

- Create: `src/git/branch.ts`
- Test: `test/git-branch.test.ts`

- [ ] **Step 1: 写纯函数失败测试**

在 `test/git-branch.test.ts` 中加入以下测试骨架。测试只依赖真实纯函数，不使用模型或 Git：

```ts
import assert from "node:assert/strict";
import test from "node:test";

import { createDevelopmentBranchName } from "../src/git/branch.js";
import type { RequirementDraft } from "../src/workflow/types.js";

const draft = (items: RequirementDraft["items"]): RequirementDraft => ({
  summary: "confirmed task",
  source: "text",
  items,
  questions: [],
});

test("creates a readable feat branch from an ASCII feature title", () => {
  const name = createDevelopmentBranchName(draft([{
    id: "FEATURE-1",
    kind: "feature",
    title: "Add user login",
    scope: [],
    acceptanceCriteria: ["login works"],
  }]), 1);

  assert.equal(name, "sakura/feat/add-user-login");
});

test("uses the requirement ID and short hash when the title is Chinese", () => {
  const name = createDevelopmentBranchName(draft([{
    id: "FEATURE-1",
    kind: "feature",
    title: "增加用户登录",
    scope: [],
    acceptanceCriteria: ["登录成功"],
  }]), 1);

  assert.match(name, /^sakura\/feat\/feature-1-[0-9a-f]{6}$/u);
});

test("uses fix for only bugs and task for mixed requirements", () => {
  const bug = createDevelopmentBranchName(draft([{
    id: "BUG-1",
    kind: "bug",
    title: "Fix timeout",
    scope: [],
    acceptanceCriteria: ["request finishes"],
  }]), 1);
  const mixed = createDevelopmentBranchName(draft([
    { id: "BUG-1", kind: "bug", title: "Fix timeout", scope: [], acceptanceCriteria: ["ok"] },
    { id: "FEATURE-1", kind: "feature", title: "Add retry", scope: [], acceptanceCriteria: ["ok"] },
  ]), 2);

  assert.match(bug, /^sakura\/fix\//u);
  assert.match(mixed, /^sakura\/task\//u);
});

test("bounds the generated ref and rejects unsafe output", () => {
  const name = createDevelopmentBranchName(draft([{
    id: "FEATURE-1",
    kind: "feature",
    title: "a ".repeat(200),
    scope: [],
    acceptanceCriteria: ["ok"],
  }]), 1);

  assert.ok(name.length <= 120);
  assert.doesNotMatch(name, /\.\.|\s|\\|\.lock(?:\/|$)/u);
});
```

- [ ] **Step 2: 运行测试确认红灯**

运行：

```bash
node --import tsx --test test/git-branch.test.ts
```

预期：测试因 `src/git/branch.ts` 或 `createDevelopmentBranchName` 尚不存在而失败；若测试通过，先检查测试是否错误地引用了已有实现。

- [ ] **Step 3: 写最小分支名实现**

在 `src/git/branch.ts` 实现以下公开函数和固定规则：

```ts
import { createHash } from "node:crypto";

import type { RequirementDraft, RequirementKind } from "../workflow/types.js";

const TYPE_BY_KIND: Record<RequirementKind, "fix" | "feat" | "task"> = {
  bug: "fix",
  feature: "feat",
  nfr: "task",
};

export function createDevelopmentBranchName(draft: RequirementDraft, requirementRevision: number): string {
  const kinds = new Set(draft.items.map((item) => item.kind));
  const prefix = kinds.size === 1 ? TYPE_BY_KIND[draft.items[0]!.kind] : "task";
  const source = draft.items.map((item) => `${item.id} ${item.title}`).join(" ");
  const readable = toAsciiSlug(source);
  const hash = createHash("sha256")
    .update(JSON.stringify({ requirementRevision, summary: draft.summary, items: draft.items }))
    .digest("hex")
    .slice(0, 6);
  const fallback = `${draft.items[0]!.id.toLowerCase()}-${hash}`;
  const slug = trimSlug(readable || fallback);
  const branch = `sakura/${prefix}/${slug}`;
  if (!/^sakura\/(?:fix|feat|task)\/[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(branch) || branch.length > 120) {
    throw new Error("Generated Sakura development branch name is unsafe");
  }
  return branch;
}

function toAsciiSlug(value: string): string {
  return trimSlug(value.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/gu, "-"));
}

function trimSlug(value: string): string {
  return value.slice(0, 76).replace(/^-+|-+$/gu, "");
}
```

- [ ] **Step 4: 运行测试确认绿灯**

运行：

```bash
node --import tsx --test test/git-branch.test.ts
pnpm check
```

预期：分支名测试全部通过，TypeScript 检查通过。

- [ ] **Step 5: 创建本地 commit**

```bash
git add src/git/branch.ts test/git-branch.test.ts
git commit -m "feat: generate safe Sakura development branches"
```

### Task 2: 实现固定命令的 GitService

**Files:**

- Create: `src/git/service.ts`
- Test: `test/git-service.test.ts`

- [ ] **Step 1: 写临时仓库测试辅助函数和失败测试**

在 `test/git-service.test.ts` 使用本地裸远端。测试辅助函数必须通过 `execFile("git", args, { cwd })` 调用真实 Git，不调用真实网络平台：

```ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { GitPreparationError, GitService } from "../src/git/service.js";

const execGit = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await execGit("git", args, { cwd, encoding: "utf8" });
  return result.stdout.trim();
}

async function createRemote(defaultBranch = "main") {
  const root = await mkdtemp(join(tmpdir(), "sakura-git-service-"));
  const bare = join(root, "remote.git");
  const seed = join(root, "seed");
  const workspace = join(root, "workspace");
  await git(root, "init", "--bare", bare);
  await git(root, "init", "-b", defaultBranch, seed);
  await git(seed, "config", "user.email", "test@example.com");
  await git(seed, "config", "user.name", "Sakura Test");
  await writeFile(join(seed, "README.md"), "initial\n");
  await git(seed, "add", "README.md");
  await git(seed, "commit", "-m", "initial");
  await git(seed, "remote", "add", "origin", bare);
  await git(seed, "push", "origin", defaultBranch);
  await git(bare, "symbolic-ref", "HEAD", `refs/heads/${defaultBranch}`);
  await git(root, "clone", bare, workspace);
  await git(workspace, "config", "user.email", "test@example.com");
  await git(workspace, "config", "user.name", "Sakura Test");
  return { root, bare, seed, workspace, defaultBranch };
}

test("prepares a clean repository from the latest remote default branch", async () => {
  const fixture = await createRemote("trunk");
  try {
    await writeFile(join(fixture.seed, "REMOTE.txt"), "remote update\n");
    await git(fixture.seed, "add", "REMOTE.txt");
    await git(fixture.seed, "commit", "-m", "remote update");
    await git(fixture.seed, "push", "origin", "trunk");

    const result = await new GitService(fixture.workspace).prepare("sakura/feat/add-login");

    assert.equal(result.defaultBranch, "trunk");
    assert.equal(result.developmentBranch, "sakura/feat/add-login");
    assert.equal(await git(fixture.workspace, "branch", "--show-current"), "sakura/feat/add-login");
    assert.equal(await git(fixture.workspace, "status", "--porcelain"), "");
    assert.equal(await git(fixture.workspace, "show", "--format=%s", "-s", "HEAD"), "remote update");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("blocks modified, staged, and untracked files before fetch or branch creation", async () => {
  const fixture = await createRemote();
  try {
    await writeFile(join(fixture.workspace, "README.md"), "changed\n");
    await assert.rejects(
      new GitService(fixture.workspace).prepare("sakura/feat/change"),
      (error: unknown) => error instanceof GitPreparationError && error.code === "dirty_worktree",
    );
    assert.equal(await git(fixture.workspace, "branch", "--show-current"), fixture.defaultBranch);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("blocks a non-fast-forward default branch", async () => {
  const fixture = await createRemote();
  try {
    await writeFile(join(fixture.workspace, "LOCAL.txt"), "local\n");
    await git(fixture.workspace, "add", "LOCAL.txt");
    await git(fixture.workspace, "commit", "-m", "local change");
    await writeFile(join(fixture.seed, "REMOTE.txt"), "remote\n");
    await git(fixture.seed, "add", "REMOTE.txt");
    await git(fixture.seed, "commit", "-m", "remote change");
    await git(fixture.seed, "push", "origin", fixture.defaultBranch);

    await assert.rejects(
      new GitService(fixture.workspace).prepare("sakura/feat/change"),
      (error: unknown) => error instanceof GitPreparationError && error.code === "non_fast_forward",
    );
    assert.equal(await git(fixture.workspace, "branch", "--show-current"), fixture.defaultBranch);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("blocks a local or remote collision for the requested development branch", async () => {
  const fixture = await createRemote();
  try {
    await git(fixture.workspace, "switch", "-c", "sakura/feat/change");
    await git(fixture.workspace, "switch", fixture.defaultBranch);
    await assert.rejects(
      new GitService(fixture.workspace).prepare("sakura/feat/change"),
      (error: unknown) => error instanceof GitPreparationError && error.code === "branch_exists",
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("blocks repositories without an unambiguous remote default branch", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-git-no-remote-"));
  try {
    await git(root, "init");
    await assert.rejects(
      new GitService(root).prepare("sakura/feat/change"),
      (error: unknown) => error instanceof GitPreparationError && error.code === "no_remote",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: 运行测试确认红灯**

运行：

```bash
node --import tsx --test test/git-service.test.ts
```

预期：因 `src/git/service.ts` 不存在而失败；测试失败原因必须是缺少 GitService，不得是临时仓库辅助函数错误。

- [ ] **Step 3: 实现固定 Git 命令执行器和仓库准备流程**

在 `src/git/service.ts` 定义这些类型和公开方法：

```ts
export type GitPreparationErrorCode =
  | "not_repository"
  | "detached_head"
  | "no_remote"
  | "ambiguous_remote"
  | "default_branch_unknown"
  | "dirty_worktree"
  | "fetch_failed"
  | "default_branch_switch_failed"
  | "non_fast_forward"
  | "branch_exists"
  | "branch_create_failed"
  | "verification_failed";

export class GitPreparationError extends Error {
  constructor(
    readonly code: GitPreparationErrorCode,
    message: string,
    readonly details: string[] = [],
  ) {
    super(message);
    this.name = "GitPreparationError";
  }
}

export interface GitPreparationResult {
  repositoryRoot: string;
  remoteName: string;
  remoteUrl: string;
  defaultBranch: string;
  developmentBranch: string;
  previousDefaultCommit: string;
  syncedCommit: string;
  currentBranch: string;
  preparedAt: string;
}

export interface GitPreparationSnapshot {
  requirementRevision: number;
  repositoryRoot: string;
  remoteName: string;
  defaultBranch: string;
  developmentBranch: string;
  syncedCommit: string;
}

export interface GitWorkspaceService {
  prepare(developmentBranch: string, signal?: AbortSignal): Promise<GitPreparationResult>;
  verify(snapshot: GitPreparationSnapshot, signal?: AbortSignal): Promise<void>;
}

export class GitService implements GitWorkspaceService {
  constructor(private readonly workspace: string) {}

  async prepare(developmentBranch: string, signal?: AbortSignal): Promise<GitPreparationResult>;
  async verify(snapshot: GitPreparationSnapshot, signal?: AbortSignal): Promise<void>;
}
```

Implement `prepare` with this exact order and no caller-provided Git arguments:

1. Run `git rev-parse --show-toplevel`; map failure to `not_repository`.
2. Run `git symbolic-ref --quiet --short HEAD`; map failure to `detached_head`.
3. Run `git remote`; select the current branch tracking remote, otherwise `origin` when present, otherwise the only remote; map zero remotes or ambiguity to `no_remote`/`ambiguous_remote`.
4. Run `git status --porcelain=v1 -z --untracked-files=all`; parse every NUL-delimited record into a relative path. If any record exists, throw `dirty_worktree` before `fetch`.
5. Run `git fetch <remote>` with `GIT_TERMINAL_PROMPT=0`, a bounded output buffer and a timeout. Map failure to `fetch_failed`.
6. Run `git ls-remote --symref <remote> HEAD`; accept only `ref: refs/heads/<branch>\tHEAD`, validate the branch with Git ref rules, and map missing/ambiguous output to `default_branch_unknown`.
7. Read `refs/remotes/<remote>/<defaultBranch>`. If the local default branch exists, switch with `git switch <defaultBranch>`; if it does not exist, create it with `git switch --track -c <defaultBranch> <remote>/<defaultBranch>`. Map worktree conflicts to `default_branch_switch_failed`.
8. Save the pre-pull `HEAD`, run `git pull --ff-only <remote> <defaultBranch>`, and map a non-fast-forward or conflict result to `non_fast_forward`.
9. Verify local `HEAD` equals `refs/remotes/<remote>/<defaultBranch>`.
10. Check both `refs/heads/<developmentBranch>` and `refs/remotes/<remote>/<developmentBranch>` with `git show-ref --verify --quiet`; if either exists, throw `branch_exists`.
11. Run `git check-ref-format --branch <developmentBranch>` and then `git switch -c <developmentBranch>`; map failure to `branch_create_failed`.
12. Re-read branch and `status --porcelain`; require the requested branch and a clean worktree, then return `GitPreparationResult`.

`runGit` must use `execFile("git", args, { cwd: repositoryRoot, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, signal, timeout: 60_000, maxBuffer: 128 * 1024 })`. It must never use a shell string or concatenate model input into a command. `show-ref` checks must treat exit code 1 as “not found” and all other failures as errors.

Implement `verify` without requiring a clean worktree, because code changes make the worktree dirty after preparation. It must verify:

- `git rev-parse --show-toplevel` equals the saved repository root.
- `git symbolic-ref --short HEAD` equals the saved development branch.
- `git cat-file -e <syncedCommit>^{commit}` succeeds.
- `git merge-base --is-ancestor <syncedCommit> HEAD` succeeds.

Any mismatch throws `GitPreparationError("verification_failed", ...)`.

- [ ] **Step 4: 运行服务测试和类型检查**

运行：

```bash
node --import tsx --test test/git-service.test.ts
pnpm check
```

预期：所有临时仓库测试通过；输出中没有真实远端访问或交互式凭据提示。

- [ ] **Step 5: 创建本地 commit**

```bash
git add src/git/service.ts test/git-service.test.ts
git commit -m "feat: add safe Git workspace preparation service"
```

### Task 3: 持久化 Git 状态并接入修改门禁

**Files:**

- Modify: `src/workflow/types.ts`
- Modify: `src/workflow/task-store.ts`
- Modify: `src/workflow/coordinator.ts`
- Test: `test/task-store.test.ts`
- Test: `test/coordinator.test.ts`

- [ ] **Step 1: 写失败测试**

在 `test/coordinator.test.ts` 增加一个测试辅助函数，先让所有需要修改的旧测试显式完成 Git 准备：

```ts
import type { GitPreparationState } from "../src/workflow/types.js";

const preparedGit = (workspace: string, requirementRevision: number): GitPreparationState => ({
  requirementRevision,
  status: "prepared",
  repositoryRoot: workspace,
  remoteName: "origin",
  defaultBranch: "main",
  developmentBranch: "sakura/feat/test-task",
  syncedCommit: "0123456789012345678901234567890123456789",
  preparedAt: "2026-08-02T00:00:00.000Z",
});

async function allowCoordinatorMutations(coordinator: TaskCoordinator): Promise<void> {
  await coordinator.beginGitPreparation();
  await coordinator.completeGitPreparation(preparedGit(coordinator.snapshot.workspace, coordinator.snapshot.requirementRevision));
}
```

新增以下行为测试：

```ts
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
```

在 `test/task-store.test.ts` 增加：

- prepared 状态可保存并重新加载。
- `requirementRevision` 不一致、绝对分支路径、包含空格或 `..` 的 ref、非十六进制同步提交均拒绝。
- 有 `git` 状态但没有 requirements 或 plan 的状态拒绝。
- 旧的没有 `git` 字段的 intake 状态仍可加载，但 `TaskCoordinator.canMutate()` 返回 `false`。

- [ ] **Step 2: 运行失败测试**

运行：

```bash
node --import tsx --test test/coordinator.test.ts test/task-store.test.ts
```

预期：因 `GitPreparationState`、协调器方法和校验尚不存在而失败。

- [ ] **Step 3: 增加类型、校验和持久化**

在 `src/workflow/types.ts` 增加以下类型：

```ts
export type GitPreparationStatus = "not_prepared" | "prepared" | "blocked";

export interface GitPreparationState {
  requirementRevision: number;
  status: GitPreparationStatus;
  repositoryRoot?: string;
  remoteName?: string;
  defaultBranch?: string;
  developmentBranch?: string;
  syncedCommit?: string;
  preparedAt?: string;
  blockedReason?: string;
}
```

在 `TaskState` 增加 `git?: GitPreparationState`。在 `src/workflow/task-store.ts`：

- 将 `git` 加入允许字段清单。
- `sanitizeTaskState` 在有 requirements 和 plan 时调用 `assertValidGitPreparationState`，只保留声明字段并对 `blockedReason`、分支名和路径执行 `sanitizeText`。
- `isTaskState` 要求 Git 状态的 `requirementRevision` 等于当前任务版本；`prepared` 必须同时包含绝对 `repositoryRoot`、非空 `remoteName`、合法 `defaultBranch`、合法 `sakura/*` `developmentBranch`、40 或 64 位十六进制 `syncedCommit` 和时间；`blocked` 必须包含非空 `blockedReason`；`not_prepared` 不得带准备结果字段。
- `isSafeGitRef` 拒绝空值、绝对路径、反斜杠、空格、`..`、`@{`、以 `/` 或 `.` 结尾和 `.lock` 组件。
- 任何 Git 状态没有对应 requirements/plan 时拒绝保存或加载。

在 `src/workflow/coordinator.ts`：

- `submitRequirements` 删除旧 `git` 状态。
- `submitPlan` 创建 `{ requirementRevision, status: "not_prepared" }`。
- 新增 `beginGitPreparation()`：要求 implementing、requirements、plan、Review 不处于 `required`，把状态保存为 `blocked` 并写入固定进行中原因。
- 新增 `completeGitPreparation(result: GitPreparationResult)`：要求当前 Git 状态为进行中且结果版本匹配，保存 `prepared` 状态。
- 新增 `failGitPreparation(reason)`：把进行中状态保存为 `blocked`，脱敏失败原因。
- 新增 `blockGitPreparation(reason)`：在真实仓库验证失败时保存 `blocked`。
- `canMutate()` 额外要求 `state.git?.status === "prepared"`。
- 新增 `canUpdatePlan()`，只要求 implementing、plan 存在且 Review 未阻断；`updatePlan` 改用它，避免 Git 准备前无法更新计划进度。
- `completeMutation` 保留 Git prepared 状态，只重置 quality；需求重新提交时才清除 Git 状态。

`completeGitPreparation` 接收 `GitPreparationResult` 的 `repositoryRoot`、`remoteName`、`defaultBranch`、`developmentBranch`、`syncedCommit`、`preparedAt`，并将工具结果中的远端 URL排除在任务状态之外。

- [ ] **Step 4: 运行状态测试**

运行：

```bash
node --import tsx --test test/coordinator.test.ts test/task-store.test.ts
pnpm check
```

预期：新增 Git 状态测试和更新后的旧测试全部通过；没有未脱敏的分支或路径写入任务文件。

- [ ] **Step 5: 创建本地 commit**

```bash
git add src/workflow/types.ts src/workflow/task-store.ts src/workflow/coordinator.ts test/task-store.test.ts test/coordinator.test.ts
git commit -m "feat: persist Git preparation state and mutation gate"
```

### Task 4: 注册高层工具并接入策略、提示词和状态命令

**Files:**

- Create: `src/git/tool.ts`
- Modify: `src/workflow/policy.ts`
- Modify: `src/workflow/extension.ts`
- Modify: `src/runtime/create-runtime.ts`
- Modify: `src/runtime/system-prompt.ts`
- Test: `test/policy.test.ts`
- Test: `test/system-prompt.test.ts`

- [ ] **Step 1: 写失败测试**

在 `test/policy.test.ts` 增加：

```ts
test("allows Git preparation only after the plan and blocks code mutation before preparation", () => {
  assert.equal(decideToolCall("implementing", "prepare_git_workspace", {}, true, "not_required", "not_prepared").allowed, true);
  assert.equal(decideToolCall("implementing", "edit", { path: "src/a.ts" }, true, "not_required", "not_prepared").allowed, false);
  assert.match(
    decideToolCall("implementing", "edit", { path: "src/a.ts" }, true, "not_required", "not_prepared").reason ?? "",
    /Git.*prepared|development branch/i,
  );
  assert.equal(decideToolCall("implementing", "prepare_git_workspace", {}, true, "required", "not_prepared").allowed, false);
  assert.equal(decideToolCall("intake", "prepare_git_workspace", {}, false).allowed, false);
});
```

在 `test/system-prompt.test.ts` 增加：

```ts
test("requires Git preparation before code mutation", () => {
  assert.match(SAKURA_SYSTEM_PROMPT, /prepare_git_workspace/u);
  assert.match(SAKURA_SYSTEM_PROMPT, /fetch.*pull --ff-only/u);
  assert.match(SAKURA_SYSTEM_PROMPT, /开发分支/u);
  assert.match(SAKURA_SYSTEM_PROMPT, /commit.*push.*合并.*分别/u);
});
```

更新现有 Extension harness 的工具清单，要求包含 `prepare_git_workspace`；运行时 active tools 也必须包含该工具。

- [ ] **Step 2: 运行失败测试**

运行：

```bash
node --import tsx --test test/policy.test.ts test/system-prompt.test.ts
```

预期：新工具不在策略、扩展或运行时白名单中，测试失败。

- [ ] **Step 3: 注册工具和策略**

在 `src/git/tool.ts` 注册无模型可控参数的工具：

```ts
import { Type } from "@sinclair/typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export function registerGitTools(pi: ExtensionAPI, coordinator: TaskCoordinator, service: GitWorkspaceService): void {
  pi.registerTool({
    name: "prepare_git_workspace",
    label: "Prepare Git Workspace",
    description: "Synchronize the remote default branch with fast-forward-only pull and create the Sakura development branch.",
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_toolCallId, _params, signal) {
      await coordinator.beginGitPreparation();
      try {
        const state = coordinator.snapshot;
        if (!state.requirements || !state.plan) throw new Error("Git preparation requires confirmed requirements and a task plan");
        const result = await service.prepare(createDevelopmentBranchName(state.requirements, state.requirementRevision), signal);
        await coordinator.completeGitPreparation(result);
        return { content: [{ type: "text", text: formatGitPreparation(result) }], details: result };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await coordinator.failGitPreparation(message).catch(() => undefined);
        return { content: [{ type: "text", text: `Git 工作区准备失败：${message}` }], isError: true };
      }
    },
  });
}
```

`formatGitPreparation` 展示仓库根目录、远端名和脱敏地址、默认分支、同步前后提交、开发分支和 clean 状态；不直接展示认证 URL 中的凭据。

在 `src/workflow/policy.ts`：

- 增加 `GIT_PREPARATION_TOOLS = new Set(["prepare_git_workspace"])`。
- 将 `gitStatus` 作为 `decideToolCall` 的第六个可选参数，默认 `"not_prepared"`，保持只读工具现有调用兼容。
- `prepare_git_workspace` 只允许 implementing、已有 plan、Review approval 不是 required。
- `edit`、`write`、`bash` 在 `gitStatus !== "prepared"` 时阻断。
- Review、计划和 Git 准备工具不能与同一模型响应中的 mutation 工具共同执行。

在 `src/workflow/extension.ts`：

- 创建一个 `GitService` 实例并调用 `registerGitTools`。
- `coSubmittedMutationCallIds` 的工作流工具集合加入 `prepare_git_workspace`。
- 将 `snapshot.git?.status ?? "not_prepared"` 传给 `decideToolCall`。
- `/sakura-status` 增加 Git 状态、默认分支、开发分支和同步提交。

在 `src/runtime/create-runtime.ts` 的 active tools 和 Sakura extension tools 集合加入 `prepare_git_workspace`。

在 `src/runtime/system-prompt.ts` 加入固定顺序：确认需求和计划后，先调用 `prepare_git_workspace`；未准备成功不能修改代码；该工具内部执行 fetch 和 `pull --ff-only`；commit、push、合并是后续互相独立的确认操作。

- [ ] **Step 4: 运行策略、提示词和构建测试**

运行：

```bash
node --import tsx --test test/policy.test.ts test/system-prompt.test.ts
pnpm check
pnpm build
```

预期：策略、工具列表、中文提示词和 TypeScript 构建全部通过。

- [ ] **Step 5: 创建本地 commit**

```bash
git add src/git/tool.ts src/workflow/policy.ts src/workflow/extension.ts src/runtime/create-runtime.ts src/runtime/system-prompt.ts test/policy.test.ts test/system-prompt.test.ts
git commit -m "feat: expose controlled Git workspace preparation"
```

### Task 5: 修改前复核真实 Git 状态

**Files:**

- Modify: `src/workflow/extension.ts`
- Modify: `src/workflow/coordinator.ts`
- Modify: `test/policy.test.ts`
- Modify: `test/coordinator.test.ts`

- [ ] **Step 1: 写失败测试**

为 Extension 注入最小 `GitService` 接口，测试真实分支漂移：

```ts
test("blocks a mutation when the recorded development branch is no longer current", async () => {
  const fakeGitService = {
    prepare: async () => { throw new Error("not used"); },
    verify: async () => { throw new GitPreparationError("verification_failed", "当前分支已切换到 main"); },
  };
  const harness = await createExtensionHarness({ gitService: fakeGitService });
  try {
    await harness.prepareConfirmedTaskWithPreparedGit();
    const decision = await harness.callTool("edit", { path: "src/a.ts", edits: [] });
    assert.equal(decision?.block, true);
    assert.match(decision?.reason ?? "", /Git.*状态|development branch|验证/i);
    assert.equal(harness.coordinator.snapshot.git?.status, "blocked");
  } finally {
    await harness.cleanup();
  }
});
```

同时增加：验证通过时允许 mutation；验证失败不会清除 `changedFiles`，也不会执行 Pi 的真实工具。

- [ ] **Step 2: 运行失败测试**

运行：

```bash
node --import tsx --test test/policy.test.ts test/coordinator.test.ts
```

预期：扩展当前没有 Git 真实状态复核，漂移测试失败。

- [ ] **Step 3: 接入修改前复核和 fail-closed 状态**

在 `SakuraExtensionOptions` 增加可测试注入：

```ts
gitService?: GitWorkspaceService;
```

生产环境使用 `new GitService(workspacePath)`，测试使用 fake service。`tool_call` 在 `edit`、`write` 和 `bash` 进入 `coordinator.begin*Mutation` 前执行：

```ts
const current = coordinator.snapshot;
if (current.git?.status !== "prepared") {
  return { block: true, reason: "Git 工作区尚未准备完成，不能修改代码" };
}
try {
  await gitService.verify({
    requirementRevision: current.git.requirementRevision,
    repositoryRoot: current.git.repositoryRoot!,
    remoteName: current.git.remoteName!,
    defaultBranch: current.git.defaultBranch!,
    developmentBranch: current.git.developmentBranch!,
    syncedCommit: current.git.syncedCommit!,
  });
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error);
  await coordinator.blockGitPreparation(reason).catch(() => undefined);
  return { block: true, reason: "Git 工作区状态已变化，Sakura 已阻止本次修改，请重新准备开发分支" };
}
```

只在验证成功后继续调用 `beginFileMutation` 或 `beginBashMutation`。验证失败时不自动切换分支、不自动 stash、不执行原工具。

- [ ] **Step 4: 运行门禁回归**

运行：

```bash
node --import tsx --test test/policy.test.ts test/coordinator.test.ts
pnpm check
```

预期：真实状态漂移阻断，验证成功的旧 mutation 测试仍通过。

- [ ] **Step 5: 创建本地 commit**

```bash
git add src/workflow/extension.ts src/workflow/coordinator.ts test/policy.test.ts test/coordinator.test.ts
git commit -m "feat: verify Git state before Sakura mutations"
```

### Task 6: 文档、完整回归和本地交付检查

**Files:**

- Modify: `docs/sakura-agent-capability-outline.md`
- Modify: `docs/superpowers/specs/2026-08-02-sakura-git-workspace-preparation-design.md` only if implementation reveals a verified contract mismatch
- Test: all `test/*.test.ts`

- [ ] **Step 1: 更新能力大纲**

将 3.8 Git 与交付条目更新为：

- Git 状态和分支状态读取 `[x]`。
- pull 最新代码 `[x]`，限定为 fetch + `pull --ff-only`。
- 创建独立开发分支 `[x]`。
- 保护主分支 `[~]`，本增量保护准备流程和 mutation 门禁，主分支 push/合并仍待后续。
- 生成和审核 commit、push、PR、合并、冲突、回滚保持 `[ ]`。

在当前基线和 Phase 3 中写明：Git 准备失败 fail-closed；本增量不执行 commit、push 或合并；中文标题使用需求编号和短哈希回退。

- [ ] **Step 2: 运行完整验证**

按顺序运行：

```bash
pnpm test
pnpm check
pnpm build
git diff --check
```

预期：所有测试通过，TypeScript 检查和构建通过，差异无空白错误。

- [ ] **Step 3: 运行包级烟测**

前面每个任务都已经将新增文件提交到当前本地分支，因此包烟测脚本可以直接读取完整的跟踪文件集，运行：

```bash
pnpm test:package
```

预期：输出 `package smoke passed`，确认 `dist/main.js`、`sakura`/`skr` 别名和主题资源仍存在；不产生额外暂存文件。

- [ ] **Step 4: 检查提交范围和状态**

运行：

```bash
git status --short --branch
git log --oneline --decorate -8
git diff --check
```

确认：每个本地 commit 只包含对应任务；没有未预期的 staged 文件；当前分支仍是 `sakura/feat/foundation-requirements`；远端没有任何 push。

- [ ] **Step 5: 创建文档 commit**

```bash
git add docs/sakura-agent-capability-outline.md
git commit -m "docs: mark controlled Git preparation as complete"
```

- [ ] **Step 6: 向用户汇报并请求推送确认**

汇报以下信息：

- 实现了哪些 Git 准备能力。
- `pnpm test`、`pnpm check`、`pnpm build` 和包烟测结果。
- 当前本地分支、远端名称、待推送 commit 列表。
- 明确 commit 和 push 仍然不是同一次授权。

只有用户明确确认当时列出的远端和 commit 后，才运行 `git push`；目标、分支或 commit 发生变化后重新确认。

## 计划自审清单

- 需求和计划确认门禁：Task 3、Task 4。
- fetch、默认分支识别、`pull --ff-only`：Task 2。
- 脏工作区、分叉、同名分支、worktree 切换失败：Task 2。
- 中文分支名回退：Task 1。
- Git 状态持久化、需求版本绑定、崩溃恢复：Task 3。
- 修改前真实状态复核：Task 5。
- 工具参数不可控、禁止 Shell 绕过：Task 2、Task 4。
- `/sakura-status`、系统提示词和能力大纲：Task 4、Task 6。
- commit/push/合并仍分离确认：Task 6。
- 本增量不包含 commit、push、PR、合并、回滚和托管平台 API：全计划范围约束。
