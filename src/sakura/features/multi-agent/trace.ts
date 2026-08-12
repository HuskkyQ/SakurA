import { createHash } from "node:crypto";
import { appendFile, chmod, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

import { sanitizeText } from "../../workflow/state/index.js";

export type MultiAgentTraceEventType =
  | "batch_started" | "task_queued" | "task_started" | "task_progress" | "task_finished"
  | "batch_cancelled" | "batch_failed" | "batch_completed"
  | "lease_acquired" | "lease_released" | "lease_stale";

export interface MultiAgentBatchTrace {
  readonly batchId: string;
  record(type: MultiAgentTraceEventType, details?: Record<string, unknown>): Promise<void>;
}

export interface MultiAgentTraceStore {
  start(workspace: string, batchId: string): Promise<MultiAgentBatchTrace>;
}

export class JsonlMultiAgentTraceStore implements MultiAgentTraceStore {
  constructor(private readonly agentDir: string) {}

  async start(workspace: string, batchId: string): Promise<MultiAgentBatchTrace> {
    const workspaceHash = createHash("sha256").update(resolve(workspace)).digest("hex").slice(0, 24);
    const directory = join(resolve(this.agentDir), "multi-agent-runs", workspaceHash);
    const file = join(directory, `${safeId(batchId)}.jsonl`);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    let sequence = 0;
    let pending = Promise.resolve();
    return {
      batchId,
      record: async (type, details = {}) => {
        sequence += 1;
        const event = { version: 1, batchId: safeId(batchId), seq: sequence, type, timestamp: new Date().toISOString(), details: sanitizeDetails(details) };
        pending = pending.then(async () => {
          await appendFile(file, `${JSON.stringify(event)}\n`, { encoding: "utf8", mode: 0o600 });
          await chmod(file, 0o600).catch(() => undefined);
        });
        await pending;
      },
    };
  }
}

function sanitizeDetails(value: Record<string, unknown>): Record<string, unknown> {
  const visit = (input: unknown, key = ""): unknown => {
    if (/reasoning|messages|api.?key|authorization|password/iu.test(key)) return "[REDACTED]";
    if (typeof input === "string") return sanitizeText(input);
    if (Array.isArray(input)) return input.slice(0, 100).map((entry) => visit(entry));
    if (input && typeof input === "object") return Object.fromEntries(Object.entries(input).slice(0, 100).map(([entryKey, entry]) => [entryKey, visit(entry, entryKey)]));
    return input;
  };
  return visit(value) as Record<string, unknown>;
}

function safeId(value: string): string {
  const sanitized = sanitizeText(value).replace(/[^A-Za-z0-9._-]/gu, "-").slice(0, 100);
  if (!sanitized) throw new Error("Multi-agent trace ID is invalid");
  return sanitized;
}
