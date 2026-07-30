# Sakura Foundation and Requirements Gate Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a runnable `sakura` CLI on Pi SDK that inspects a project, submits structured requirements, persists task state, and prevents code mutation until the user confirms the current requirements.

**Architecture:** A Pi `InteractiveMode` runtime loads one named inline extension. Pure workflow classes own persisted state and confirmation rules; extension handlers expose project/requirements tools and enforce mutation policy before Pi executes `edit`, `write`, or `bash`.

**Tech Stack:** Node.js 22.19+, TypeScript 5.9, `@earendil-works/pi-coding-agent` 0.81.1, `@earendil-works/pi-ai` 0.81.1, TypeBox 1.1, Node test runner, tsx.

---

## File map

### Project shell

- `package.json`: exact dependencies, scripts, executable declaration, Node range.
- `pnpm-lock.yaml`: generated dependency lock.
- `tsconfig.json`: strict source and test type checking.
- `tsconfig.build.json`: build-only configuration.
- `bin/sakura.js`: stable executable that imports compiled output.
- `src/main.ts`: CLI argument handling and interactive-mode startup.
- `src/version.ts`: single version constant used by CLI tests.

### Runtime

- `src/runtime/create-runtime.ts`: construct Pi services, session runtime, tools, and extension.
- `src/runtime/system-prompt.ts`: Sakura-specific model contract.

### Workflow

- `src/workflow/types.ts`: versioned task, requirement, and stage types.
- `src/workflow/task-store.ts`: atomic state persistence under `~/.sakura/tasks`.
- `src/workflow/coordinator.ts`: state transitions and requirement confirmations.
- `src/workflow/policy.ts`: pure tool-call authorization decisions.
- `src/workflow/extension.ts`: bind tools, input handling, commands, and guards to Pi.

### Requirements

- `src/requirements/render.ts`: deterministic user-facing requirement/status text.
- `src/requirements/tool.ts`: `submit_requirements` Pi tool.

### Project analysis

- `src/project-analysis/scan.ts`: bounded, deterministic directory scan.
- `src/project-analysis/tool.ts`: `inspect_project` Pi tool.

### Tests

- `test/cli.test.ts`: version and unsupported-argument behavior.
- `test/task-store.test.ts`: isolated state persistence.
- `test/coordinator.test.ts`: confirmation and invalidation rules.
- `test/requirements.test.ts`: requirement rendering.
- `test/project-scan.test.ts`: ignores, depth, annotations, and truncation.
- `test/policy.test.ts`: mutation and Git bypass prevention.
- `test/system-prompt.test.ts`: prompt contains hard workflow requirements.

## Task 1: Project scaffold and executable

**Files:**

- Create: `package.json`
- Create: `tsconfig.json`
- Create: `tsconfig.build.json`
- Create: `bin/sakura.js`
- Create: `src/version.ts`
- Create: `src/main.ts`
- Create: `test/cli.test.ts`
- Create: `pnpm-lock.yaml` through pnpm

- [ ] **Step 1: Create the package and TypeScript configuration**

Create `package.json`:

```json
{
  "name": "sakura-coding-agent",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "packageManager": "pnpm@11.8.0",
  "bin": {
    "sakura": "./bin/sakura.js"
  },
  "scripts": {
    "build": "tsc -p tsconfig.build.json",
    "check": "tsc -p tsconfig.json --noEmit",
    "start": "pnpm build && node bin/sakura.js",
    "test": "node --import tsx --test test/*.test.ts"
  },
  "engines": {
    "node": ">=22.19.0 <27"
  },
  "dependencies": {
    "@earendil-works/pi-ai": "0.81.1",
    "@earendil-works/pi-coding-agent": "0.81.1",
    "typebox": "1.1.38"
  },
  "devDependencies": {
    "@types/node": "22.20.1",
    "tsx": "4.23.1",
    "typescript": "5.9.3"
  }
}
```

Create `tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "skipLibCheck": true,
    "rootDir": ".",
    "types": ["node"]
  },
  "include": ["src/**/*.ts", "test/**/*.ts"]
}
```

Create `tsconfig.build.json`:

```json
{
  "extends": "./tsconfig.json",
  "compilerOptions": {
    "rootDir": "src",
    "outDir": "dist",
    "noEmit": false,
    "declaration": true,
    "sourceMap": true
  },
  "include": ["src/**/*.ts"],
  "exclude": ["test/**/*.ts"]
}
```

Create `bin/sakura.js`:

```javascript
#!/usr/bin/env node

import { main } from "../dist/main.js";

process.exitCode = await main(process.argv.slice(2));
```

- [ ] **Step 2: Install exact dependencies without lifecycle scripts**

Run:

```bash
pnpm install --ignore-scripts
```

Expected: exit code `0`, `pnpm-lock.yaml` created, and no package lifecycle script executed.

- [ ] **Step 3: Write the failing CLI test**

Create `test/cli.test.ts`:

```typescript
import assert from "node:assert/strict";
import test from "node:test";
import { main } from "../src/main.js";

function captureIo() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      stdout: (text: string) => stdout.push(text),
      stderr: (text: string) => stderr.push(text),
    },
  };
}

test("--version prints the Sakura version", async () => {
  const output = captureIo();
  const code = await main(["--version"], output.io);

  assert.equal(code, 0);
  assert.deepEqual(output.stdout, ["0.1.0\n"]);
  assert.deepEqual(output.stderr, []);
});

test("unknown options fail without starting the TUI", async () => {
  const output = captureIo();
  const code = await main(["--unknown"], output.io);

  assert.equal(code, 2);
  assert.deepEqual(output.stdout, []);
  assert.match(output.stderr.join(""), /Unknown option: --unknown/);
});
```

- [ ] **Step 4: Run the test and verify the missing entry point fails**

Run:

```bash
pnpm test
```

Expected: FAIL with `Cannot find module '../src/main.js'`.

- [ ] **Step 5: Implement the minimal CLI entry point**

Create `src/version.ts`:

```typescript
export const VERSION = "0.1.0";
```

Create `src/main.ts`:

```typescript
import { VERSION } from "./version.js";

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

const PROCESS_IO: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

export async function main(args: string[], io: CliIo = PROCESS_IO): Promise<number> {
  if (args.length === 1 && args[0] === "--version") {
    io.stdout(`${VERSION}\n`);
    return 0;
  }

  if (args.length > 0) {
    io.stderr(`Unknown option: ${args[0]}\n`);
    return 2;
  }

  io.stderr("Interactive runtime is not initialized yet.\n");
  return 1;
}
```

- [ ] **Step 6: Verify tests, types, build, and executable**

Run:

```bash
pnpm test
pnpm check
pnpm build
node bin/sakura.js --version
```

Expected: tests PASS, type check and build exit `0`, executable prints `0.1.0`.

- [ ] **Step 7: Commit the scaffold**

```bash
git add package.json pnpm-lock.yaml tsconfig.json tsconfig.build.json bin/sakura.js src/main.ts src/version.ts test/cli.test.ts
git commit -m "feat: scaffold Sakura CLI"
```

## Task 2: Persisted workflow state and requirement confirmation

**Files:**

- Create: `src/workflow/types.ts`
- Create: `src/workflow/task-store.ts`
- Create: `src/workflow/coordinator.ts`
- Create: `test/task-store.test.ts`
- Create: `test/coordinator.test.ts`

- [ ] **Step 1: Write failing store and coordinator tests**

Create `test/task-store.test.ts`:

```typescript
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TaskStore } from "../src/workflow/task-store.js";

test("TaskStore saves and reloads state outside the workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-store-"));
  const store = new TaskStore(root);
  const state = {
    version: 1 as const,
    workspace: "/work/example",
    stage: "intake" as const,
    requirementRevision: 0,
    confirmedRequirementIds: [],
    changedFiles: [],
    updatedAt: "2026-07-30T00:00:00.000Z",
  };

  await store.save(state);

  assert.deepEqual(await store.load(state.workspace), state);
  const stored = await readFile(store.pathFor(state.workspace), "utf8");
  assert.doesNotMatch(stored, /api[_-]?key/i);
});
```

Create `test/coordinator.test.ts`:

```typescript
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TaskCoordinator } from "../src/workflow/coordinator.js";
import { TaskStore } from "../src/workflow/task-store.js";

const COMPLETE_DRAFT = {
  summary: "修复登录失败并增加重试按钮",
  source: "text" as const,
  items: [
    {
      id: "BUG-1",
      kind: "bug" as const,
      title: "修复登录失败",
      scope: ["src/login.ts"],
      acceptanceCriteria: ["正确凭证可以登录"],
    },
    {
      id: "FEATURE-1",
      kind: "feature" as const,
      title: "增加重试按钮",
      scope: ["src/LoginPage.tsx"],
      acceptanceCriteria: ["失败后可以再次提交"],
    },
  ],
  questions: [],
};

async function createCoordinator() {
  const root = await mkdtemp(join(tmpdir(), "sakura-coordinator-"));
  return TaskCoordinator.load("/work/example", new TaskStore(root));
}

test("a new requirement revision blocks mutations until all items are confirmed", async () => {
  const coordinator = await createCoordinator();
  await coordinator.submitRequirements(COMPLETE_DRAFT);

  assert.equal(coordinator.canMutate(), false);
  assert.equal(coordinator.snapshot.stage, "awaiting_requirements_confirmation");

  const partial = await coordinator.confirm("确认 BUG-1");
  assert.equal(partial.completed, false);
  assert.equal(coordinator.canMutate(), false);

  const completed = await coordinator.confirm("确认 FEATURE-1");
  assert.equal(completed.completed, true);
  assert.equal(coordinator.canMutate(), true);
  assert.equal(coordinator.snapshot.stage, "implementing");
});

test("unresolved questions prevent full confirmation", async () => {
  const coordinator = await createCoordinator();
  await coordinator.submitRequirements({
    ...COMPLETE_DRAFT,
    questions: [
      {
        id: "Q-1",
        question: "重试是否保留表单？",
        hypotheses: ["保留表单", "清空表单"],
      },
    ],
  });

  await assert.rejects(coordinator.confirm("全部确认"), /unresolved questions/i);
  assert.equal(coordinator.canMutate(), false);
});

test("resubmitting requirements invalidates prior confirmations", async () => {
  const coordinator = await createCoordinator();
  await coordinator.submitRequirements(COMPLETE_DRAFT);
  await coordinator.confirm("全部确认");

  await coordinator.submitRequirements({
    ...COMPLETE_DRAFT,
    summary: "修复登录失败、增加重试按钮并记录失败原因",
  });

  assert.equal(coordinator.canMutate(), false);
  assert.deepEqual(coordinator.snapshot.confirmedRequirementIds, []);
  assert.equal(coordinator.snapshot.requirementRevision, 2);
});
```

- [ ] **Step 2: Run the tests and verify imports fail**

Run:

```bash
pnpm test
```

Expected: FAIL because `task-store.ts` and `coordinator.ts` do not exist.

- [ ] **Step 3: Define versioned workflow types**

Create `src/workflow/types.ts`:

```typescript
export type WorkflowStage =
  | "intake"
  | "awaiting_requirements_confirmation"
  | "implementing"
  | "blocked"
  | "completed";

export type RequirementKind = "bug" | "feature" | "nfr";
export type RequirementSource = "text" | "image" | "mixed";

export interface RequirementItem {
  id: string;
  kind: RequirementKind;
  title: string;
  currentBehavior?: string;
  expectedBehavior?: string;
  evidence?: string;
  scope: string[];
  acceptanceCriteria: string[];
}

export interface RequirementQuestion {
  id: string;
  question: string;
  hypotheses: string[];
}

export interface RequirementDraft {
  summary: string;
  source: RequirementSource;
  items: RequirementItem[];
  questions: RequirementQuestion[];
}

export interface TaskState {
  version: 1;
  workspace: string;
  stage: WorkflowStage;
  requirementRevision: number;
  requirements?: RequirementDraft;
  requirementsHash?: string;
  confirmedRequirementIds: string[];
  changedFiles: string[];
  blockedReason?: string;
  updatedAt: string;
}
```

- [ ] **Step 4: Implement atomic state persistence**

Create `src/workflow/task-store.ts`:

```typescript
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { TaskState } from "./types.js";

export class TaskStore {
  constructor(private readonly root = join(homedir(), ".sakura", "tasks")) {}

  pathFor(workspace: string): string {
    const key = createHash("sha256").update(resolve(workspace)).digest("hex");
    return join(this.root, `${key}.json`);
  }

  async load(workspace: string): Promise<TaskState | undefined> {
    try {
      const value = JSON.parse(await readFile(this.pathFor(workspace), "utf8")) as TaskState;
      if (value.version !== 1 || resolve(value.workspace) !== resolve(workspace)) {
        throw new Error("Unsupported or mismatched Sakura task state");
      }
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async save(state: TaskState): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await chmod(this.root, 0o700).catch(() => undefined);
    const target = this.pathFor(state.workspace);
    const temporary = `${target}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, target);
    await chmod(target, 0o600).catch(() => undefined);
  }
}
```

- [ ] **Step 5: Implement requirement state transitions**

Create `src/workflow/coordinator.ts`:

```typescript
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { TaskStore } from "./task-store.js";
import type { RequirementDraft, TaskState } from "./types.js";

function hashRequirements(requirements: RequirementDraft): string {
  return createHash("sha256").update(JSON.stringify(requirements)).digest("hex");
}

function requestedConfirmationIds(text: string, available: string[]): string[] {
  const normalized = text.trim();
  if (/^(全部确认|确认全部)$/u.test(normalized)) return available;
  const matches = normalized.match(/\b(?:BUG|FEATURE|NFR)-\d+\b/gu) ?? [];
  return [...new Set(matches)].filter((id) => available.includes(id));
}

export interface ConfirmationResult {
  confirmedIds: string[];
  completed: boolean;
}

export class TaskCoordinator {
  private constructor(
    private state: TaskState,
    private readonly store: TaskStore,
  ) {}

  static async load(workspace: string, store = new TaskStore()): Promise<TaskCoordinator> {
    const existing = await store.load(workspace);
    return new TaskCoordinator(
      existing ?? {
        version: 1,
        workspace: resolve(workspace),
        stage: "intake",
        requirementRevision: 0,
        confirmedRequirementIds: [],
        changedFiles: [],
        updatedAt: new Date().toISOString(),
      },
      store,
    );
  }

  get snapshot(): TaskState {
    return structuredClone(this.state);
  }

  canMutate(): boolean {
    return this.state.stage === "implementing";
  }

  async submitRequirements(requirements: RequirementDraft): Promise<void> {
    const { blockedReason: _blockedReason, ...current } = this.state;
    this.state = {
      ...current,
      stage: "awaiting_requirements_confirmation",
      requirementRevision: this.state.requirementRevision + 1,
      requirements: structuredClone(requirements),
      requirementsHash: hashRequirements(requirements),
      confirmedRequirementIds: [],
      updatedAt: new Date().toISOString(),
    };
    await this.store.save(this.state);
  }

  async confirm(text: string): Promise<ConfirmationResult> {
    const requirements = this.state.requirements;
    if (!requirements || this.state.stage !== "awaiting_requirements_confirmation") {
      throw new Error("No requirement draft is awaiting confirmation");
    }
    if (requirements.questions.length > 0) {
      throw new Error("Cannot confirm requirements with unresolved questions");
    }

    const available = requirements.items.map((item) => item.id);
    const requested = requestedConfirmationIds(text, available);
    if (requested.length === 0) {
      throw new Error("No valid requirement IDs were provided");
    }

    const confirmed = [...new Set([...this.state.confirmedRequirementIds, ...requested])];
    const completed = available.every((id) => confirmed.includes(id));
    this.state = {
      ...this.state,
      stage: completed ? "implementing" : "awaiting_requirements_confirmation",
      confirmedRequirementIds: confirmed,
      updatedAt: new Date().toISOString(),
    };
    await this.store.save(this.state);
    return { confirmedIds: confirmed, completed };
  }

  async recordChangedFile(path: string): Promise<void> {
    const changedFiles = [...new Set([...this.state.changedFiles, path])].sort();
    this.state = { ...this.state, changedFiles, updatedAt: new Date().toISOString() };
    await this.store.save(this.state);
  }
}
```

- [ ] **Step 6: Run workflow tests**

Run:

```bash
pnpm test
pnpm check
```

Expected: all tests PASS and TypeScript exits `0`.

- [ ] **Step 7: Commit workflow state**

```bash
git add src/workflow/types.ts src/workflow/task-store.ts src/workflow/coordinator.ts test/task-store.test.ts test/coordinator.test.ts
git commit -m "feat: add persisted requirement workflow"
```

## Task 3: Structured requirements tool and rendering

**Files:**

- Create: `src/requirements/render.ts`
- Create: `src/requirements/tool.ts`
- Create: `test/requirements.test.ts`

- [ ] **Step 1: Write the failing rendering test**

Create `test/requirements.test.ts`:

```typescript
import assert from "node:assert/strict";
import test from "node:test";
import { renderRequirements } from "../src/requirements/render.js";

test("renderRequirements separates items and gives two or three hypotheses", () => {
  const output = renderRequirements({
    summary: "修复结算并增加重试",
    source: "image",
    items: [
      {
        id: "BUG-1",
        kind: "bug",
        title: "提交后无响应",
        evidence: "从图片观察到：按钮保持加载状态",
        scope: ["结算页面"],
        acceptanceCriteria: ["成功后进入结果页"],
      },
      {
        id: "FEATURE-1",
        kind: "feature",
        title: "增加再次提交按钮",
        scope: ["结果页"],
        acceptanceCriteria: ["用户可以重新提交"],
      },
    ],
    questions: [
      {
        id: "Q-1",
        question: "重新提交是否保留表单？",
        hypotheses: ["保留原内容", "返回空表单"],
      },
    ],
  });

  assert.match(output, /BUG-1/);
  assert.match(output, /FEATURE-1/);
  assert.match(output, /从图片观察到/);
  assert.match(output, /Q-1/);
  assert.match(output, /A\\. 保留原内容/);
  assert.match(output, /B\\. 返回空表单/);
});
```

- [ ] **Step 2: Run the test and verify the renderer is missing**

Run:

```bash
pnpm test
```

Expected: FAIL because `render.ts` does not exist.

- [ ] **Step 3: Implement deterministic requirement rendering**

Create `src/requirements/render.ts`:

```typescript
import type { RequirementDraft, RequirementItem } from "../workflow/types.js";

const KIND_LABEL: Record<RequirementItem["kind"], string> = {
  bug: "Bug 修改",
  feature: "功能新增",
  nfr: "非功能要求",
};

export function renderRequirements(draft: RequirementDraft): string {
  const lines = ["需求拆解", "", `摘要：${draft.summary}`, `来源：${draft.source}`, ""];

  for (const item of draft.items) {
    lines.push(`${item.id} · ${KIND_LABEL[item.kind]}`, `内容：${item.title}`);
    if (item.currentBehavior) lines.push(`当前行为：${item.currentBehavior}`);
    if (item.expectedBehavior) lines.push(`预期行为：${item.expectedBehavior}`);
    if (item.evidence) lines.push(`证据：${item.evidence}`);
    if (item.scope.length > 0) lines.push(`影响范围：${item.scope.join("、")}`);
    for (const criterion of item.acceptanceCriteria) lines.push(`验收：${criterion}`);
    lines.push("");
  }

  for (const question of draft.questions) {
    lines.push(`${question.id} · 待确认`, question.question);
    question.hypotheses.forEach((value, index) => {
      lines.push(`${String.fromCharCode(65 + index)}. ${value}`);
    });
    lines.push("");
  }

  lines.push(
    draft.questions.length === 0
      ? "请输入“全部确认”或“确认 BUG-1 FEATURE-1”。"
      : "请先回答待确认问题；Sakura 更新清单后会再次请求确认。",
  );
  return lines.join("\n");
}
```

- [ ] **Step 4: Register `submit_requirements` with a complete schema**

Create `src/requirements/tool.ts`:

```typescript
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { TaskCoordinator } from "../workflow/coordinator.js";
import type { RequirementDraft } from "../workflow/types.js";
import { renderRequirements } from "./render.js";

const Item = Type.Object({
  id: Type.String({ pattern: "^(BUG|FEATURE|NFR)-[1-9][0-9]*$" }),
  kind: StringEnum(["bug", "feature", "nfr"] as const),
  title: Type.String({ minLength: 1 }),
  currentBehavior: Type.Optional(Type.String()),
  expectedBehavior: Type.Optional(Type.String()),
  evidence: Type.Optional(Type.String()),
  scope: Type.Array(Type.String()),
  acceptanceCriteria: Type.Array(Type.String(), { minItems: 1 }),
});

const Question = Type.Object({
  id: Type.String({ pattern: "^Q-[1-9][0-9]*$" }),
  question: Type.String({ minLength: 1 }),
  hypotheses: Type.Array(Type.String(), { minItems: 2, maxItems: 3 }),
});

export function registerRequirementsTool(pi: ExtensionAPI, coordinator: TaskCoordinator): void {
  pi.registerTool({
    name: "submit_requirements",
    label: "Submit Requirements",
    description:
      "Submit the complete current requirement list before editing. Resubmitting creates a new revision and invalidates confirmation.",
    parameters: Type.Object({
      summary: Type.String({ minLength: 1 }),
      source: StringEnum(["text", "image", "mixed"] as const),
      items: Type.Array(Item, { minItems: 1 }),
      questions: Type.Array(Question),
    }),
    async execute(_toolCallId, params) {
      const draft = params as RequirementDraft;
      await coordinator.submitRequirements(draft);
      return {
        content: [{ type: "text", text: renderRequirements(draft) }],
        details: {
          requirementRevision: coordinator.snapshot.requirementRevision,
          requirementsHash: coordinator.snapshot.requirementsHash,
        },
      };
    },
  });
}
```

- [ ] **Step 5: Verify rendering, types, and all workflow tests**

Run:

```bash
pnpm test
pnpm check
```

Expected: all tests PASS and type check exits `0`.

- [ ] **Step 6: Commit the requirements tool**

```bash
git add src/requirements/render.ts src/requirements/tool.ts test/requirements.test.ts
git commit -m "feat: add structured requirement intake"
```

## Task 4: Bounded project scanner

**Files:**

- Create: `src/project-analysis/scan.ts`
- Create: `src/project-analysis/tool.ts`
- Create: `test/project-scan.test.ts`

- [ ] **Step 1: Write the failing scanner tests**

Create `test/project-scan.test.ts`:

```typescript
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { scanProject } from "../src/project-analysis/scan.js";

test("scanProject ignores dependencies and annotates known files", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-scan-"));
  await mkdir(join(workspace, "src"));
  await mkdir(join(workspace, "node_modules"));
  await writeFile(join(workspace, "README.md"), "# Example\n");
  await writeFile(join(workspace, "package.json"), "{}\n");
  await writeFile(join(workspace, "src", "main.ts"), "export {};\n");
  await writeFile(join(workspace, "node_modules", "ignored.js"), "\n");

  const snapshot = await scanProject(workspace);

  assert.match(snapshot.tree, /README\\.md +# 项目说明/);
  assert.match(snapshot.tree, /package\\.json +# Node 包配置/);
  assert.match(snapshot.tree, /main\\.ts/);
  assert.doesNotMatch(snapshot.tree, /node_modules/);
  assert.deepEqual(snapshot.manifests, ["package.json"]);
});

test("scanProject reports truncation at the configured entry limit", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-scan-limit-"));
  await writeFile(join(workspace, "a.ts"), "");
  await writeFile(join(workspace, "b.ts"), "");

  const snapshot = await scanProject(workspace, { maxEntries: 1 });

  assert.equal(snapshot.truncated, true);
  assert.equal(snapshot.entryCount, 1);
});
```

- [ ] **Step 2: Run the scanner tests and verify they fail**

Run:

```bash
pnpm test
```

Expected: FAIL because `scan.ts` does not exist.

- [ ] **Step 3: Implement the deterministic bounded scanner**

Create `src/project-analysis/scan.ts`:

```typescript
import { readdir } from "node:fs/promises";
import { basename, relative, resolve } from "node:path";

const IGNORED = new Set([
  ".git",
  ".next",
  ".turbo",
  ".venv",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "target",
]);

const ANNOTATIONS: Record<string, string> = {
  "AGENTS.md": "Agent 项目规则",
  "README.md": "项目说明",
  "package.json": "Node 包配置",
  "pyproject.toml": "Python 项目配置",
  "Cargo.toml": "Rust 项目配置",
  "go.mod": "Go 模块配置",
};

const MANIFESTS = new Set(["package.json", "pyproject.toml", "Cargo.toml", "go.mod"]);

export interface ProjectScanOptions {
  maxDepth?: number;
  maxEntries?: number;
}

export interface ProjectSnapshot {
  workspace: string;
  tree: string;
  manifests: string[];
  entryCount: number;
  truncated: boolean;
}

export async function scanProject(
  workspace: string,
  options: ProjectScanOptions = {},
): Promise<ProjectSnapshot> {
  const root = resolve(workspace);
  const maxDepth = options.maxDepth ?? 4;
  const maxEntries = options.maxEntries ?? 400;
  const lines = [`${basename(root)}/`];
  const manifests: string[] = [];
  let entryCount = 0;
  let truncated = false;

  async function visit(directory: string, depth: number, prefix: string): Promise<void> {
    if (depth > maxDepth || truncated) return;
    const entries = (await readdir(directory, { withFileTypes: true }))
      .filter((entry) => !IGNORED.has(entry.name))
      .sort((left, right) => left.name.localeCompare(right.name));

    for (let index = 0; index < entries.length; index += 1) {
      if (entryCount >= maxEntries) {
        truncated = true;
        lines.push(`${prefix}… # 已达到 ${maxEntries} 项限制`);
        return;
      }
      const entry = entries[index];
      if (!entry) continue;
      entryCount += 1;
      const isLast = index === entries.length - 1;
      const branch = isLast ? "└── " : "├── ";
      const annotation = ANNOTATIONS[entry.name];
      lines.push(`${prefix}${branch}${entry.name}${entry.isDirectory() ? "/" : ""}${annotation ? ` # ${annotation}` : ""}`);
      const entryPath = resolve(directory, entry.name);
      const relativePath = relative(root, entryPath);
      if (MANIFESTS.has(entry.name)) manifests.push(relativePath);
      if (entry.isDirectory()) {
        await visit(entryPath, depth + 1, `${prefix}${isLast ? "    " : "│   "}`);
      }
    }
  }

  await visit(root, 1, "");
  return {
    workspace: root,
    tree: lines.join("\n"),
    manifests: manifests.sort(),
    entryCount,
    truncated,
  };
}
```

- [ ] **Step 4: Register the project inspection tool**

Create `src/project-analysis/tool.ts`:

```typescript
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { scanProject } from "./scan.js";

export function registerProjectTool(pi: ExtensionAPI, workspace: string): void {
  pi.registerTool({
    name: "inspect_project",
    label: "Inspect Project",
    description:
      "Return a bounded project tree and manifest list. Use this before explaining an unfamiliar project.",
    parameters: Type.Object({}),
    async execute() {
      const snapshot = await scanProject(workspace);
      const text = [
        snapshot.tree,
        "",
        `Manifests: ${snapshot.manifests.length > 0 ? snapshot.manifests.join(", ") : "none detected"}`,
        `Entries: ${snapshot.entryCount}${snapshot.truncated ? " (truncated)" : ""}`,
      ].join("\n");
      return { content: [{ type: "text", text }], details: snapshot };
    },
  });
}
```

- [ ] **Step 5: Verify scanner tests and types**

Run:

```bash
pnpm test
pnpm check
```

Expected: all tests PASS and type check exits `0`.

- [ ] **Step 6: Commit project analysis**

```bash
git add src/project-analysis/scan.ts src/project-analysis/tool.ts test/project-scan.test.ts
git commit -m "feat: add bounded project inspection"
```

## Task 5: Mutation guard and Sakura extension

**Files:**

- Create: `src/workflow/policy.ts`
- Create: `src/workflow/extension.ts`
- Create: `test/policy.test.ts`

- [ ] **Step 1: Write failing policy tests**

Create `test/policy.test.ts`:

```typescript
import assert from "node:assert/strict";
import test from "node:test";
import { decideToolCall } from "../src/workflow/policy.js";

test("edit and write are blocked before requirement confirmation", () => {
  assert.equal(decideToolCall("awaiting_requirements_confirmation", "edit", {}).allowed, false);
  assert.equal(decideToolCall("intake", "write", {}).allowed, false);
});

test("read-only project tools remain available before confirmation", () => {
  assert.equal(decideToolCall("intake", "read", {}).allowed, true);
  assert.equal(decideToolCall("intake", "inspect_project", {}).allowed, true);
  assert.equal(decideToolCall("intake", "submit_requirements", {}).allowed, true);
});

test("git writes cannot bypass the future Git workflow through bash", () => {
  const decision = decideToolCall("implementing", "bash", { command: "git commit -am bypass" });
  assert.equal(decision.allowed, false);
  assert.match(decision.reason ?? "", /managed Git workflow/);
});

test("sudo and destructive reset are always blocked", () => {
  assert.equal(decideToolCall("implementing", "bash", { command: "sudo pnpm test" }).allowed, false);
  assert.equal(decideToolCall("implementing", "bash", { command: "git reset --hard" }).allowed, false);
});
```

- [ ] **Step 2: Run the tests and verify the policy module is missing**

Run:

```bash
pnpm test
```

Expected: FAIL because `policy.ts` does not exist.

- [ ] **Step 3: Implement the pure tool authorization policy**

Create `src/workflow/policy.ts`:

```typescript
import type { WorkflowStage } from "./types.js";

export interface ToolDecision {
  allowed: boolean;
  reason?: string;
}

const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls", "inspect_project", "submit_requirements"]);
const FILE_MUTATION_TOOLS = new Set(["edit", "write"]);
const GIT_WRITE = /\bgit\s+(?:add|branch\s+-[dD]|checkout|clean|commit|merge|pull|push|rebase|reset|restore|stash|switch|tag)\b/iu;
const ALWAYS_BLOCKED = [
  /\bsudo\b/iu,
  /\brm\s+(?:-[^\s]*r[^\s]*f|-[^\s]*f[^\s]*r|--recursive)\b/iu,
  /\bgit\s+reset\s+--hard\b/iu,
  /\bgit\s+clean\b/iu,
  /\bgit\s+push\b.*(?:--force|-f)\b/iu,
];

export function decideToolCall(
  stage: WorkflowStage,
  toolName: string,
  input: unknown,
): ToolDecision {
  if (READ_ONLY_TOOLS.has(toolName)) return { allowed: true };

  if (FILE_MUTATION_TOOLS.has(toolName)) {
    return stage === "implementing"
      ? { allowed: true }
      : { allowed: false, reason: "Requirements must be confirmed before editing files" };
  }

  if (toolName !== "bash") return { allowed: true };
  const command =
    input && typeof input === "object" && "command" in input && typeof input.command === "string"
      ? input.command
      : "";
  if (ALWAYS_BLOCKED.some((pattern) => pattern.test(command))) {
    return { allowed: false, reason: "Dangerous command is blocked by Sakura policy" };
  }
  if (GIT_WRITE.test(command)) {
    return { allowed: false, reason: "Git writes must use Sakura's managed Git workflow" };
  }
  return stage === "implementing"
    ? { allowed: true }
    : { allowed: false, reason: "Requirements must be confirmed before running project commands" };
}
```

- [ ] **Step 4: Bind confirmation input, tools, status command, and guards**

Create `src/workflow/extension.ts`:

```typescript
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { registerProjectTool } from "../project-analysis/tool.js";
import { registerRequirementsTool } from "../requirements/tool.js";
import { renderRequirements } from "../requirements/render.js";
import { TaskCoordinator } from "./coordinator.js";
import { decideToolCall } from "./policy.js";

const CONFIRMATION_INPUT = /^(?:全部确认|确认全部|确认(?:\s+(?:(?:BUG|FEATURE|NFR)-\d+))+)\s*$/u;

export function createSakuraExtension(
  workspace: string,
  coordinator: TaskCoordinator,
): ExtensionFactory {
  return (pi) => {
    registerProjectTool(pi, workspace);
    registerRequirementsTool(pi, coordinator);

    pi.registerCommand("sakura-status", {
      description: "Show the current Sakura workflow status",
      handler: async (_args, ctx) => {
        const state = coordinator.snapshot;
        const lines = [
          `阶段：${state.stage}`,
          `需求版本：${state.requirementRevision}`,
          `已确认：${state.confirmedRequirementIds.join(", ") || "无"}`,
          `已修改：${state.changedFiles.join(", ") || "无"}`,
        ];
        if (state.requirements) lines.push("", renderRequirements(state.requirements));
        ctx.ui.notify(lines.join("\n"), "info");
      },
    });

    pi.on("input", async (event) => {
      if (!CONFIRMATION_INPUT.test(event.text.trim())) return { action: "continue" };
      try {
        const result = await coordinator.confirm(event.text);
        const status = result.completed
          ? "Sakura 已确认全部需求，可以开始修改代码。"
          : `Sakura 已确认：${result.confirmedIds.join(", ")}；仍有需求待确认。`;
        return {
          action: "transform",
          text: `${event.text}\n\n[${status}]`,
          ...(event.images ? { images: event.images } : {}),
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          action: "transform",
          text: `${event.text}\n\n[Sakura 未接受确认：${message}]`,
          ...(event.images ? { images: event.images } : {}),
        };
      }
    });

    pi.on("tool_call", async (event) => {
      const decision = decideToolCall(coordinator.snapshot.stage, event.toolName, event.input);
      return decision.allowed ? undefined : { block: true, reason: decision.reason ?? "Blocked by Sakura policy" };
    });

    pi.on("tool_result", async (event) => {
      if ((event.toolName === "edit" || event.toolName === "write") && !event.isError) {
        const path = typeof event.input.path === "string" ? event.input.path : undefined;
        if (path) await coordinator.recordChangedFile(path);
      }
      return undefined;
    });
  };
}
```

- [ ] **Step 5: Verify policy and workflow tests**

Run:

```bash
pnpm test
pnpm check
```

Expected: all tests PASS and type check exits `0`.

- [ ] **Step 6: Commit the hard requirement gate**

```bash
git add src/workflow/policy.ts src/workflow/extension.ts test/policy.test.ts
git commit -m "feat: enforce requirement confirmation gate"
```

## Task 6: Pi interactive runtime and Sakura system prompt

**Files:**

- Create: `src/runtime/system-prompt.ts`
- Create: `src/runtime/create-runtime.ts`
- Modify: `src/main.ts`
- Create: `test/system-prompt.test.ts`

- [ ] **Step 1: Write the failing system prompt contract test**

Create `test/system-prompt.test.ts`:

```typescript
import assert from "node:assert/strict";
import test from "node:test";
import { SAKURA_SYSTEM_PROMPT } from "../src/runtime/system-prompt.js";

test("system prompt requires project inspection, structured intake, and explicit confirmation", () => {
  assert.match(SAKURA_SYSTEM_PROMPT, /inspect_project/);
  assert.match(SAKURA_SYSTEM_PROMPT, /submit_requirements/);
  assert.match(SAKURA_SYSTEM_PROMPT, /不得.*修改代码/u);
  assert.match(SAKURA_SYSTEM_PROMPT, /两到三个/u);
  assert.match(SAKURA_SYSTEM_PROMPT, /Bug.*功能新增.*非功能要求/u);
});
```

- [ ] **Step 2: Run the test and verify the prompt module is missing**

Run:

```bash
pnpm test
```

Expected: FAIL because `system-prompt.ts` does not exist.

- [ ] **Step 3: Define the Sakura model contract**

Create `src/runtime/system-prompt.ts`:

```typescript
export const SAKURA_SYSTEM_PROMPT = `你是 Sakura，一个本地 Coding Agent。

工作规则：
1. 面对不熟悉的仓库，先调用 inspect_project，再按需读取 README、AGENTS.md、清单文件、入口和相关源码。
2. 先说明项目用途、关键流程和带注释结构树，再处理修改需求。
3. 收到文本或图片需求时，区分 Bug、功能新增、非功能要求和验收标准。
4. 信息不明确时，提出问题，并为每个问题提供两到三个合理猜想。图片观察和推断必须明确区分。
5. 在任何代码修改前调用 submit_requirements 提交完整需求清单。
6. 用户确认当前需求版本前，不得调用 edit、write 或运行项目命令；不要试图绕过 Sakura 工具策略。
7. 用户补充或修改需求后，重新提交完整清单。新版本会使旧确认失效。
8. 只修改已确认范围，遵守仓库 AGENTS.md 和现有风格，不进行无关重构。
9. 当前阶段不通过 bash 执行 Git 写操作；后续由 Sakura 的受控 Git 工具负责。

回答使用清晰、简洁的中文。`;
```

- [ ] **Step 4: Construct the Pi runtime with the named inline extension**

Create `src/runtime/create-runtime.ts`:

```typescript
import {
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  getAgentDir,
  type InlineExtension,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { createSakuraExtension } from "../workflow/extension.js";
import { TaskCoordinator } from "../workflow/coordinator.js";
import { SAKURA_SYSTEM_PROMPT } from "./system-prompt.js";

const ACTIVE_TOOLS = [
  "read",
  "grep",
  "find",
  "ls",
  "bash",
  "edit",
  "write",
  "inspect_project",
  "submit_requirements",
];

export async function createSakuraRuntime(workspace: string, coordinator: TaskCoordinator) {
  const extension: InlineExtension = {
    name: "sakura-workflow",
    factory: createSakuraExtension(workspace, coordinator),
  };

  const createRuntime: CreateAgentSessionRuntimeFactory = async ({
    cwd,
    sessionManager,
    sessionStartEvent,
  }) => {
    const services = await createAgentSessionServices({
      cwd,
      resourceLoaderOptions: {
        systemPromptOverride: () => SAKURA_SYSTEM_PROMPT,
        appendSystemPromptOverride: () => [],
        extensionFactories: [extension],
      },
    });
    return {
      ...(await createAgentSessionFromServices({
        services,
        sessionManager,
        sessionStartEvent,
        tools: ACTIVE_TOOLS,
      })),
      services,
      diagnostics: services.diagnostics,
    };
  };

  return createAgentSessionRuntime(createRuntime, {
    cwd: workspace,
    agentDir: getAgentDir(),
    sessionManager: SessionManager.create(workspace),
  });
}
```

- [ ] **Step 5: Replace the temporary no-argument failure with InteractiveMode**

Replace `src/main.ts` with:

```typescript
import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import { resolve } from "node:path";
import { createSakuraRuntime } from "./runtime/create-runtime.js";
import { TaskCoordinator } from "./workflow/coordinator.js";
import { VERSION } from "./version.js";

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

const PROCESS_IO: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

export async function main(args: string[], io: CliIo = PROCESS_IO): Promise<number> {
  if (args.length === 1 && args[0] === "--version") {
    io.stdout(`${VERSION}\n`);
    return 0;
  }
  if (args.length > 0) {
    io.stderr(`Unknown option: ${args[0]}\n`);
    return 2;
  }

  const workspace = resolve(process.cwd());
  const coordinator = await TaskCoordinator.load(workspace);
  const runtime = await createSakuraRuntime(workspace, coordinator);
  const modelFallbackMessage = runtime.modelFallbackMessage;
  const mode = new InteractiveMode(runtime, {
    migratedProviders: [],
    initialImages: [],
    initialMessages: [],
    ...(modelFallbackMessage ? { modelFallbackMessage } : {}),
  });
  await mode.run();
  return 0;
}
```

- [ ] **Step 6: Verify the complete first-stage build**

Run:

```bash
pnpm test
pnpm check
pnpm build
node bin/sakura.js --version
git diff --check
```

Expected: all tests PASS, type check/build/diff check exit `0`, and version output is `0.1.0`.

- [ ] **Step 7: Perform a bounded manual smoke test**

Run from a disposable temporary Git repository:

```bash
temporary_repo="$(mktemp -d)"
git -C "$temporary_repo" init -b main
npm --prefix "$temporary_repo" init -y
cd "$temporary_repo"
node /Users/sevan/ai-tasks/pi-agent/sakura/bin/sakura.js
```

Expected in the TUI:

1. Ask Sakura to explain the project; it calls `inspect_project` and includes `package.json` in the tree.
2. Submit a change request; Sakura calls `submit_requirements`.
3. Before confirmation, asking it to edit a file produces a blocked tool result.
4. Enter `全部确认`; `/sakura-status` reports stage `implementing`.
5. Exit without changing the disposable repository if no model credential is configured.

- [ ] **Step 8: Commit the runnable first-stage CLI**

```bash
git add src/runtime/system-prompt.ts src/runtime/create-runtime.ts src/main.ts test/system-prompt.test.ts
git commit -m "feat: launch Sakura on Pi interactive runtime"
```

## Phase 1 completion check

Run:

```bash
pnpm test
pnpm check
pnpm build
git status --short
```

Expected:

- All automated tests pass.
- TypeScript and build checks exit `0`.
- `git status --short` is empty.
- `sakura --version` works after `pnpm link --global`.
- Project inspection and requirements confirmation work in Pi InteractiveMode.
- `edit`, `write`, project commands, and Git writes cannot bypass the current requirement gate.

The next implementation plan starts only after these checks pass and covers safe Git synchronization, branch creation, and separate commit/push/local-merge approvals.
