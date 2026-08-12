import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

import { sanitizeText } from "../../workflow/state/index.js";
import { MULTI_AGENT_HARD_LIMITS } from "./config.js";
import type {
  ModelSelection,
  SubagentEvidence,
  SubagentResult,
  SubagentUsage,
  ValidatedSubagentTask,
} from "./types.js";

export interface NormalizeSubagentResultInput {
  rawText: string;
  task: ValidatedSubagentTask;
  selection: ModelSelection;
  usage: SubagentUsage;
  workspace: string;
}

export async function normalizeSubagentResult(input: NormalizeSubagentResultInput): Promise<SubagentResult> {
  const parsed = parseResult(input.rawText);
  const evidence: SubagentEvidence[] = [];
  for (const item of parsed.evidence) {
    evidence.push({
      file: await normalizeWorkspacePath(input.workspace, item.file),
      ...(item.symbol === undefined ? {} : { symbol: sanitizeOutput(item.symbol) }),
      reason: sanitizeOutput(item.reason),
    });
  }
  return boundResult({
    taskId: input.task.id,
    role: input.task.role,
    status: "completed",
    summary: sanitizeOutput(parsed.summary),
    evidence,
    risks: parsed.risks.map(sanitizeOutput),
    recommendations: parsed.recommendations.map(sanitizeOutput),
    usage: { ...input.usage },
    selection: { ...input.selection },
  }, MULTI_AGENT_HARD_LIMITS.resultBytes);
}

export function normalizeBatchResults(results: SubagentResult[], maximumBytes = MULTI_AGENT_HARD_LIMITS.batchResultBytes): SubagentResult[] {
  const cloned = structuredClone(results);
  if (byteLength(cloned) <= maximumBytes) return cloned;
  const perResult = Math.floor(maximumBytes / Math.max(1, cloned.length));
  const bounded = cloned.map((result) => boundResult(result, perResult));
  while (byteLength(bounded) > maximumBytes) {
    const candidate = bounded.reduce((longest, result) => result.summary.length > longest.summary.length ? result : longest, bounded[0]!);
    if (candidate.summary.length === 0) break;
    candidate.summary = candidate.summary.slice(0, Math.floor(candidate.summary.length * 0.8));
    candidate.truncated = true;
  }
  return bounded;
}

interface ParsedResult {
  summary: string;
  evidence: Array<{ file: string; symbol?: string; reason: string }>;
  risks: string[];
  recommendations: string[];
}

function parseResult(rawText: string): ParsedResult {
  const trimmed = rawText.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(trimmed)?.[1] ?? trimmed;
  let value: unknown;
  try {
    value = JSON.parse(fenced);
  } catch {
    throw new Error("Subagent result schema is invalid JSON");
  }
  if (!isRecord(value)
    || typeof value.summary !== "string"
    || !Array.isArray(value.evidence)
    || !isStringArray(value.risks)
    || !isStringArray(value.recommendations)) {
    throw new Error("Subagent result schema is invalid");
  }
  const evidence = value.evidence.map((item) => {
    if (!isRecord(item) || typeof item.file !== "string" || typeof item.reason !== "string"
      || (item.symbol !== undefined && typeof item.symbol !== "string")) {
      throw new Error("Subagent result evidence schema is invalid");
    }
    return { file: item.file, reason: item.reason, ...(item.symbol === undefined ? {} : { symbol: item.symbol }) };
  });
  return { summary: value.summary, evidence, risks: value.risks, recommendations: value.recommendations };
}

async function normalizeWorkspacePath(workspace: string, file: string): Promise<string> {
  const root = await realpath(resolve(workspace));
  const candidate = await realpath(isAbsolute(file) ? resolve(file) : resolve(root, file)).catch(() => undefined);
  if (!candidate) throw new Error("Subagent evidence path is unavailable or outside the workspace");
  const path = relative(root, candidate);
  if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) {
    throw new Error("Subagent evidence path must remain inside the workspace");
  }
  return path.split(sep).join("/");
}

function boundResult(source: SubagentResult, maximumBytes: number): SubagentResult {
  const result = structuredClone(source);
  if (byteLength(result) <= maximumBytes) return result;
  result.truncated = true;
  for (const key of ["recommendations", "risks", "evidence"] as const) {
    while (result[key].length > 0 && byteLength(result) > maximumBytes) result[key].pop();
  }
  while (byteLength(result) > maximumBytes && result.summary.length > 0) {
    result.summary = result.summary.slice(0, Math.floor(result.summary.length * 0.8));
  }
  if (byteLength(result) > maximumBytes) throw new Error("Subagent result metadata exceeds its byte limit");
  return result;
}

function sanitizeOutput(value: string): string {
  return sanitizeText(value)
    .replace(/\b(api[_-]?key|token|password)\s*[:=]\s*[^\s,;]+/giu, "$1=[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/giu, "Bearer [REDACTED]")
    .replace(/-----BEGIN [^-]+ PRIVATE KEY-----[\s\S]*?-----END [^-]+ PRIVATE KEY-----/gu, "[REDACTED PRIVATE KEY]");
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
