import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { SubagentRole, SubagentThinkingLevel, SubagentTier } from "./types.js";

export const MULTI_AGENT_CONFIG_FILE = "multi-agent.json";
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

export interface MultiAgentLimits {
  concurrency: number;
  maxTasks: number;
  batchTimeoutMs: number;
}

export interface TierConfig {
  model: string;
  thinking: SubagentThinkingLevel;
}

export interface RoleConfig {
  defaultTier: SubagentTier;
  tiers: Partial<Record<SubagentTier, TierConfig>>;
}

export interface MultiAgentConfig {
  version: 1;
  enabled: boolean;
  limits: MultiAgentLimits;
  roles: Record<SubagentRole, RoleConfig>;
}

export interface MultiAgentConfigLoadResult {
  config: MultiAgentConfig;
  error: string | undefined;
}

export interface MultiAgentConfigController {
  getConfig(): MultiAgentConfig;
  getError(): string | undefined;
  setEnabled(enabled: boolean): Promise<void>;
  setTier(role: SubagentRole, tier: SubagentTier, config: TierConfig): Promise<void>;
  clearTier(role: SubagentRole, tier: SubagentTier): Promise<void>;
}

const ROLES: SubagentRole[] = ["scout", "planner", "reviewer"];
const TIERS: SubagentTier[] = ["light", "standard", "deep"];
const THINKING_LEVELS = new Set<SubagentThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export function defaultMultiAgentConfig(): MultiAgentConfig {
  return {
    version: 1,
    enabled: true,
    limits: { concurrency: 3, maxTasks: 6, batchTimeoutMs: 300_000 },
    roles: {
      scout: { defaultTier: "light", tiers: {} },
      planner: { defaultTier: "standard", tiers: {} },
      reviewer: { defaultTier: "standard", tiers: {} },
    },
  };
}

export function normalizeMultiAgentConfig(value: unknown): MultiAgentConfig {
  if (!isRecord(value)) throw new Error("multi-agent configuration must be an object");
  if (value.version !== undefined && value.version !== 1) throw new Error("multi-agent version must be 1");
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") throw new Error("multi-agent enabled must be boolean");
  const defaults = defaultMultiAgentConfig();
  const limits = normalizeLimits(value.limits, defaults.limits);
  const roles = { ...defaults.roles };
  if (value.roles !== undefined && !isRecord(value.roles)) throw new Error("multi-agent roles must be an object");
  const rawRoles = isRecord(value.roles) ? value.roles : {};
  for (const role of ROLES) roles[role] = normalizeRole(rawRoles[role], defaults.roles[role]);
  return { version: 1, enabled: value.enabled ?? defaults.enabled, limits, roles };
}

export async function loadMultiAgentConfig(agentDir: string): Promise<MultiAgentConfigLoadResult> {
  const file = join(resolve(agentDir), MULTI_AGENT_CONFIG_FILE);
  try {
    return { config: normalizeMultiAgentConfig(JSON.parse(await readFile(file, "utf8"))), error: undefined };
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") return { config: defaultMultiAgentConfig(), error: undefined };
    return {
      config: defaultMultiAgentConfig(),
      error: `multi-agent.json 读取失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export async function saveMultiAgentConfig(agentDir: string, config: MultiAgentConfig): Promise<void> {
  const directory = resolve(agentDir);
  const normalized = normalizeMultiAgentConfig(config);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = join(directory, MULTI_AGENT_CONFIG_FILE);
  const temporary = join(directory, `.${MULTI_AGENT_CONFIG_FILE}.${randomUUID()}.tmp`);
  await writeFile(temporary, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await chmod(temporary, 0o600);
  await rename(temporary, target);
  await chmod(target, 0o600);
}

export function createMultiAgentConfigController(
  agentDir: string,
  initial: MultiAgentConfigLoadResult,
): MultiAgentConfigController {
  let config = normalizeMultiAgentConfig(initial.config);
  let error = initial.error;
  const persist = async (next: MultiAgentConfig) => {
    await saveMultiAgentConfig(agentDir, next);
    config = normalizeMultiAgentConfig(next);
    error = undefined;
  };
  return {
    getConfig: () => structuredClone(config),
    getError: () => error,
    setEnabled: async (enabled) => persist({ ...config, enabled }),
    setTier: async (role, tier, tierConfig) => persist({
      ...config,
      roles: {
        ...config.roles,
        [role]: { ...config.roles[role], tiers: { ...config.roles[role].tiers, [tier]: tierConfig } },
      },
    }),
    clearTier: async (role, tier) => {
      const tiers = { ...config.roles[role].tiers };
      delete tiers[tier];
      await persist({ ...config, roles: { ...config.roles, [role]: { ...config.roles[role], tiers } } });
    },
  };
}

function normalizeLimits(value: unknown, defaults: MultiAgentLimits): MultiAgentLimits {
  if (value !== undefined && !isRecord(value)) throw new Error("multi-agent limits must be an object");
  const input = isRecord(value) ? value : {};
  return {
    concurrency: boundedInteger(input.concurrency, defaults.concurrency, 1, MULTI_AGENT_HARD_LIMITS.concurrency, "concurrency"),
    maxTasks: boundedInteger(input.maxTasks, defaults.maxTasks, 1, MULTI_AGENT_HARD_LIMITS.maxTasks, "maxTasks"),
    batchTimeoutMs: boundedInteger(input.batchTimeoutMs, defaults.batchTimeoutMs, 1, MULTI_AGENT_HARD_LIMITS.batchTimeoutMs, "batchTimeoutMs"),
  };
}

function normalizeRole(value: unknown, defaults: RoleConfig): RoleConfig {
  if (value === undefined) return structuredClone(defaults);
  if (!isRecord(value)) throw new Error("multi-agent role configuration must be an object");
  const defaultTier = value.defaultTier === undefined ? defaults.defaultTier : value.defaultTier;
  if (!TIERS.includes(defaultTier as SubagentTier)) throw new Error("multi-agent defaultTier is invalid");
  if (value.tiers !== undefined && !isRecord(value.tiers)) throw new Error("multi-agent tiers must be an object");
  const rawTiers = isRecord(value.tiers) ? value.tiers : {};
  const tiers: Partial<Record<SubagentTier, TierConfig>> = {};
  for (const tier of TIERS) {
    const raw = rawTiers[tier];
    if (raw === undefined) continue;
    if (!isRecord(raw) || typeof raw.model !== "string" || !raw.model.trim() || !THINKING_LEVELS.has(raw.thinking as SubagentThinkingLevel)) {
      throw new Error(`multi-agent ${tier} tier is invalid`);
    }
    tiers[tier] = { model: raw.model.trim(), thinking: raw.thinking as SubagentThinkingLevel };
  }
  return { defaultTier: defaultTier as SubagentTier, tiers };
}

function boundedInteger(value: unknown, fallback: number, minimum: number, maximum: number, label: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw new Error(`multi-agent ${label} must be between ${minimum} and ${maximum}`);
  }
  return value as number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
