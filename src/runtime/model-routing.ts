import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { Api, Model } from "@earendil-works/pi-ai";

import { findSakuraModel, modelReference } from "./model-config.js";

export const SAKURA_ROUTING_FILE = "routing.json";

export type SakuraTaskKind = "coding" | "review" | "analysis" | "general";
export type SakuraRoutingStrategy = "manual" | "cost" | "quality" | "balanced";

export interface SakuraRoutingConfig {
  version: 1;
  enabled: boolean;
  routes: Partial<Record<SakuraTaskKind, string>>;
  fallbacks: string[];
  strategy?: Exclude<SakuraRoutingStrategy, "manual">;
}

export interface SakuraRoutingLoadResult {
  config: SakuraRoutingConfig;
  error: string | undefined;
}

export interface SakuraModelRoutingController {
  getConfig(): SakuraRoutingConfig;
  getError(): string | undefined;
  setEnabled(enabled: boolean): Promise<void>;
  setRoute(kind: SakuraTaskKind, reference: string | undefined): Promise<void>;
  setFallbacks(references: readonly string[]): Promise<void>;
  setStrategy?(strategy: SakuraRoutingStrategy): Promise<void>;
  selectRoute(
    prompt: string,
    models: readonly Model<Api>[],
    current: Model<Api> | undefined,
  ): Model<Api> | undefined;
  selectFallback(
    current: Model<Api> | undefined,
    models: readonly Model<Api>[],
    attempted: ReadonlySet<string>,
  ): Model<Api> | undefined;
}

const TASK_KINDS: readonly SakuraTaskKind[] = ["coding", "review", "analysis", "general"];

export function defaultSakuraRoutingConfig(): SakuraRoutingConfig {
  return {
    version: 1,
    enabled: false,
    routes: {},
    fallbacks: [],
  };
}

export function normalizeSakuraRoutingConfig(value: unknown): SakuraRoutingConfig {
  if (!isRecord(value) || (value.enabled !== undefined && typeof value.enabled !== "boolean")) {
    return defaultSakuraRoutingConfig();
  }

  const routes: Partial<Record<SakuraTaskKind, string>> = {};
  if (isRecord(value.routes)) {
    for (const kind of TASK_KINDS) {
      const route = value.routes[kind];
      if (typeof route === "string" && route.trim()) routes[kind] = route.trim();
    }
  }

  const fallbacks = Array.isArray(value.fallbacks)
    ? [...new Set(value.fallbacks.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).map((entry) => entry.trim()))]
    : [];
  const strategy = isRoutingStrategy(value.strategy) && value.strategy !== "manual" ? value.strategy : undefined;
  return {
    version: 1,
    enabled: typeof value.enabled === "boolean" ? value.enabled : false,
    routes,
    fallbacks,
    ...(strategy === undefined ? {} : { strategy }),
  };
}

export async function loadSakuraRoutingConfig(agentDir: string): Promise<SakuraRoutingLoadResult> {
  const path = join(resolve(agentDir), SAKURA_ROUTING_FILE);
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    return { config: normalizeSakuraRoutingConfig(parsed), error: undefined };
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return { config: defaultSakuraRoutingConfig(), error: undefined };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { config: defaultSakuraRoutingConfig(), error: `routing.json 读取失败：${message}` };
  }
}

export async function saveSakuraRoutingConfig(agentDir: string, config: SakuraRoutingConfig): Promise<void> {
  const directory = resolve(agentDir);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, SAKURA_ROUTING_FILE);
  await writeFile(path, `${JSON.stringify(normalizeSakuraRoutingConfig(config), null, 2)}\n`, { mode: 0o600 });
  await chmod(path, 0o600).catch(() => undefined);
}

export function createSakuraModelRoutingController(
  agentDir: string,
  initial: SakuraRoutingLoadResult,
): SakuraModelRoutingController {
  let config = normalizeSakuraRoutingConfig(initial.config);
  let error = initial.error;
  const persist = async (next: SakuraRoutingConfig): Promise<void> => {
    await saveSakuraRoutingConfig(agentDir, next);
    config = normalizeSakuraRoutingConfig(next);
    error = undefined;
  };

  return {
    getConfig: () => config,
    getError: () => error,
    setEnabled: async (enabled) => persist({ ...config, enabled }),
    setRoute: async (kind, reference) => {
      const routes = { ...config.routes };
      if (reference?.trim()) routes[kind] = reference.trim();
      else delete routes[kind];
      await persist({ ...config, routes });
    },
    setFallbacks: async (references) => persist({ ...config, fallbacks: [...references] }),
    setStrategy: async (strategy) => {
      if (strategy === "manual") {
        const { strategy: _strategy, ...withoutStrategy } = config;
        await persist(withoutStrategy);
        return;
      }
      await persist({ ...config, strategy });
    },
    selectRoute: (prompt, models, current) => selectSakuraRoute(config, prompt, models, current),
    selectFallback: (current, models, attempted) => selectSakuraFallback(config, current, models, attempted),
  };
}

export function classifySakuraTask(prompt: string): SakuraTaskKind {
  const text = prompt.trim();
  if (/(?:code\s*review|review|审查|评审|代码检查|回归测试|review_changes)/iu.test(text)) return "review";
  if (/(?:bug|修复|实现|修改|开发|编码|重构|代码|功能新增|fix)/iu.test(text)) return "coding";
  if (/(?:分析|理解|阅读|结构树|架构|梳理|解释|需求拆解|项目是什么)/iu.test(text)) return "analysis";
  return "general";
}

export function selectSakuraRoute(
  config: SakuraRoutingConfig,
  prompt: string,
  models: readonly Model<Api>[],
  current: Model<Api> | undefined,
): Model<Api> | undefined {
  if (!config.enabled) return undefined;
  const kind = classifySakuraTask(prompt);
  const reference = config.routes[kind] ?? config.routes.general;
  const selected = reference
    ? findSakuraModel(models, reference)
    : selectStrategyModel(config.strategy, models);
  if (!selected || (current && modelReference(current) === modelReference(selected))) return undefined;
  return selected;
}

export function selectSakuraFallback(
  config: SakuraRoutingConfig,
  current: Model<Api> | undefined,
  models: readonly Model<Api>[],
  attempted: ReadonlySet<string>,
): Model<Api> | undefined {
  for (const reference of config.fallbacks) {
    const selected = findSakuraModel(models, reference);
    if (!selected) continue;
    const identity = modelReference(selected);
    if (attempted.has(identity)) continue;
    if (current && identity === modelReference(current)) continue;
    return selected;
  }
  return undefined;
}

/**
 * Pi already retries transient provider failures. Sakura only falls back for
 * deterministic failures, so a native retry and a Sakura retry do not race.
 */
export function isSakuraFallbackEligibleError(errorMessage: string | undefined): boolean {
  if (!errorMessage?.trim()) return false;
  if (/(?:aborted|cancelled|canceled|context\s*(?:window|length|overflow)|token\s*limit|too\s+large)/iu.test(errorMessage)) {
    return false;
  }
  return !/(?:overloaded|rate.?limit|too\s+many\s+requests|\b429\b|\b5\d\d\b|service.?unavailable|server.?error|internal.?error|network.?error|connection|fetch\s+failed|timed?\s*out|timeout|websocket|socket|upstream|retry)/iu.test(errorMessage);
}

export function selectStrategyModel(
  strategy: SakuraRoutingConfig["strategy"],
  models: readonly Model<Api>[],
): Model<Api> | undefined {
  if (!strategy || models.length === 0) return undefined;
  return [...models].sort((left, right) => compareModels(left, right, strategy))[0];
}

function compareModels(left: Model<Api>, right: Model<Api>, strategy: Exclude<SakuraRoutingStrategy, "manual">): number {
  if (strategy === "cost") {
    return totalModelCost(left) - totalModelCost(right) || modelReference(left).localeCompare(modelReference(right));
  }
  if (strategy === "quality") {
    return qualityScore(right) - qualityScore(left) || modelReference(left).localeCompare(modelReference(right));
  }
  const leftBalanced = qualityScore(left) / (1 + totalModelCost(left));
  const rightBalanced = qualityScore(right) / (1 + totalModelCost(right));
  return rightBalanced - leftBalanced || modelReference(left).localeCompare(modelReference(right));
}

function totalModelCost(model: Model<Api>): number {
  const rates = model.cost;
  return [rates.input, rates.output, rates.cacheRead, rates.cacheWrite]
    .reduce((total, value) => total + (Number.isFinite(value) && value >= 0 ? value : 0), 0);
}

function qualityScore(model: Model<Api>): number {
  return (model.reasoning ? 4 : 0)
    + Math.log10(Math.max(1, model.contextWindow))
    + Math.log10(Math.max(1, model.maxTokens));
}

function isRoutingStrategy(value: unknown): value is SakuraRoutingStrategy {
  return value === "manual" || value === "cost" || value === "quality" || value === "balanced";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
