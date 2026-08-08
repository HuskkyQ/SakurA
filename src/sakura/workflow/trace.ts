import { createHash, randomUUID } from "node:crypto";
import {
  appendFile,
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import type { TaskState, InFlightMutation } from "./types.js";
import { sanitizeText } from "./state/index.js";

export type TraceRunStatus = "running" | "paused" | "failed" | "completed" | "cancelled";

export type TraceEventType =
  | "run_started"
  | "run_resumed"
  | "agent_started"
  | "turn_started"
  | "tool_call_started"
  | "tool_call_blocked"
  | "tool_call_finished"
  | "checkpoint"
  | "agent_end"
  | "run_paused"
  | "run_failed"
  | "run_completed"
  | "run_cancelled";

export type TraceCheckpointPhase = "before_agent_start" | "turn" | "before_tool" | "after_tool" | "settled";

export interface TraceCheckpoint {
  phase: TraceCheckpointPhase;
  stage: TaskState["stage"];
  changedFiles: string[];
  completedSteps: string[];
  pendingSteps: string[];
  inFlightMutation?: InFlightMutation;
  reason?: string;
  updatedAt: string;
}

export interface TraceEvent {
  version: 1;
  runId: string;
  seq: number;
  type: TraceEventType;
  timestamp: string;
  details: Record<string, unknown>;
}

export interface TraceRunSummary {
  version: 1;
  runId: string;
  workspaceHash: string;
  status: TraceRunStatus;
  startedAt: string;
  updatedAt: string;
  eventCount: number;
  lastEventType: TraceEventType;
  prompt?: string;
  failureReason?: string;
  checkpoint?: TraceCheckpoint;
}

const TRACE_VERSION = 1 as const;
const RUN_ID_PATTERN = /^[A-Za-z0-9_-]+$/u;
const SENSITIVE_KEY_PATTERN = /(?:api[_-]?key|authorization|cookie|credential|password|secret|token)/iu;

export class TraceStore {
  readonly root: string;

  constructor(root = join(homedir(), ".sakura", "runs")) {
    this.root = resolve(root);
  }

  pathFor(workspace: string, runId: string): string {
    assertRunId(runId);
    return join(this.workspaceDirectory(workspace), `${runId}.jsonl`);
  }

  async start(workspace: string, prompt?: string): Promise<TraceRun> {
    const resolvedWorkspace = resolve(workspace);
    const runId = randomUUID();
    const now = new Date().toISOString();
    const summary: TraceRunSummary = {
      version: TRACE_VERSION,
      runId,
      workspaceHash: workspaceHash(resolvedWorkspace),
      status: "running",
      startedAt: now,
      updatedAt: now,
      eventCount: 0,
      lastEventType: "run_started",
      ...(prompt === undefined ? {} : { prompt: sanitizeText(prompt) }),
    };
    const run = new TraceRun(this, resolvedWorkspace, summary, 0);
    await run.record("run_started", prompt === undefined ? {} : { prompt });
    return run;
  }

  async load(workspace: string, runId: string): Promise<TraceRun | undefined> {
    assertRunId(runId);
    const resolvedWorkspace = resolve(workspace);
    let summaryText: string;
    try {
      summaryText = await readFile(this.summaryPath(resolvedWorkspace, runId), "utf8");
    } catch (error: unknown) {
      if (isErrnoException(error, "ENOENT")) return undefined;
      throw error;
    }
    let summary = parseSummary(JSON.parse(summaryText), resolvedWorkspace, runId);
    const events = await this.readEvents(resolvedWorkspace, runId);
    let nextSequence = summary.eventCount;
    for (const event of events.filter(({ seq }) => seq > summary.eventCount).sort((left, right) => left.seq - right.seq)) {
      summary = updateSummary(summary, event);
      nextSequence = Math.max(nextSequence, event.seq);
    }
    return new TraceRun(this, resolvedWorkspace, summary, nextSequence);
  }

  async list(workspace: string): Promise<TraceRunSummary[]> {
    const directory = this.workspaceDirectory(workspace);
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error: unknown) {
      if (isErrnoException(error, "ENOENT")) return [];
      throw error;
    }

    const summaries: TraceRunSummary[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".summary.json")) continue;
      try {
        const contents = await readFile(join(directory, entry.name), "utf8");
        const runId = entry.name.slice(0, -".summary.json".length);
        summaries.push(parseSummary(JSON.parse(contents), resolve(workspace), runId));
      } catch {
        // A partially-written or manually removed trace must not hide the other runs.
      }
    }
    return summaries.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async listResumable(workspace: string): Promise<TraceRunSummary[]> {
    const summaries = await this.list(workspace);
    return summaries.filter(({ status }) => status === "running" || status === "paused" || status === "failed");
  }

  async resume(workspace: string, runId: string): Promise<TraceRun | undefined> {
    const run = await this.load(workspace, runId);
    if (!run) return undefined;
    if (run.summary.status === "completed" || run.summary.status === "cancelled") {
      throw new Error("Only an incomplete Sakura run can be resumed");
    }
    await run.record("run_resumed", {});
    return run;
  }

  async readEvents(workspace: string, runId: string): Promise<TraceEvent[]> {
    assertRunId(runId);
    let contents: string;
    try {
      contents = await readFile(this.pathFor(workspace, runId), "utf8");
    } catch (error: unknown) {
      if (isErrnoException(error, "ENOENT")) return [];
      throw error;
    }
    return contents
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => parseEvent(JSON.parse(line), runId));
  }

  private workspaceDirectory(workspace: string): string {
    return join(this.root, workspaceHash(resolve(workspace)));
  }

  private summaryPath(workspace: string, runId: string): string {
    assertRunId(runId);
    return join(this.workspaceDirectory(workspace), `${runId}.summary.json`);
  }

  async writeEvent(run: TraceRun, event: TraceEvent): Promise<void> {
    const directory = this.workspaceDirectory(run.workspace);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(this.root, 0o700).catch(() => undefined);
    await chmod(directory, 0o700).catch(() => undefined);
    await appendFile(this.pathFor(run.workspace, run.summary.runId), `${JSON.stringify(event)}\n`, { mode: 0o600 });
    await chmod(this.pathFor(run.workspace, run.summary.runId), 0o600).catch(() => undefined);
  }

  async writeSummary(run: TraceRun): Promise<void> {
    const directory = this.workspaceDirectory(run.workspace);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const summaryPath = this.summaryPath(run.workspace, run.summary.runId);
    const temporaryPath = `${summaryPath}.${process.pid}.tmp`;
    try {
      await writeFile(temporaryPath, `${JSON.stringify(run.summary)}\n`, { mode: 0o600 });
      await rename(temporaryPath, summaryPath);
      await chmod(summaryPath, 0o600).catch(() => undefined);
    } finally {
      await unlink(temporaryPath).catch(() => undefined);
    }
  }
}

export class TraceRun {
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: TraceStore,
    readonly workspace: string,
    private state: TraceRunSummary,
    private nextSequence: number,
  ) {}

  get summary(): TraceRunSummary {
    return structuredClone(this.state);
  }

  async record(type: TraceEventType, details: Record<string, unknown>): Promise<void> {
    await this.enqueue(async () => {
      const timestamp = new Date().toISOString();
      const sanitizedDetails = sanitizeTraceValue(details) as Record<string, unknown>;
      const event: TraceEvent = {
        version: TRACE_VERSION,
        runId: this.state.runId,
        seq: ++this.nextSequence,
        type,
        timestamp,
        details: sanitizedDetails,
      };
      await this.store.writeEvent(this, event);
      this.state = updateSummary(this.state, event);
      await this.store.writeSummary(this);
    });
  }

  async checkpoint(checkpoint: TraceCheckpoint): Promise<void> {
    await this.record("checkpoint", { checkpoint });
  }

  async pause(reason: string): Promise<void> {
    await this.record("run_paused", { reason });
  }

  async fail(reason: string): Promise<void> {
    await this.record("run_failed", { reason });
  }

  async complete(reason?: string): Promise<void> {
    await this.record("run_completed", reason === undefined ? {} : { reason });
  }

  async cancel(reason?: string): Promise<void> {
    await this.record("run_cancelled", reason === undefined ? {} : { reason });
  }

  async events(): Promise<TraceEvent[]> {
    return this.store.readEvents(this.workspace, this.state.runId);
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }
}

export function createTaskCheckpoint(
  state: Pick<TaskState, "stage" | "changedFiles" | "plan" | "inFlightMutation">,
  phase: TraceCheckpointPhase,
  reason?: string,
): TraceCheckpoint {
  const items = state.plan?.items ?? [];
  return {
    phase,
    stage: state.stage,
    changedFiles: state.changedFiles.map(sanitizeText),
    completedSteps: items.filter((item) => item.status === "completed").map((item) => sanitizeText(item.id)),
    pendingSteps: items.filter((item) => item.status !== "completed").map((item) => sanitizeText(item.id)),
    ...(state.inFlightMutation === undefined ? {} : { inFlightMutation: sanitizeMutation(state.inFlightMutation) }),
    ...(reason === undefined ? {} : { reason: sanitizeText(reason) }),
    updatedAt: new Date().toISOString(),
  };
}

export function renderTraceSummary(summary: TraceRunSummary): string {
  const lines = [
    `runId: ${summary.runId}`,
    `状态：${summary.status}`,
    `事件数：${summary.eventCount}`,
    `开始：${summary.startedAt}`,
    `更新：${summary.updatedAt}`,
    ...(summary.failureReason === undefined ? [] : [`原因：${sanitizeText(summary.failureReason)}`]),
  ];
  if (summary.checkpoint) {
    lines.push(
      `检查点：${summary.checkpoint.phase}`,
      `任务阶段：${summary.checkpoint.stage}`,
      `已完成步骤：${summary.checkpoint.completedSteps.join(", ") || "无"}`,
      `待执行步骤：${summary.checkpoint.pendingSteps.join(", ") || "无"}`,
      `变更文件：${summary.checkpoint.changedFiles.join(", ") || "无"}`,
      ...(summary.checkpoint.inFlightMutation === undefined ? [] : ["存在未确认的修改操作：恢复前必须先检查 Diff"]),
    );
  }
  return lines.join("\n");
}

export function renderTraceEvents(events: readonly TraceEvent[], maxEvents = 40): string {
  return events.slice(-maxEvents).map((event) => {
    const details = JSON.stringify(sanitizeTraceValue(event.details));
    return `${event.seq}. ${event.timestamp} ${event.type}${details === "{}" ? "" : ` ${details}`}`;
  }).join("\n");
}

function updateSummary(summary: TraceRunSummary, event: TraceEvent): TraceRunSummary {
  const next: TraceRunSummary = {
    ...summary,
    updatedAt: event.timestamp,
    eventCount: event.seq,
    lastEventType: event.type,
  };
  if (event.type === "run_started" || event.type === "run_resumed") {
    next.status = "running";
    delete next.failureReason;
  } else if (event.type === "run_paused") {
    next.status = "paused";
    next.failureReason = readReason(event.details);
  } else if (event.type === "run_failed") {
    next.status = "failed";
    next.failureReason = readReason(event.details);
  } else if (event.type === "run_completed") {
    next.status = "completed";
    delete next.failureReason;
  } else if (event.type === "run_cancelled") {
    next.status = "cancelled";
    next.failureReason = readReason(event.details);
  }
  if (event.type === "run_started" && typeof event.details.prompt === "string") {
    next.prompt = sanitizeText(event.details.prompt);
  }
  if (event.type === "checkpoint" && isRecord(event.details.checkpoint)) {
    next.checkpoint = sanitizeCheckpoint(event.details.checkpoint);
  }
  return next;
}

function parseSummary(value: unknown, workspace: string, runId: string): TraceRunSummary {
  const eventCount = isRecord(value) && typeof value.eventCount === "number" ? value.eventCount : undefined;
  if (!isRecord(value)
    || value.version !== TRACE_VERSION
    || value.runId !== runId
    || value.workspaceHash !== workspaceHash(workspace)
    || !isTraceStatus(value.status)
    || typeof value.startedAt !== "string"
    || typeof value.updatedAt !== "string"
    || eventCount === undefined
    || !Number.isSafeInteger(eventCount)
    || eventCount < 1
    || !isTraceEventType(value.lastEventType)) {
    throw new Error("Invalid Sakura trace summary");
  }
  return {
    version: TRACE_VERSION,
    runId,
    workspaceHash: workspaceHash(workspace),
    status: value.status,
    startedAt: sanitizeText(value.startedAt),
    updatedAt: sanitizeText(value.updatedAt),
    eventCount,
    lastEventType: value.lastEventType,
    ...(typeof value.prompt === "string" ? { prompt: sanitizeText(value.prompt) } : {}),
    ...(typeof value.failureReason === "string" ? { failureReason: sanitizeText(value.failureReason) } : {}),
    ...(isRecord(value.checkpoint) ? { checkpoint: sanitizeCheckpoint(value.checkpoint) } : {}),
  };
}

function parseEvent(value: unknown, runId: string): TraceEvent {
  const seq = isRecord(value) && typeof value.seq === "number" ? value.seq : undefined;
  if (!isRecord(value)
    || value.version !== TRACE_VERSION
    || value.runId !== runId
    || seq === undefined
    || !Number.isSafeInteger(seq)
    || seq < 1
    || !isTraceEventType(value.type)
    || typeof value.timestamp !== "string"
    || !isRecord(value.details)) {
    throw new Error("Invalid Sakura trace event");
  }
  return {
    version: TRACE_VERSION,
    runId,
    seq,
    type: value.type,
    timestamp: sanitizeText(value.timestamp),
    details: sanitizeTraceValue(value.details) as Record<string, unknown>,
  };
}

function sanitizeCheckpoint(value: Record<string, unknown>): TraceCheckpoint {
  const phase = value.phase;
  const stage = value.stage;
  const changedFiles = value.changedFiles;
  const completedSteps = value.completedSteps;
  const pendingSteps = value.pendingSteps;
  const updatedAt = value.updatedAt;
  if (!isTraceCheckpointPhase(phase)
    || !isTaskStage(stage)
    || !isStringArray(changedFiles)
    || !isStringArray(completedSteps)
    || !isStringArray(pendingSteps)
    || typeof updatedAt !== "string") {
    throw new Error("Invalid Sakura trace checkpoint");
  }
  return {
    phase,
    stage,
    changedFiles: changedFiles.map(sanitizeText),
    completedSteps: completedSteps.map(sanitizeText),
    pendingSteps: pendingSteps.map(sanitizeText),
    ...(isRecord(value.inFlightMutation) ? { inFlightMutation: sanitizeMutation(value.inFlightMutation) } : {}),
    ...(typeof value.reason === "string" ? { reason: sanitizeText(value.reason) } : {}),
    updatedAt: sanitizeText(updatedAt),
  };
}

function sanitizeMutation(value: InFlightMutation | Record<string, unknown>): InFlightMutation {
  if (value.kind === "bash") return { kind: "bash" };
  if (value.kind === "file" && typeof value.path === "string") return { kind: "file", path: sanitizeText(value.path) };
  throw new Error("Invalid Sakura in-flight mutation checkpoint");
}

function sanitizeTraceValue(value: unknown, key?: string, ancestors = new WeakSet<object>()): unknown {
  if (key !== undefined && SENSITIVE_KEY_PATTERN.test(key)) return "[REDACTED]";
  if (typeof value === "string") return sanitizeText(value);
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value !== "object") return null;
  if (ancestors.has(value)) return null;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map((entry) => sanitizeTraceValue(entry, undefined, ancestors));
    return Object.fromEntries(Object.entries(value).map(([entryKey, entry]) => [entryKey, sanitizeTraceValue(entry, entryKey, ancestors)]));
  } finally {
    ancestors.delete(value);
  }
}

function readReason(details: Record<string, unknown>): string {
  return typeof details.reason === "string" ? sanitizeText(details.reason) : "未提供原因";
}

function workspaceHash(workspace: string): string {
  return createHash("sha256").update(resolve(workspace)).digest("hex");
}

function assertRunId(runId: string): void {
  if (!RUN_ID_PATTERN.test(runId) || runId.length > 128) throw new Error("Invalid Sakura trace run ID");
}

function isTraceStatus(value: unknown): value is TraceRunStatus {
  return value === "running" || value === "paused" || value === "failed" || value === "completed" || value === "cancelled";
}

function isTraceEventType(value: unknown): value is TraceEventType {
  return value === "run_started"
    || value === "run_resumed"
    || value === "agent_started"
    || value === "turn_started"
    || value === "tool_call_started"
    || value === "tool_call_blocked"
    || value === "tool_call_finished"
    || value === "checkpoint"
    || value === "agent_end"
    || value === "run_paused"
    || value === "run_failed"
    || value === "run_completed"
    || value === "run_cancelled";
}

function isTraceCheckpointPhase(value: unknown): value is TraceCheckpointPhase {
  return value === "before_agent_start" || value === "turn" || value === "before_tool" || value === "after_tool" || value === "settled";
}

function isTaskStage(value: unknown): value is TaskState["stage"] {
  return value === "intake"
    || value === "awaiting_requirements_confirmation"
    || value === "implementing"
    || value === "blocked"
    || value === "completed";
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrnoException(error: unknown, code: string): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
