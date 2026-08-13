import type {
  ModelSelection,
  SubagentBatchResult,
  SubagentBatchStatus,
  SubagentEvidence,
  SubagentEvent,
  SubagentRole,
  SubagentStatus,
  SubagentTask,
  SubagentUsage,
} from "../sakura/features/multi-agent/types.js";
import { sanitizeText } from "../sakura/workflow/state/index.js";

export interface MultiAgentTaskView {
  taskId: string;
  role: SubagentRole;
  task: string;
  dependsOn: string[];
  status: SubagentStatus;
  activity?: string;
  reason?: string;
  selection?: ModelSelection;
  usage?: SubagentUsage;
  summary?: string;
  evidence?: SubagentEvidence[];
  startedAt?: number;
  finishedAt?: number;
}

export interface MultiAgentView {
  batchId?: string;
  status: "running" | SubagentBatchStatus;
  startedAt: number;
  updatedAt: number;
  tasks: MultiAgentTaskView[];
  truncated?: boolean;
}

export interface MultiAgentProgressController {
  onEvent(event: SubagentEvent): void;
  publishNow(): MultiAgentView;
  finish(result: SubagentBatchResult): MultiAgentView;
  fail(reason: string): MultiAgentView;
  snapshot(): MultiAgentView;
  dispose(): void;
}

export function createMultiAgentProgress(
  tasks: readonly SubagentTask[],
  publish: (snapshot: MultiAgentView) => void,
  options: { throttleMs?: number; heartbeatMs?: number; now?: () => number } = {},
): MultiAgentProgressController {
  const throttleMs = options.throttleMs ?? 250;
  const heartbeatMs = options.heartbeatMs ?? 1_000;
  const now = options.now ?? Date.now;
  const startedAt = now();
  const view: MultiAgentView = {
    status: "running",
    startedAt,
    updatedAt: startedAt,
    tasks: tasks.map((task) => ({
      taskId: displayText(task.id, 80),
      role: task.role,
      task: displayText(task.task, 256),
      dependsOn: (task.dependsOn ?? []).map((dependency) => displayText(dependency, 80)),
      status: "queued",
      activity: task.dependsOn?.length ? `等待 ${task.dependsOn.map((dependency) => displayText(dependency, 80)).join(", ")}` : "等待启动",
    })),
  };
  const taskViews = new Map(tasks.map((task, index) => [task.id, view.tasks[index]!]));
  let disposed = false;
  let lastPublishedAt = startedAt - throttleMs;
  let pending: ReturnType<typeof setTimeout> | undefined;

  const snapshot = () => structuredClone(view);
  const flush = () => {
    if (disposed) return snapshot();
    if (pending !== undefined) clearTimeout(pending);
    pending = undefined;
    view.updatedAt = now();
    lastPublishedAt = view.updatedAt;
    const next = snapshot();
    publish(next);
    return next;
  };
  const schedule = (terminal = false) => {
    if (disposed) return;
    const delay = throttleMs - (now() - lastPublishedAt);
    if (terminal || delay <= 0) {
      flush();
      return;
    }
    if (pending === undefined) pending = setTimeout(flush, delay);
  };
  const taskFor = (taskId: string) => taskViews.get(taskId);
  const onEvent = (event: SubagentEvent) => {
    const task = taskFor(event.taskId);
    if (!task || disposed) return;
    if (event.type === "queued") task.status = "queued";
    if (event.type === "started") Object.assign(task, { status: "running", selection: displaySelection(event.selection), startedAt: now(), activity: "正在启动" });
    if (event.type === "progress") Object.assign(task, { status: "running", activity: displayText(event.summary, 512), usage: event.usage });
    if (event.type === "completed") Object.assign(task, {
      status: event.result.status,
      summary: displayText(event.result.summary, 2_048),
      evidence: displayEvidence(event.result.evidence),
      usage: event.result.usage,
      selection: displaySelection(event.result.selection),
      finishedAt: now(),
    });
    if (event.type === "failed") Object.assign(task, { status: "failed", reason: displayText(event.reason, 512), finishedAt: now() });
    if (event.type === "blocked") Object.assign(task, { status: "blocked", reason: `等待失败的依赖：${event.dependencyIds.map((dependency) => displayText(dependency, 80)).join(", ")}`, finishedAt: now() });
    schedule();
  };
  const finish = (result: SubagentBatchResult) => {
    view.batchId = displayText(result.batchId, 120);
    view.status = result.status;
    for (const resultTask of result.results) {
      const task = taskFor(resultTask.taskId);
      if (!task) continue;
      Object.assign(task, {
        status: resultTask.status,
        summary: displayText(resultTask.summary, 2_048),
        evidence: displayEvidence(resultTask.evidence),
        usage: resultTask.usage,
        selection: displaySelection(resultTask.selection),
        finishedAt: now(),
      });
      if (resultTask.truncated) view.truncated = true;
    }
    return flush();
  };
  const fail = (reason: string) => {
    view.status = "failed";
    for (const task of view.tasks) {
      if (["queued", "running"].includes(task.status)) Object.assign(task, { status: "failed", reason: displayText(reason, 512), finishedAt: now() });
    }
    return flush();
  };
  const heartbeat = setInterval(() => schedule(), heartbeatMs);

  return {
    onEvent,
    publishNow: flush,
    finish,
    fail,
    snapshot,
    dispose() {
      if (disposed) return;
      disposed = true;
      clearInterval(heartbeat);
      if (pending !== undefined) clearTimeout(pending);
      pending = undefined;
    },
  };
}

function displaySelection(selection: ModelSelection): ModelSelection {
  return {
    ...selection,
    model: displayText(selection.model, 160),
    reason: displayText(selection.reason, 512),
  };
}

function displayEvidence(evidence: readonly SubagentEvidence[]): SubagentEvidence[] {
  return evidence.map((entry) => ({
    file: displayText(entry.file, 240),
    ...(entry.symbol === undefined ? {} : { symbol: displayText(entry.symbol, 160) }),
    reason: displayText(entry.reason, 512),
  }));
}

function displayText(value: string, maximum: number): string {
  const sanitized = sanitizeText(value)
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "")
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return sanitized.length <= maximum ? sanitized : `${sanitized.slice(0, maximum - 1)}…`;
}
