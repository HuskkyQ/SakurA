import { randomUUID } from "node:crypto";

import type { MultiAgentLease } from "../../workflow/types.js";
import { MULTI_AGENT_HARD_LIMITS, type MultiAgentConfigController } from "./config.js";
import { normalizeBatchResults } from "./normalize.js";
import { SubagentScheduler } from "./scheduler.js";
import { selectSubagentModel, type AvailableSubagentModel, type DifficultyFeatures } from "./selection.js";
import type { MultiAgentBatchTrace, MultiAgentTraceStore, MultiAgentTraceEventType } from "./trace.js";
import type {
  SubagentBatchRequest,
  SubagentBatchResult,
  SubagentEvent,
  SubagentGateContext,
  SubagentResult,
  SubagentRunner,
  SubagentThinkingLevel,
  SubagentTier,
  ValidatedSubagentTask,
} from "./types.js";
import { validateSubagentBatch } from "./validation.js";

export interface MultiAgentLeasePort {
  readonly snapshot: { stage: SubagentGateContext["stage"]; multiAgentLease?: MultiAgentLease };
  acquireMultiAgentLease(batchId: string, ownerId: string, taskIds: string[]): Promise<MultiAgentLease>;
  releaseMultiAgentLease(batchId: string, ownerId: string): Promise<void>;
}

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

export interface MultiAgentCoordinatorOptions {
  workspace: string;
  lease: MultiAgentLeasePort;
  config: MultiAgentConfigController;
  runner: SubagentRunner;
  traceStore: MultiAgentTraceStore;
  ownerId?: string;
  createBatchId?: () => string;
}

export class MultiAgentCoordinator {
  private active: { batchId: string; controller: AbortController; settled: Promise<void> } | undefined;
  private readonly ownerId: string;

  constructor(private readonly options: MultiAgentCoordinatorOptions) {
    this.ownerId = options.ownerId ?? randomUUID();
  }

  get activeBatchId(): string | undefined {
    return this.active?.batchId;
  }

  run(options: MultiAgentRunOptions): Promise<SubagentBatchResult> {
    if (this.active) return Promise.reject(new Error(`Multi-agent batch is already active: ${this.active.batchId}`));
    const batchId = this.options.createBatchId?.() ?? randomUUID();
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort(options.signal?.reason ?? new Error("Batch cancelled"));
    if (options.signal?.aborted) onCallerAbort();
    else options.signal?.addEventListener("abort", onCallerAbort, { once: true });
    const execution = this.execute(batchId, options, controller);
    const settled = execution.then(() => undefined, () => undefined);
    this.active = { batchId, controller, settled };
    return execution.finally(() => {
      options.signal?.removeEventListener("abort", onCallerAbort);
      if (this.active?.batchId === batchId) this.active = undefined;
    });
  }

  async cancelActiveBatch(reason: string): Promise<boolean> {
    const active = this.active;
    if (!active) return false;
    active.controller.abort(new Error(reason));
    await active.settled;
    return true;
  }

  private async execute(batchId: string, options: MultiAgentRunOptions, controller: AbortController): Promise<SubagentBatchResult> {
    const config = this.options.config.getConfig();
    if (!config.enabled) throw new Error("Sakura multi-agent is disabled");
    if (options.request.tasks.length > config.limits.maxTasks) throw new Error(`Subagent batch exceeds configured maxTasks ${config.limits.maxTasks}`);
    const tasks = validateSubagentBatch(options.request, options.gate);
    await this.options.lease.acquireMultiAgentLease(batchId, this.ownerId, tasks.map((task) => task.id));
    let trace: MultiAgentBatchTrace | undefined;
    let terminalType: MultiAgentTraceEventType = "batch_failed";
    let terminalDetails: Record<string, unknown> = {};
    const timer = setTimeout(() => controller.abort(new Error("Multi-agent batch timed out")), config.limits.batchTimeoutMs);
    try {
      trace = await this.options.traceStore.start(this.options.workspace, batchId);
      await trace.record("batch_started", { source: options.source, taskIds: tasks.map((task) => task.id) });
      await trace.record("lease_acquired", { ownerId: this.ownerId });
      const scheduler = new SubagentScheduler({
        concurrency: config.limits.concurrency,
        runner: this.options.runner,
        ...(options.diffSnapshot === undefined ? {} : { diffSnapshot: options.diffSnapshot }),
        select: (task) => selectSubagentModel({
          roleConfig: config.roles[task.role],
          features: difficultyFor(task, options.diffSnapshot),
          ...(task.suggestedTier === undefined ? {} : { forcedRoleTier: task.suggestedTier }),
          ...(options.userOverride === undefined ? {} : { userOverride: options.userOverride }),
          parent: { model: options.modelContext.parentModel, thinking: options.modelContext.parentThinking },
          availableModels: options.modelContext.availableModels,
        }),
        limitsForTier: (tier) => MULTI_AGENT_HARD_LIMITS.tiers[tier],
        emit: (event) => {
          options.onEvent?.(event);
          void trace?.record(traceTypeFor(event), { ...event }).catch(() => undefined);
        },
      });
      // Reserve space for the parent tool wrapper and bounded TUI task rows so
      // the complete Tool Result remains below the public 48 KiB hard cap.
      const results = normalizeBatchResults(
        await scheduler.run(tasks, controller.signal),
        MULTI_AGENT_HARD_LIMITS.batchResultBytes - (8 * 1024),
      );
      const status = batchStatus(results, controller.signal.aborted);
      terminalType = status === "completed" ? "batch_completed" : status === "cancelled" ? "batch_cancelled" : "batch_failed";
      terminalDetails = { status, results: results.map(({ taskId, status: taskStatus, usage, selection }) => ({ taskId, status: taskStatus, usage, selection })) };
      return { batchId, status, results };
    } catch (error) {
      terminalType = controller.signal.aborted ? "batch_cancelled" : "batch_failed";
      terminalDetails = { reason: error instanceof Error ? error.message : String(error) };
      throw error;
    } finally {
      clearTimeout(timer);
      if (trace) await trace.record(terminalType, terminalDetails).catch(() => undefined);
      await this.options.lease.releaseMultiAgentLease(batchId, this.ownerId);
      if (trace) await trace.record("lease_released", {}).catch(() => undefined);
    }
  }
}

function difficultyFor(task: ValidatedSubagentTask, diffSnapshot: string | undefined): DifficultyFeatures {
  const paths = task.scope?.paths ?? [];
  const modules = new Set(paths.map((path) => path.split("/")[0]).filter(Boolean)).size;
  return {
    files: paths.length,
    modules,
    ambiguity: /(?:investigate|unknown|unclear|探索|不确定|分析)/iu.test(task.task),
    crossLayer: modules > 1,
    highRisk: /(?:security|auth|concurr|database|migration|安全|认证|并发|数据库|迁移)/iu.test(task.task),
    diffLines: diffSnapshot?.split("\n").length ?? 0,
    evidenceDepth: task.role === "reviewer" ? 2 : 1,
  };
}

function batchStatus(results: SubagentResult[], aborted: boolean): SubagentBatchResult["status"] {
  if (aborted || results.some((result) => result.status === "cancelled")) return "cancelled";
  if (results.every((result) => result.status === "completed")) return "completed";
  if (results.some((result) => result.status === "completed")) return "partial";
  return "failed";
}

function traceTypeFor(event: SubagentEvent): MultiAgentTraceEventType {
  if (event.type === "queued") return "task_queued";
  if (event.type === "started") return "task_started";
  if (event.type === "progress") return "task_progress";
  return "task_finished";
}
