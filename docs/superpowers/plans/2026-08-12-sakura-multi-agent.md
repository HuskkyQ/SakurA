# Sakura Multi-Agent First Version Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a bounded, observable, read-only Scout/Planner/Reviewer multi-agent workflow to Sakura while keeping the main Agent as the only writer and workflow decision maker.

**Architecture:** Add a Pi-independent multi-agent domain under `src/sakura/features/multi-agent/`, backed by a durable mutation lease in the existing task state. The Pi adapter creates temporary in-memory `AgentSession`s with fixed read-only tools, forwards partial updates to one custom-rendered tool block, and exposes manual commands through the same coordinator.

**Tech Stack:** TypeScript, Node.js test runner, TypeBox, `@earendil-works/pi-coding-agent@0.84.1`, `@earendil-works/pi-tui`, existing Sakura TaskStore/TraceStore.

---

## Execution preflight

The repository already contains unrelated modified and untracked files. At execution time, first use `superpowers:using-git-worktrees` to create an isolated implementation worktree from commit `0a0d4bc0e62ea5794b7b44adad251ad57394c654`. Do not copy, stage, revert, or commit the current working tree's unrelated changes. Each task below stages only the paths listed in that task.

Run the baseline in the isolated worktree:

```bash
pnpm check
pnpm test
pnpm test:tui
```

Expected: all three commands pass before Task 1. If the baseline fails, stop and report the failure instead of adapting this feature to an unknown broken baseline.

## File map

### New domain files

- `src/sakura/features/multi-agent/types.ts` — stable roles, tiers, task graph, events, results, limits, runner and trace ports.
- `src/sakura/features/multi-agent/validation.ts` — batch/DAG/phase validation.
- `src/sakura/features/multi-agent/config.ts` — `multi-agent.json` defaults, strict normalization, loading and persistence.
- `src/sakura/features/multi-agent/selection.ts` — deterministic difficulty classification and model/thinking selection.
- `src/sakura/features/multi-agent/normalize.ts` — child output schema parsing, workspace path checks, redaction and byte caps.
- `src/sakura/features/multi-agent/prompts.ts` — fixed Scout/Planner/Reviewer prompts and Task Envelope formatting.
- `src/sakura/features/multi-agent/scheduler.ts` — bounded DAG scheduler, dependency blocking and cancellation.
- `src/sakura/features/multi-agent/coordinator.ts` — lease lifecycle, child execution, updates, aggregation and active-batch cancellation.
- `src/sakura/features/multi-agent/trace.ts` — durable per-batch JSONL trace with no conversation or hidden-reasoning storage.
- `src/sakura/features/multi-agent/tool.ts` — host-neutral `subagents` tool definition.
- `src/sakura/features/multi-agent/index.ts` — narrow public exports.

### New Pi adapter files

- `src/pi/multi-agent-session.ts` — temporary Pi session factory with fixed safe extension and read-only tools.
- `src/pi/multi-agent-render.ts` — Pi TUI call/result rendering for partial and terminal states, injected by tool name at the Pi adapter boundary.
- `src/pi/multi-agent-commands.ts` — `/subagent` and `/sakura-agents` parsing and handlers.

### Existing files to modify

- `src/sakura/core/ports/tool.ts` — add progress and host renderer ports without importing Pi types.
- `src/pi/tool-adapter.ts` — forward `onUpdate` and adapt `renderCall`/`renderResult`.
- `src/sakura/workflow/types.ts` — persist a multi-agent mutation lease in `TaskState`.
- `src/sakura/workflow/state/schema.ts` — sanitize and validate the new lease.
- `src/sakura/workflow/coordinator.ts` — acquire, release, mark stale, and explicitly recover the lease.
- `src/pi/types.ts`, `src/pi/context.ts`, `src/pi/runtime.ts`, `src/pi/extension.ts`, `src/pi/register-tools.ts`, `src/pi/register-commands.ts`, `src/pi/lifecycle.ts` — compose the service, expose commands, block mutations while leased, and propagate cancellation.
- `src/sakura/runtime/system-prompt.ts` — describe fixed roles and delegation constraints to the main Agent.
- `README.md`, `docs/architecture/sakura-architecture.md` — document configuration, commands, limits and ownership boundary.

### New tests

- `test/multi-agent-validation.test.ts`
- `test/multi-agent-config.test.ts`
- `test/multi-agent-selection.test.ts`
- `test/multi-agent-normalize.test.ts`
- `test/multi-agent-lease.test.ts`
- `test/multi-agent-scheduler.test.ts`
- `test/multi-agent-coordinator.test.ts`
- `test/multi-agent-session.test.ts`
- `test/multi-agent-tool.test.ts`
- `test/multi-agent-commands.test.ts`
- `test/multi-agent-lifecycle.test.ts`
- `test/multi-agent-render.test.ts`
- `test/multi-agent-integration.test.ts`

## Task 1: Define the bounded domain contract and validate task graphs

**Files:**

- Create: `src/sakura/features/multi-agent/types.ts`
- Create: `src/sakura/features/multi-agent/validation.ts`
- Create: `src/sakura/features/multi-agent/index.ts`
- Test: `test/multi-agent-validation.test.ts`

- [ ] **Step 1: Write failing graph and phase-gate tests**

Create `test/multi-agent-validation.test.ts` with table-driven cases for duplicate IDs, unknown dependencies, cycles, more than six tasks, Planner before requirements confirmation, Reviewer without a Diff snapshot, and a valid two-Scout-to-Planner graph:

```ts
import assert from "node:assert/strict";
import test from "node:test";
import { validateSubagentBatch } from "../src/sakura/features/multi-agent/validation.js";

const scout = (id: string, dependsOn: string[] = []) => ({ id, role: "scout" as const, task: `inspect ${id}`, dependsOn });

test("rejects invalid DAGs before acquiring a lease", () => {
  assert.throws(() => validateSubagentBatch({ tasks: [scout("a"), scout("a")] }, { stage: "intake", hasDiff: false, cancelled: false }), /unique/i);
  assert.throws(() => validateSubagentBatch({ tasks: [scout("a", ["missing"])] }, { stage: "intake", hasDiff: false, cancelled: false }), /unknown dependency/i);
  assert.throws(() => validateSubagentBatch({ tasks: [scout("a", ["b"]), scout("b", ["a"])] }, { stage: "intake", hasDiff: false, cancelled: false }), /cycle/i);
  assert.throws(() => validateSubagentBatch({ tasks: Array.from({ length: 7 }, (_, index) => scout(`s${index}`)) }, { stage: "intake", hasDiff: false, cancelled: false }), /six/i);
});

test("enforces role phase gates", () => {
  assert.throws(() => validateSubagentBatch({ tasks: [{ id: "p", role: "planner", task: "plan", dependsOn: [] }] }, { stage: "awaiting_requirements_confirmation", hasDiff: false, cancelled: false }), /confirmed/i);
  assert.throws(() => validateSubagentBatch({ tasks: [{ id: "r", role: "reviewer", task: "review", dependsOn: [] }] }, { stage: "implementing", hasDiff: false, cancelled: false }), /diff/i);
  assert.doesNotThrow(() => validateSubagentBatch({ tasks: [scout("s1"), scout("s2"), { id: "p", role: "planner", task: "plan", dependsOn: ["s1", "s2"] }] }, { stage: "implementing", hasDiff: false, cancelled: false }));
});
```

- [ ] **Step 2: Run the test and confirm the missing-module failure**

Run: `node --import tsx --test test/multi-agent-validation.test.ts`

Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `multi-agent/validation.js`.

- [ ] **Step 3: Add the stable domain types**

Create `types.ts` with these exact public unions and interfaces; later tasks must import them rather than redefining lookalikes:

```ts
export type SubagentRole = "scout" | "planner" | "reviewer";
export type SubagentTier = "light" | "standard" | "deep";
export type SubagentThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type SubagentStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "timeout" | "blocked";
export type SubagentBatchStatus = "completed" | "partial" | "failed" | "cancelled";

export interface SubagentTask {
  id: string;
  role: SubagentRole;
  task: string;
  dependsOn: string[];
  scope?: { paths?: string[]; requirementIds?: string[]; planStepId?: string };
  suggestedTier?: SubagentTier;
}

export interface SubagentBatchRequest { tasks: SubagentTask[] }
export interface SubagentGateContext { stage: "intake" | "awaiting_requirements_confirmation" | "implementing" | "blocked" | "completed"; hasDiff: boolean; cancelled: boolean }
export interface ModelSelection { tier: SubagentTier; model: string; thinking: SubagentThinkingLevel; reason: string }
export interface SubagentUsage { turns: number; tokens: number; elapsedMs: number }
export interface SubagentEvidence { file: string; symbol?: string; reason: string }

export interface SubagentResult {
  taskId: string;
  role: SubagentRole;
  status: Exclude<SubagentStatus, "queued" | "running">;
  summary: string;
  evidence: SubagentEvidence[];
  risks: string[];
  recommendations: string[];
  usage: SubagentUsage;
  selection: ModelSelection;
  truncated?: true;
}

export type SubagentEvent =
  | { type: "queued"; taskId: string }
  | { type: "started"; taskId: string; selection: ModelSelection }
  | { type: "progress"; taskId: string; summary: string; usage: SubagentUsage }
  | { type: "completed"; taskId: string; result: SubagentResult }
  | { type: "failed"; taskId: string; reason: string }
  | { type: "blocked"; taskId: string; dependencyIds: string[] };

export interface SubagentBatchResult {
  batchId: string;
  status: SubagentBatchStatus;
  results: SubagentResult[];
}
```

- [ ] **Step 4: Implement pure validation with no I/O**

Create `validation.ts`. Normalize omitted `dependsOn` to `[]`, reject unknown keys/roles, enforce 1–6 tasks, run Kahn's algorithm to reject cycles, and gate roles as follows:

```ts
import type { SubagentBatchRequest, SubagentGateContext, SubagentTask } from "./types.js";

const ROLES = new Set(["scout", "planner", "reviewer"]);

export function validateSubagentBatch(request: SubagentBatchRequest, gate: SubagentGateContext): SubagentTask[] {
  if (!Array.isArray(request.tasks) || request.tasks.length < 1 || request.tasks.length > 6) throw new Error("A subagent batch must contain one to six tasks");
  const tasks = request.tasks.map((task) => ({ ...task, id: task.id.trim(), task: task.task.trim(), dependsOn: [...(task.dependsOn ?? [])] }));
  const ids = new Set<string>();
  for (const task of tasks) {
    if (!task.id || !task.task || !ROLES.has(task.role)) throw new Error("Subagent id, role, and task are required");
    if (ids.has(task.id)) throw new Error(`Subagent task id must be unique: ${task.id}`);
    ids.add(task.id);
    if (gate.cancelled || gate.stage === "completed" || gate.stage === "blocked") throw new Error("Inactive or blocked tasks cannot start subagents");
    if (task.role === "planner" && gate.stage !== "implementing") throw new Error("Planner requires confirmed requirements");
    if (task.role === "reviewer" && (gate.stage !== "implementing" || !gate.hasDiff)) throw new Error("Reviewer requires an immutable Diff snapshot");
  }
  for (const task of tasks) for (const dependency of task.dependsOn) if (!ids.has(dependency)) throw new Error(`Unknown dependency: ${dependency}`);
  const remaining = new Map(tasks.map((task) => [task.id, task.dependsOn.length]));
  const ready = tasks.filter((task) => task.dependsOn.length === 0).map((task) => task.id);
  for (let index = 0; index < ready.length; index += 1) {
    const completed = ready[index]!;
    for (const task of tasks) if (task.dependsOn.includes(completed)) {
      const next = (remaining.get(task.id) ?? 0) - 1;
      remaining.set(task.id, next);
      if (next === 0) ready.push(task.id);
    }
  }
  if (ready.length !== tasks.length) throw new Error("Subagent dependency graph contains a cycle");
  return tasks;
}
```

Export `types.ts` and `validation.ts` from `index.ts`.

- [ ] **Step 5: Run the focused test and typecheck**

Run: `node --import tsx --test test/multi-agent-validation.test.ts && pnpm check`

Expected: test PASS and TypeScript exits 0.

- [ ] **Step 6: Commit only Task 1 files**

```bash
git add src/sakura/features/multi-agent/types.ts src/sakura/features/multi-agent/validation.ts src/sakura/features/multi-agent/index.ts test/multi-agent-validation.test.ts
git commit -m "feat: define multi-agent task graph"
```

## Task 2: Load strict configuration and select model difficulty deterministically

**Files:**

- Create: `src/sakura/features/multi-agent/config.ts`
- Create: `src/sakura/features/multi-agent/selection.ts`
- Test: `test/multi-agent-config.test.ts`
- Test: `test/multi-agent-selection.test.ts`

- [ ] **Step 1: Write failing configuration tests**

Test missing-file defaults, malformed JSON fallback with a visible error, permissions `0600`, concurrency/task caps, and rejection of configured limits above hard caps. Use `mkdtemp`, inject an agent directory, and assert the path is `<agentDir>/multi-agent.json`.

The expected defaults are:

```ts
{
  version: 1,
  enabled: true,
  limits: { concurrency: 3, maxTasks: 6, batchTimeoutMs: 300_000 },
  roles: {
    scout: { defaultTier: "light", tiers: {} },
    planner: { defaultTier: "standard", tiers: {} },
    reviewer: { defaultTier: "standard", tiers: {} },
  },
}
```

- [ ] **Step 2: Write failing selection-priority tests**

In `test/multi-agent-selection.test.ts`, use model summaries `parent/model`, `fast/model`, and `deep/model`. Assert:

```ts
assert.equal(classifyDifficulty({ files: 1, modules: 1, ambiguity: false, crossLayer: false, highRisk: false, diffLines: 0, evidenceDepth: 1 }), "light");
assert.equal(classifyDifficulty({ files: 8, modules: 4, ambiguity: true, crossLayer: true, highRisk: true, diffLines: 500, evidenceDepth: 3 }), "deep");
assert.equal(selectSubagentModel(inputWithUserOverride).reason, "user override");
assert.equal(selectSubagentModel(inputWithForcedRoleTier).reason, "role policy");
assert.equal(selectSubagentModel(inputWithAutomaticTier).reason, "automatic difficulty");
assert.equal(selectSubagentModel(inputWithMissingTier).model, "parent/model");
assert.throws(() => selectSubagentModel(inputWithInvalidConfiguredModel), /not available/i);
```

- [ ] **Step 3: Run both tests and verify they fail**

Run: `node --import tsx --test test/multi-agent-config.test.ts test/multi-agent-selection.test.ts`

Expected: FAIL because `config.ts` and `selection.ts` do not exist.

- [ ] **Step 4: Implement configuration normalization and persistence**

Define `MultiAgentConfig`, `RoleConfig`, `TierConfig`, `MultiAgentLimits`, `defaultMultiAgentConfig()`, `normalizeMultiAgentConfig(value)`, `loadMultiAgentConfig(agentDir)`, and `saveMultiAgentConfig(agentDir, config)`. `TierConfig.thinking` uses `SubagentThinkingLevel`, so arbitrary strings are rejected before runtime. Use atomic `writeFile(temp) -> chmod(0600) -> rename` and `mkdir(0700)`. Unknown fields are discarded; out-of-range values produce a load error and defaults rather than being clamped silently.

Use these hard caps in one exported constant:

```ts
export const MULTI_AGENT_HARD_LIMITS = {
  concurrency: 3,
  maxTasks: 6,
  batchTimeoutMs: 300_000,
  resultBytes: 16 * 1024,
  batchResultBytes: 48 * 1024,
  tiers: {
    light: { turns: 4, timeoutMs: 60_000, tokens: 32_000 },
    standard: { turns: 8, timeoutMs: 120_000, tokens: 96_000 },
    deep: { turns: 12, timeoutMs: 240_000, tokens: 192_000 },
  },
} as const;
```

Add a small `MultiAgentConfigController` whose `getConfig()`, `getError()`, `setEnabled()`, `setTier()`, and `clearTier()` methods all operate on the latest normalized config. Commands and automatic tool execution must share this controller so a command change takes effect without restarting Sakura.

- [ ] **Step 5: Implement deterministic selection**

Define `DifficultyFeatures`, `AvailableSubagentModel`, and `SelectionInput`. Score one point for `files > 3`, `modules > 2`, ambiguity, cross-layer scope, `diffLines > 200`, and `evidenceDepth > 1`; high-risk contributes two points. Scores 0–1 are Light, 2–4 Standard, and 5+ Deep.

Resolve the tier in this exact order:

```ts
const tier = input.userOverride?.tier
  ?? input.forcedRoleTier
  ?? classifyDifficulty(input.features)
  ?? input.roleConfig.defaultTier;
```

Then resolve `{model, thinking}` from the selected tier. An absent tier config inherits the parent model/thinking; an explicit unavailable model throws. Return the reason string associated with the first winning source.

- [ ] **Step 6: Run focused tests and typecheck**

Run: `node --import tsx --test test/multi-agent-config.test.ts test/multi-agent-selection.test.ts && pnpm check`

Expected: all tests PASS and TypeScript exits 0.

- [ ] **Step 7: Commit Task 2**

```bash
git add src/sakura/features/multi-agent/config.ts src/sakura/features/multi-agent/selection.ts test/multi-agent-config.test.ts test/multi-agent-selection.test.ts
git commit -m "feat: configure multi-agent model selection"
```

## Task 3: Normalize child results and enforce the read-only data boundary

**Files:**

- Create: `src/sakura/features/multi-agent/normalize.ts`
- Create: `src/sakura/features/multi-agent/prompts.ts`
- Test: `test/multi-agent-normalize.test.ts`

- [ ] **Step 1: Write failing result-boundary tests**

Cover valid JSON, invalid schema, absolute in-workspace paths becoming relative, `../` escape, symlink escape, secrets in text, 16 KiB truncation, and a batch over 48 KiB. Also assert the Task Envelope includes only `priorResults` and never accepts a message-history field.

Use this representative assertion:

```ts
const result = await normalizeSubagentResult({
  rawText: JSON.stringify({ summary: "API_KEY=secret-123", evidence: [{ file: absoluteFile, reason: "entry" }], risks: [], recommendations: [] }),
  task,
  selection,
  usage,
  workspace,
});
assert.equal(result.evidence[0]?.file, "src/a.ts");
assert.doesNotMatch(result.summary, /secret-123/);
await assert.rejects(normalizeSubagentResult({ ...input, rawText: escapeJson }), /workspace/i);
```

- [ ] **Step 2: Run and confirm missing-module failure**

Run: `node --import tsx --test test/multi-agent-normalize.test.ts`

Expected: FAIL with `ERR_MODULE_NOT_FOUND`.

- [ ] **Step 3: Implement fixed role prompts and Task Envelope formatting**

`prompts.ts` must export `ROLE_PROMPTS` and `formatTaskEnvelope()`. Each prompt explicitly says: read-only, no shell, no persistence, no delegation, no approval authority, output exactly one JSON object. `formatTaskEnvelope()` serializes only:

```ts
{
  role: task.role,
  task: task.task,
  scope: task.scope ?? {},
  priorResults,
  outputSchema: {
    summary: "string",
    evidence: [{ file: "workspace-relative path", symbol: "optional string", reason: "string" }],
    risks: ["string"],
    recommendations: ["string"],
  },
  limits,
}
```

- [ ] **Step 4: Implement strict result normalization**

Parse the final fenced or unfenced JSON object; require `summary`, `evidence`, `risks`, and `recommendations`; ignore unknown keys. Resolve every evidence path with `realpath`, confirm it remains under the canonical workspace, and return a slash-separated workspace-relative path. Reuse `sanitizeText` and add secret-pattern redaction for API keys, bearer tokens, passwords, and private-key blocks.

Measure caps with `Buffer.byteLength(JSON.stringify(value), "utf8")`. Truncate list entries and string tails deterministically, set `truncated: true`, and never cut the final JSON at an arbitrary byte boundary. Export `normalizeBatchResult(results)` to enforce 48 KiB by dropping the tail of `recommendations`, then `risks`, then `evidence` while preserving every task's status and summary.

- [ ] **Step 5: Run focused tests and typecheck**

Run: `node --import tsx --test test/multi-agent-normalize.test.ts && pnpm check`

Expected: PASS.

- [ ] **Step 6: Commit Task 3**

```bash
git add src/sakura/features/multi-agent/normalize.ts src/sakura/features/multi-agent/prompts.ts test/multi-agent-normalize.test.ts
git commit -m "feat: normalize subagent results"
```

## Task 4: Add a durable, fail-closed multi-agent mutation lease

**Files:**

- Modify: `src/sakura/workflow/types.ts`
- Modify: `src/sakura/workflow/state/schema.ts`
- Modify: `src/sakura/workflow/coordinator.ts`
- Test: `test/multi-agent-lease.test.ts`
- Test: `test/task-store.test.ts`
- Test: `test/coordinator.test.ts`

- [ ] **Step 1: Write failing lease lifecycle tests**

Create a coordinator with a temporary TaskStore and assert:

1. `acquireMultiAgentLease()` persists before it returns.
2. `canMutate()` and `canUpdatePlan()` are false while leased.
3. acquiring a second lease fails.
4. releasing the matching lease restores the prior gate.
5. a failing release save leaves the persisted lease and mutations blocked.
6. `markMultiAgentLeaseStale()` converts an active lease after restart.
7. only `recoverMultiAgentLease(batchId)` clears a stale lease; it refuses active or mismatched leases.

Use a `FailingTaskStore` matching the existing coordinator tests rather than mocks.

- [ ] **Step 2: Run the lease test and verify missing methods**

Run: `node --import tsx --test test/multi-agent-lease.test.ts`

Expected: FAIL because the coordinator has no multi-agent lease methods.

- [ ] **Step 3: Extend the persisted TaskState contract**

Add this type to `workflow/types.ts` and `multiAgentLease?: MultiAgentLease` to `TaskState`:

```ts
export interface MultiAgentLease {
  version: 1;
  batchId: string;
  ownerId: string;
  taskIds: string[];
  status: "active" | "stale";
  acquiredAt: string;
  staleAt?: string;
}
```

Update `state/schema.ts` allowed keys, sanitizer, and validation. Require unique non-empty task IDs; `staleAt` exists only when status is `stale`; sanitize all strings; preserve backward compatibility when the field is absent.

- [ ] **Step 4: Implement lease methods in TaskCoordinator**

Add serialized methods through the existing `enqueue()` path:

```ts
async acquireMultiAgentLease(batchId: string, ownerId: string, taskIds: string[]): Promise<MultiAgentLease>;
async releaseMultiAgentLease(batchId: string, ownerId: string): Promise<void>;
async markMultiAgentLeaseStale(): Promise<MultiAgentLease | undefined>;
async recoverMultiAgentLease(batchId: string): Promise<void>;
```

`acquire` persists the lease without changing `stage`. `release` deletes it only for a matching active owner. `mark...Stale` persists `status: "stale"` and `staleAt`. `recover` accepts only the matching stale batch ID and deletes it. Add `this.state.multiAgentLease === undefined` to both `canMutate()` and `canUpdatePlan()`.

If any completion persistence fails, keep the in-memory and on-disk lease blocking; do not perform a compensating clear.

- [ ] **Step 5: Run lease, store, and coordinator regression tests**

Run: `node --import tsx --test test/multi-agent-lease.test.ts test/task-store.test.ts test/coordinator.test.ts`

Expected: PASS.

- [ ] **Step 6: Commit Task 4**

```bash
git add src/sakura/workflow/types.ts src/sakura/workflow/state/schema.ts src/sakura/workflow/coordinator.ts test/multi-agent-lease.test.ts test/task-store.test.ts test/coordinator.test.ts
git commit -m "feat: persist multi-agent mutation lease"
```

## Task 5: Execute dependency graphs with bounded concurrency, budgets, and cancellation

**Files:**

- Create: `src/sakura/features/multi-agent/scheduler.ts`
- Test: `test/multi-agent-scheduler.test.ts`

- [ ] **Step 1: Write scheduler tests with a fake runner**

Implement a deferred fake runner that records starts and exposes resolvers. Test:

- no more than three tasks start concurrently;
- Planner starts only after both dependent Scouts complete;
- one Scout failure blocks its dependents but not an independent Scout;
- abort marks queued tasks cancelled and calls abort on running tasks;
- per-task timeout produces `timeout`;
- turn/token limits are checked after each progress event, with tokens defined as input + output + cacheRead + cacheWrite.

The runner port used by the test is:

```ts
export interface SubagentRunInput {
  task: SubagentTask;
  selection: ModelSelection;
  priorResults: SubagentResult[];
  limits: { turns: number; timeoutMs: number; tokens: number };
  signal: AbortSignal;
  onProgress(update: { summary: string; usage: SubagentUsage }): void;
}
export interface SubagentRunner { run(input: SubagentRunInput): Promise<SubagentResult> }
```

- [ ] **Step 2: Run and verify missing scheduler**

Run: `node --import tsx --test test/multi-agent-scheduler.test.ts`

Expected: FAIL with `ERR_MODULE_NOT_FOUND`.

- [ ] **Step 3: Implement queue-based DAG scheduling**

Create `SubagentScheduler` with constructor `{ concurrency, runner, select, limitsForTier, emit }`. Maintain maps for task state and validated results. Start ready tasks in request order while `running < concurrency`. When a task settles, recompute dependents. Pass only successful direct and transitive dependency results ordered by the original request.

Wrap each runner call in a task AbortController linked to the batch signal and timeout timer. On progress, abort after the first update that exceeds turn or token limits. Always clear timers and remove abort listeners in `finally`. Never reject the whole scheduler for an ordinary child failure; convert it to a `SubagentResult` and continue draining the graph.

- [ ] **Step 4: Run focused tests and typecheck**

Run: `node --import tsx --test test/multi-agent-scheduler.test.ts && pnpm check`

Expected: PASS.

- [ ] **Step 5: Commit Task 5**

```bash
git add src/sakura/features/multi-agent/types.ts src/sakura/features/multi-agent/scheduler.ts test/multi-agent-scheduler.test.ts
git commit -m "feat: schedule bounded subagent graphs"
```

## Task 6: Coordinate leases, traces, aggregation, and active-batch cancellation

**Files:**

- Create: `src/sakura/features/multi-agent/trace.ts`
- Create: `src/sakura/features/multi-agent/coordinator.ts`
- Test: `test/multi-agent-coordinator.test.ts`

- [ ] **Step 1: Write failing coordinator tests**

Use fake lease, scheduler, clock and trace ports. Assert operation order exactly:

```ts
assert.deepEqual(events, [
  "validate",
  "lease:acquire",
  "trace:started",
  "scheduler:run",
  "trace:completed",
  "lease:release",
]);
```

Also assert: validation failure never acquires a lease; lease persistence failure never starts a child; a scheduler throw is normalized and still settles Trace before release; release failure rejects and leaves the lease; `cancelActiveBatch()` aborts and waits for `run()` to settle; a second batch is refused while active.

- [ ] **Step 2: Run and verify missing coordinator**

Run: `node --import tsx --test test/multi-agent-coordinator.test.ts`

Expected: FAIL with `ERR_MODULE_NOT_FOUND`.

- [ ] **Step 3: Implement append-only batch Trace**

Write Trace files beneath `<agentDir>/multi-agent-runs/<workspaceHash>/<batchId>.jsonl`. Every line is `{version:1,batchId,seq,type,timestamp,details}`. Allow only these event types: `batch_started`, `task_queued`, `task_started`, `task_progress`, `task_finished`, `batch_cancelled`, `batch_failed`, `batch_completed`, `lease_acquired`, `lease_released`, `lease_stale`.

Before append, recursively sanitize strings and remove keys matching `/reasoning|messages|api.?key|authorization|password/i`. Persist no raw prompts, raw tool results, environment values, or child histories.

- [ ] **Step 4: Implement MultiAgentCoordinator**

The public surface is:

```ts
export interface MultiAgentRunOptions {
  source: "automatic" | "manual";
  request: SubagentBatchRequest;
  gate: SubagentGateContext;
  diffSnapshot?: string;
  userOverride?: { tier?: SubagentTier; model?: string; thinking?: SubagentThinkingLevel };
  modelContext: {
    parentModel: string;
    parentThinking: SubagentThinkingLevel;
    availableModels: AvailableSubagentModel[];
  };
  signal?: AbortSignal;
  onEvent?: (event: SubagentEvent) => void;
}

export class MultiAgentCoordinator {
  get activeBatchId(): string | undefined;
  run(options: MultiAgentRunOptions): Promise<SubagentBatchResult>;
  cancelActiveBatch(reason: string): Promise<boolean>;
}
```

Generate `batchId` with `randomUUID()` and one process-scoped `ownerId`. Validate before acquiring the lease. Acquire before constructing the scheduler. Store one active AbortController and settle promise. Add a batch timeout using the current config controller's `batchTimeoutMs`; timeout aborts pending/running children and produces the correct partial or failed batch status. In `finally`, write the terminal Trace first, then release the lease; if release fails, surface the error and retain fail-closed state. Apply `normalizeBatchResult` once before returning.

- [ ] **Step 5: Run focused tests and typecheck**

Run: `node --import tsx --test test/multi-agent-coordinator.test.ts && pnpm check`

Expected: PASS.

- [ ] **Step 6: Commit Task 6**

```bash
git add src/sakura/features/multi-agent/trace.ts src/sakura/features/multi-agent/coordinator.ts src/sakura/features/multi-agent/index.ts test/multi-agent-coordinator.test.ts
git commit -m "feat: coordinate traced subagent batches"
```

## Task 7: Create isolated in-process Pi child sessions

**Files:**

- Create: `src/pi/multi-agent-session.ts`
- Test: `test/multi-agent-session.test.ts`

- [ ] **Step 1: Write fake-provider session tests**

Inject `createServices` and `createSession` functions so tests never call a paid Provider. Assert each run:

- uses `SessionManager.inMemory(workspace)`;
- sets the chosen model and thinking level explicitly;
- enables only `read`, `grep`, `find`, `ls`, `inspect_project`, `inspect_symbols`, and optionally `knowledge_search`;
- sets `noExtensions`, `noSkills`, `noPromptTemplates`, `noThemes`, and `noContextFiles` true while adding only the fixed safe inline extension;
- uses the role prompt as system prompt;
- rejects a thinking level that is not returned by the created session's `getAvailableThinkingLevels()` instead of accepting Pi's normal clamp;
- subscribes to events, calls `prompt()`, waits for idle, derives usage, then unsubscribes and disposes;
- aborts the session when the supplied signal aborts;
- never exposes `bash`, `edit`, `write`, workflow tools, memory writes, Git tools, web tools, or `subagents`.

- [ ] **Step 2: Run and verify missing factory**

Run: `node --import tsx --test test/multi-agent-session.test.ts`

Expected: FAIL with `ERR_MODULE_NOT_FOUND`.

- [ ] **Step 3: Implement the fixed safe child extension**

Create an inline extension that registers only `registerProjectTool`, `registerSymbolTool`, and `knowledge_search` when a knowledge store is configured. Do not call `createSakuraExtension`, because that would register mutation, workflow, memory, network, Git, command, and recursive delegation capabilities.

Use `createAgentSessionServices()` with this loader configuration:

```ts
resourceLoaderOptions: {
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
  extensionFactories: [safeReadOnlyExtension],
  systemPromptOverride: () => ROLE_PROMPTS[input.task.role],
  appendSystemPromptOverride: () => [],
}
```

- [ ] **Step 4: Implement the runner lifecycle**

Resolve the selected `provider/model` through `services.modelRuntime.getModel(provider, modelId)` and fail visibly when it is absent. Create the session with `createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(workspace), model, thinkingLevel, tools: allowedTools })`. Before prompting, require `session.getAvailableThinkingLevels().includes(thinkingLevel)`; dispose and throw if the configured level is unsupported instead of relying on Pi's normal clamping. Subscribe before `prompt(formatTaskEnvelope(...))`. Count turns from `turn_end`, emit summaries only from safe message/tool event metadata, and compute token usage from `session.getSessionStats().tokens.total`. Extract only the final assistant text and pass it to `normalizeSubagentResult`.

In `finally`, remove the abort listener, unsubscribe, and call `session.dispose()` exactly once.

- [ ] **Step 5: Run focused tests and typecheck**

Run: `node --import tsx --test test/multi-agent-session.test.ts && pnpm check`

Expected: PASS.

- [ ] **Step 6: Commit Task 7**

```bash
git add src/pi/multi-agent-session.ts test/multi-agent-session.test.ts
git commit -m "feat: run isolated Pi subagent sessions"
```

## Task 8: Forward partial updates and inject custom rendering at the Pi boundary

**Files:**

- Modify: `src/sakura/core/ports/tool.ts`
- Modify: `src/pi/tool-adapter.ts`
- Modify: `test/tool-port.test.ts`
- Test: `test/multi-agent-render.test.ts`
- Create: `src/pi/multi-agent-render.ts`

- [ ] **Step 1: Add failing adapter tests**

Register a probe tool whose `execute` calls `context.update(partial)`. Construct the Pi adapter with a renderer map for that tool name. Assert the Pi definition receives both injected renderers and the Pi `onUpdate` callback receives the partial result unchanged. Extend the existing `test/tool-port.test.ts` harness instead of creating a second generic adapter test.

- [ ] **Step 2: Add failing renderer snapshot tests**

Test collapsed running, expanded running, completed, partial, failed, cancelled, timeout and truncated details. Assert the collapsed result has one line per task and includes role, status, elapsed, token usage, tier, model and thinking. Assert expanded output includes selection reason, evidence, risks and errors.

- [ ] **Step 3: Run tests and verify failures**

Run: `node --import tsx --test test/tool-port.test.ts test/multi-agent-render.test.ts`

Expected: FAIL because the port has no update/render fields and renderer does not exist.

- [ ] **Step 4: Extend only the progress port in the domain**

Add only this method to `SakuraToolExecutionContext`:

```ts
export interface SakuraToolExecutionContext {
  readonly signal?: AbortSignal;
  readonly ui: SakuraToolUiPort;
  readonly embeddings: SakuraToolEmbeddingPort;
  update<TDetails>(partial: SakuraToolResult<TDetails>): void;
}
```

Do not add Pi theme, component, or renderer types to the domain port.

- [ ] **Step 5: Adapt Pi callbacks and inject Pi renderers by tool name**

Rename `_onUpdate` to `onUpdate` and implement `context.update` as `onUpdate?.(partial)`. Extend `PiToolAdapterOptions` with `renderers?: Record<string, Pick<ToolDefinition<any, any>, "renderCall" | "renderResult">>`, then spread only `options.renderers?.[definition.name]` into the Pi `ToolDefinition`. Leave tools without a registered renderer unchanged.

`multi-agent-render.ts` exports the Pi-native `renderCall` and `renderResult` callbacks using Pi theme colors, `Text`, `Container`, `Spacer`, and Markdown. Keep state in tool `details`; never parse terminal escape sequences back into the domain. This preserves the ownership rule: Sakura supplies the state and row content, while Pi supplies rendering infrastructure.

- [ ] **Step 6: Run tests and typecheck**

Run: `node --import tsx --test test/tool-port.test.ts test/multi-agent-render.test.ts && pnpm check`

Expected: PASS.

- [ ] **Step 7: Commit Task 8**

```bash
git add src/sakura/core/ports/tool.ts src/pi/tool-adapter.ts src/pi/multi-agent-render.ts test/tool-port.test.ts test/multi-agent-render.test.ts
git commit -m "feat: stream and render Sakura tool progress"
```

## Task 9: Register the automatic `subagents` tool and compose the runtime service

**Files:**

- Create: `src/sakura/features/multi-agent/tool.ts`
- Modify: `src/pi/types.ts`
- Modify: `src/pi/context.ts`
- Modify: `src/pi/runtime.ts`
- Modify: `src/pi/extension.ts`
- Modify: `src/pi/register-tools.ts`
- Test: `test/multi-agent-tool.test.ts`
- Test: `test/runtime.test.ts`

- [ ] **Step 1: Write failing tool tests**

Use the Pi tool harness and a fake coordinator. Assert the registered tool is named `subagents`, has `executionMode: "sequential"`, validates the TypeBox task schema, passes the parent AbortSignal, publishes every event through `context.update`, and returns one aggregated Tool Result with structured details.

Also assert `createSakuraRuntime()` includes `subagents` in `ACTIVE_TOOLS` and injects a single coordinator instance into both commands and tools.

- [ ] **Step 2: Run the tests and verify failures**

Run: `node --import tsx --test test/multi-agent-tool.test.ts test/runtime.test.ts`

Expected: FAIL because `subagents` is not registered.

- [ ] **Step 3: Implement the host-neutral tool**

Use TypeBox parameters:

```ts
const taskSchema = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 100 }),
  role: Type.Union([Type.Literal("scout"), Type.Literal("planner"), Type.Literal("reviewer")]),
  task: Type.String({ minLength: 1, maxLength: 8_000 }),
  dependsOn: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 100 }), { maxItems: 6 })),
  scope: Type.Optional(Type.Object({
    paths: Type.Optional(Type.Array(Type.String(), { maxItems: 50 })),
    requirementIds: Type.Optional(Type.Array(Type.String(), { maxItems: 50 })),
    planStepId: Type.Optional(Type.String()),
  })),
  suggestedTier: Type.Optional(Type.Union([Type.Literal("light"), Type.Literal("standard"), Type.Literal("deep")])),
}, { additionalProperties: false });
```

The execute function derives the gate from the current TaskCoordinator snapshot and active Trace cancellation state, creates the immutable Diff snapshot before calling Reviewer, maps `ctx.modelRegistry.getAvailable()` plus the current model/thinking into `modelContext`, forwards events as partial `details`, and returns the normalized final batch. It does not import Pi renderer code.

- [ ] **Step 4: Compose the service in the Pi runtime**

Load `multi-agent.json` after the Sakura agent directory exists. Create `MultiAgentTraceStore`, the Pi child runner, and `MultiAgentCoordinator` once per runtime. Add it to `SakuraPiExtensionOptions` and context. Add `subagents` to `ACTIVE_TOOLS`, register it after project/session knowledge tools and before mutation/workflow tools, and preserve `noExtensions: true` for external extensions. In `registerSakuraTools`, construct `createPiToolRegistry` with `{ renderers: { subagents: createMultiAgentRenderer() } }` so the renderer stays entirely within `src/pi/`.

On runtime startup, call `TaskCoordinator.markMultiAgentLeaseStale()` before exposing mutation tools. Do not auto-clear a persisted active lease.

- [ ] **Step 5: Run focused tests and typecheck**

Run: `node --import tsx --test test/multi-agent-tool.test.ts test/runtime.test.ts && pnpm check`

Expected: PASS.

- [ ] **Step 6: Commit Task 9**

```bash
git add src/sakura/features/multi-agent/tool.ts src/pi/types.ts src/pi/context.ts src/pi/runtime.ts src/pi/extension.ts src/pi/register-tools.ts test/multi-agent-tool.test.ts test/runtime.test.ts
git commit -m "feat: register automatic subagent delegation"
```

## Task 10: Add manual commands, configuration commands, and next-turn delivery

**Files:**

- Create: `src/pi/multi-agent-commands.ts`
- Modify: `src/pi/register-commands.ts`
- Modify: `src/pi/types.ts`
- Test: `test/multi-agent-commands.test.ts`

- [ ] **Step 1: Write command parser and handler tests**

Cover:

- `/subagent scout inspect runtime`;
- optional `--tier`, `--model`, and `--thinking` overrides;
- unknown role/flag and missing task errors;
- `/sakura-agents status|on|off|set|clear`;
- configured invalid models produce visible errors;
- manual completion uses `pi.sendMessage({customType:"sakura-subagent-result", ...}, {deliverAs:"nextTurn", triggerTurn:false})`;
- manual execution does not call `sendUserMessage` and therefore does not start a main turn;
- `off` cancels and settles an active batch before persisting disabled state.

- [ ] **Step 2: Run and verify missing commands**

Run: `node --import tsx --test test/multi-agent-commands.test.ts`

Expected: FAIL with missing command registrations.

- [ ] **Step 3: Implement strict shell-like parsing without invoking a shell**

Tokenize quoted arguments locally and require the role first. Recognize `--tier`, `--model`, and `--thinking` plus their following value wherever they appear after the role; preserve all unconsumed tokens in order as the task. A literal `--` stops option parsing so tasks can intentionally mention flag-like text. Map the manual request to a one-task batch with ID `<role>-manual` and source `manual`.

Register one `subagent` command and one `sakura-agents` command. `status` prints enabled state, effective limits, role/tier mappings, config load error, active batch, and stale lease. `set` and `clear` update only `roles[role].tiers[tier]`; `on/off` update only `enabled`.

- [ ] **Step 4: Define the explicit stale-lease recovery operation**

The approved design requires manual recovery but did not assign command syntax. Implement the narrow command `/sakura-agents recover <batchId>`: show the stale batch in `status`, require the exact batch ID, call `TaskCoordinator.recoverMultiAgentLease(batchId)`, and refuse active leases. This is not an automatic recovery and does not replay child work.

- [ ] **Step 5: Run focused tests and typecheck**

Run: `node --import tsx --test test/multi-agent-commands.test.ts && pnpm check`

Expected: PASS.

- [ ] **Step 6: Commit Task 10**

```bash
git add src/pi/multi-agent-commands.ts src/pi/register-commands.ts src/pi/types.ts test/multi-agent-commands.test.ts
git commit -m "feat: add manual subagent commands"
```

## Task 11: Enforce mutation freeze in lifecycle policy and propagate cancellation

**Files:**

- Modify: `src/pi/lifecycle.ts`
- Modify: `src/pi/register-commands.ts`
- Modify: `src/sakura/workflow/policy.ts`
- Test: `test/multi-agent-lifecycle.test.ts`
- Test: `test/policy.test.ts`

- [ ] **Step 1: Write failing lifecycle tests**

With an active lease, assert `edit`, `write`, `bash`, `submit_plan`, `update_plan`, `submit_review`, Git delivery tools, memory writes, and task-state writes are blocked before execution. Assert `read`, `grep`, `find`, `ls`, `inspect_project`, and `subagents` status rendering remain available.

Assert `/sakura-cancel` first calls `multiAgent.cancelActiveBatch("用户取消任务")`, waits for it to settle and release its lease, then cancels/aborts the main Trace. When batch cleanup fails, main cancellation is recorded but mutation remains blocked.

- [ ] **Step 2: Run and verify the current policy leaks workflow mutations**

Run: `node --import tsx --test test/multi-agent-lifecycle.test.ts test/policy.test.ts`

Expected: FAIL because the current lifecycle considers only the workflow stage and Git/Review gates.

- [ ] **Step 3: Add one explicit mutation classification**

Export a single `isSakuraMutationTool(toolName)` from `policy.ts`. Its set includes file/shell mutation, workflow submissions, memory writes, Git mutation/delivery, review submission, and any other state-writing Sakura tool. Reuse it both in `decideToolCall` tests and in lifecycle lease enforcement; do not maintain two lists.

In `tool_call`, after `coordinator.refresh()` and before other policy decisions:

```ts
const lease = context.coordinator.snapshot.multiAgentLease;
if (lease && isSakuraMutationTool(event.toolName)) {
  return { block: true, reason: `Multi-agent batch ${lease.batchId} freezes mutations until all child sessions settle` };
}
```

- [ ] **Step 4: Make cancellation settle in the required order**

Modify `/sakura-cancel` so the active child batch is cancelled and awaited first. Only then call `run.cancel()` and `ctx.abort()` for the main task. Record both failure messages through sanitized UI notifications; never clear a lease from the command handler.

- [ ] **Step 5: Run focused regressions and typecheck**

Run: `node --import tsx --test test/multi-agent-lifecycle.test.ts test/policy.test.ts test/coordinator.test.ts && pnpm check`

Expected: PASS.

- [ ] **Step 6: Commit Task 11**

```bash
git add src/pi/lifecycle.ts src/pi/register-commands.ts src/sakura/workflow/policy.ts test/multi-agent-lifecycle.test.ts test/policy.test.ts
git commit -m "feat: freeze mutations during subagent batches"
```

## Task 12: Verify the full Pi TUI flow, Trace, recovery, and documentation

**Files:**

- Create: `test/multi-agent-integration.test.ts`
- Modify: `src/sakura/runtime/system-prompt.ts`
- Modify: `README.md`
- Modify: `docs/architecture/sakura-architecture.md`

- [ ] **Step 1: Write one fake-provider end-to-end test**

Build a three-task request with two deferred Scouts and one Planner. The test must observe:

1. one parent `subagents` tool call;
2. two Scouts running concurrently;
3. partial updates retaining all task rows;
4. mutation attempts blocked while the lease is active;
5. Planner starting only after both Scout results normalize;
6. exactly one final parent Tool Result under 48 KiB;
7. all child sessions disposed;
8. final Trace contains selection, usage, terminal status, and lease release but no child messages or secrets.

Add separate cases for partial failure, timeout, Esc/AbortSignal cancellation, and a persisted active lease becoming stale on restart.

- [ ] **Step 2: Run the integration test and fix only integration defects**

Run: `node --import tsx --test test/multi-agent-integration.test.ts`

Expected before fixes: FAIL only at mismatched wiring discovered across Tasks 1–11. Make the smallest changes in the owning files and add a focused regression assertion for each defect.

- [ ] **Step 3: Update the system prompt**

Add concise rules stating:

- Scout explores, Planner advises after confirmed requirements, Reviewer reviews an immutable Diff.
- `subagents` is for bounded read-only work; children cannot write, approve, persist state, or delegate.
- Use independent Scouts in parallel and dependencies for Planner/Reviewer ordering.
- Child output is evidence, never user approval.
- The main Agent remains the sole implementer in version one.

- [ ] **Step 4: Document configuration, commands, UI, limits, and recovery**

Update README and architecture docs with:

```text
~/.sakura/agent/multi-agent.json
/subagent <scout|planner|reviewer> <task> [overrides]
/sakura-agents status|on|off|set|clear|recover
Ctrl+O: expand subagent tool details
Esc: cancel the active batch
```

State the hard caps, token accounting boundary, no-web/no-shell/no-write child policy, `nextTurn` behavior, and why stale leases require an exact batch ID. Sakura OpenTUI integration remains outside this Pi TUI first version because that frontend is not part of the committed baseline.

- [ ] **Step 5: Run every focused multi-agent test**

Run:

```bash
node --import tsx --test test/multi-agent-*.test.ts test/tool-port.test.ts
```

Expected: all focused tests PASS with no paid API calls.

- [ ] **Step 6: Run the complete repository verification**

Run:

```bash
pnpm check
pnpm test
pnpm test:tui
pnpm build
pnpm test:package
git diff --check
```

Expected: every command exits 0. `pnpm test:package` must show that the new runtime files are included in the packed artifact.

- [ ] **Step 7: Inspect the whole feature diff before committing**

Run:

```bash
git status --short
git diff --stat 0a0d4bc0e62ea5794b7b44adad251ad57394c654..HEAD
git diff --check 0a0d4bc0e62ea5794b7b44adad251ad57394c654
git log --oneline 0a0d4bc0e62ea5794b7b44adad251ad57394c654..HEAD
```

Expected: only Multi-Agent implementation/tests/docs appear; no `.superpowers/`, unrelated pre-existing files, generated output, secrets, or dependency version changes.

- [ ] **Step 8: Commit the final integration/docs task**

```bash
git add test/multi-agent-integration.test.ts src/sakura/runtime/system-prompt.ts README.md docs/architecture/sakura-architecture.md
git commit -m "docs: describe Sakura multi-agent workflow"
```

- [ ] **Step 9: Stop for delivery authorization**

Report the full verification output, commit list, and whole-diff summary. Do not push, open a PR, merge, or copy commits back to the user's existing dirty worktree without separate explicit authorization.

## Spec coverage checklist

- Fixed Scout/Planner/Reviewer roles and main-only writing: Tasks 1, 7, 11, 12.
- Automatic and manual invocation: Tasks 9 and 10.
- DAG, max six tasks, concurrency three: Tasks 1 and 5.
- Independent temporary sessions and no recursion: Task 7.
- Structured parent/child communication and `priorResults`: Tasks 3, 5, 7.
- Automatic difficulty and configurable model/thinking: Task 2.
- Durable fail-closed mutation freeze and crash recovery: Tasks 4, 6, 10, 11.
- Resource limits, partial failure, timeout and cancellation: Tasks 2, 5, 6, 11.
- Pi TUI partial/collapsed/expanded display: Task 8.
- `nextTurn` manual result delivery: Task 10.
- Trace, sanitization, path safety and byte caps: Tasks 3 and 6.
- Fake-provider acceptance and full regression: Task 12.
- Implementer/worktree-based child writing remains excluded from the product: Task 12 documentation only; no Implementer code is created.
