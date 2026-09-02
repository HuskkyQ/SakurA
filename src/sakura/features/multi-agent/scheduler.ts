import type {
  ModelSelection,
  SubagentEvent,
  SubagentResult,
  SubagentRunner,
  SubagentTier,
  ValidatedSubagentTask,
} from "./types.js";

export interface SubagentSchedulerOptions {
  concurrency: number;
  runner: SubagentRunner;
  diffSnapshot?: string;
  select(task: ValidatedSubagentTask): ModelSelection;
  limitsForTier(tier: SubagentTier): { turns: number; timeoutMs: number; tokens: number };
  emit?: (event: SubagentEvent) => void;
}

type AbortKind = "cancelled" | "timeout" | "budget";

export class SubagentScheduler {
  constructor(private readonly options: SubagentSchedulerOptions) {
    if (!Number.isInteger(options.concurrency) || options.concurrency < 1 || options.concurrency > 3) {
      throw new Error("Subagent concurrency must be between one and three");
    }
  }

  async run(tasks: ValidatedSubagentTask[], signal: AbortSignal): Promise<SubagentResult[]> {
    const pending = new Set(tasks.map((task) => task.id));
    const running = new Map<string, Promise<void>>();
    const results = new Map<string, SubagentResult>();

    for (const task of tasks) this.options.emit?.({ type: "queued", taskId: task.id });

    while (pending.size > 0 || running.size > 0) {
      if (signal.aborted) {
        for (const task of tasks) {
          if (!pending.delete(task.id)) continue;
          results.set(task.id, terminalResult(task, fallbackSelection(task), "cancelled", "Batch cancelled"));
        }
      }

      for (const task of tasks) {
        if (!pending.has(task.id)) continue;
        const failedDependencies = task.dependsOn.filter((id) => {
          const dependency = results.get(id);
          return dependency !== undefined && dependency.status !== "completed";
        });
        if (failedDependencies.length === 0) continue;
        pending.delete(task.id);
        const result = terminalResult(task, fallbackSelection(task), "blocked", `Blocked by: ${failedDependencies.join(", ")}`);
        results.set(task.id, result);
        this.options.emit?.({ type: "blocked", taskId: task.id, dependencyIds: failedDependencies });
      }

      const ready = tasks.filter((task) => pending.has(task.id)
        && task.dependsOn.every((id) => results.get(id)?.status === "completed"));
      while (running.size < this.options.concurrency && ready.length > 0 && !signal.aborted) {
        const task = ready.shift()!;
        pending.delete(task.id);
        const promise = this.runTask(task, tasks, results, signal)
          .then((result) => { results.set(task.id, result); })
          .finally(() => { running.delete(task.id); });
        running.set(task.id, promise);
      }

      if (running.size > 0) {
        await Promise.race(running.values());
        continue;
      }
      if (pending.size > 0) {
        for (const task of tasks) {
          if (!pending.delete(task.id)) continue;
          results.set(task.id, terminalResult(task, fallbackSelection(task), signal.aborted ? "cancelled" : "blocked", "Task could not become ready"));
        }
      }
    }
    return tasks.map((task) => results.get(task.id) ?? terminalResult(task, fallbackSelection(task), "failed", "Missing task result"));
  }

  private async runTask(
    task: ValidatedSubagentTask,
    tasks: ValidatedSubagentTask[],
    results: ReadonlyMap<string, SubagentResult>,
    batchSignal: AbortSignal,
  ): Promise<SubagentResult> {
    const selection = this.options.select(task);
    const limits = this.options.limitsForTier(selection.tier);
    const controller = new AbortController();
    let abortKind: AbortKind | undefined;
    let latestUsage = { turns: 0, tokens: 0, elapsedMs: 0 };
    const abort = (kind: AbortKind, reason: string) => {
      if (controller.signal.aborted) return;
      abortKind = kind;
      controller.abort(new Error(reason));
    };
    const onBatchAbort = () => abort("cancelled", "Batch cancelled");
    if (batchSignal.aborted) onBatchAbort();
    else batchSignal.addEventListener("abort", onBatchAbort, { once: true });
    const timer = setTimeout(() => abort("timeout", "Subagent timed out"), limits.timeoutMs);
    this.options.emit?.({ type: "started", taskId: task.id, selection });

    try {
      const runner = this.options.runner.run({
        task,
        selection,
        priorResults: collectPriorResults(task, tasks, results),
        ...(task.role === "reviewer" && this.options.diffSnapshot !== undefined ? { diffSnapshot: this.options.diffSnapshot } : {}),
        limits,
        signal: controller.signal,
        onProgress: (update) => {
          latestUsage = update.usage;
          this.options.emit?.({ type: "progress", taskId: task.id, ...update });
          if (update.usage.turns > limits.turns || update.usage.tokens > limits.tokens) {
            abort("budget", "Subagent turn or token budget exceeded");
          }
        },
      });
      const result = await runner;
      if (controller.signal.aborted) throw controller.signal.reason;
      return result;
    } catch (error) {
      const status = abortKind === "cancelled" ? "cancelled" : abortKind === "timeout" ? "timeout" : "failed";
      const terminalError = controller.signal.aborted ? controller.signal.reason : error;
      const reason = terminalError instanceof Error ? terminalError.message : String(terminalError);
      this.options.emit?.({ type: "failed", taskId: task.id, reason });
      return terminalResult(task, selection, status, reason, latestUsage);
    } finally {
      clearTimeout(timer);
      batchSignal.removeEventListener("abort", onBatchAbort);
    }
  }
}

function collectPriorResults(
  task: ValidatedSubagentTask,
  tasks: ValidatedSubagentTask[],
  results: ReadonlyMap<string, SubagentResult>,
): SubagentResult[] {
  const ancestors = new Set<string>();
  const visit = (id: string) => {
    if (ancestors.has(id)) return;
    ancestors.add(id);
    const dependency = tasks.find((candidate) => candidate.id === id);
    for (const parent of dependency?.dependsOn ?? []) visit(parent);
  };
  for (const dependency of task.dependsOn) visit(dependency);
  return tasks.flatMap((candidate) => {
    const result = ancestors.has(candidate.id) ? results.get(candidate.id) : undefined;
    return result?.status === "completed" ? [result] : [];
  });
}

function terminalResult(
  task: ValidatedSubagentTask,
  selection: ModelSelection,
  status: SubagentResult["status"],
  summary: string,
  usage = { turns: 0, tokens: 0, elapsedMs: 0 },
): SubagentResult {
  return {
    taskId: task.id,
    role: task.role,
    status,
    summary,
    evidence: [],
    risks: [],
    recommendations: [],
    usage,
    selection,
  };
}

function fallbackSelection(task: ValidatedSubagentTask): ModelSelection {
  return { tier: task.suggestedTier ?? "light", model: "unselected", thinking: "off", reason: "not started" };
}
