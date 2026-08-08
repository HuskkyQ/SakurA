import { access, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { join, resolve } from "node:path";

import { sanitizeText } from "../workflow/state/index.js";

export type SakuraProviderConfigStatus = "missing" | "valid" | "invalid";

export interface SakuraProviderConfigDiagnostic {
  path: string;
  message: string;
}

export interface SakuraProviderSummary {
  id: string;
  name: string;
  baseUrl: string | undefined;
  modelCount: number;
  hasApiKey: boolean;
}

export interface SakuraProviderConfigReport {
  path: string | undefined;
  status: SakuraProviderConfigStatus;
  valid: boolean;
  providerCount: number;
  modelCount: number;
  providers: SakuraProviderSummary[];
  errors: SakuraProviderConfigDiagnostic[];
  warnings: SakuraProviderConfigDiagnostic[];
}

export type SakuraProviderMigrationStatus = "migrated" | "skipped" | "invalid";

export interface SakuraProviderMigrationResult {
  status: SakuraProviderMigrationStatus;
  sourcePath: string;
  destinationPath: string;
  report: SakuraProviderConfigReport;
  message: string;
}

export interface SakuraProviderConfigController {
  inspect(): Promise<SakuraProviderConfigReport>;
  migrate(sourceAgentDir: string): Promise<SakuraProviderMigrationResult>;
}

export function validateSakuraProviderConfig(value: unknown, path?: string): SakuraProviderConfigReport {
  const errors: SakuraProviderConfigDiagnostic[] = [];
  const warnings: SakuraProviderConfigDiagnostic[] = [];
  const providers: SakuraProviderSummary[] = [];
  if (!isRecord(value)) {
    errors.push({ path: "root", message: "配置根节点必须是对象。" });
    return report(path, "invalid", providers, errors, warnings);
  }

  if (!isRecord(value.providers)) {
    errors.push({ path: "providers", message: "providers 必须是对象。" });
    return report(path, "invalid", providers, errors, warnings);
  }

  let modelCount = 0;
  for (const providerId of Object.keys(value.providers).sort(compareCodePoints)) {
    const providerPath = `providers.${providerId}`;
    const provider = value.providers[providerId];
    if (!isRecord(provider)) {
      errors.push({ path: providerPath, message: "Provider 配置必须是对象。" });
      continue;
    }
    checkOptionalString(provider, "name", providerPath, errors);
    checkOptionalString(provider, "api", providerPath, errors);
    checkOptionalString(provider, "apiKey", providerPath, errors);
    if (provider.baseUrl !== undefined) {
      if (typeof provider.baseUrl !== "string" || !provider.baseUrl.trim() || !isSupportedBaseUrl(provider.baseUrl)) {
        errors.push({ path: `${providerPath}.baseUrl`, message: "baseUrl 必须是 http(s) URL，或以 $ENV / !command 形式引用动态值。" });
      }
    }
    if (provider.oauth !== undefined && provider.oauth !== "radius") {
      errors.push({ path: `${providerPath}.oauth`, message: 'oauth 目前只支持 "radius"。' });
    }
    if (provider.authHeader !== undefined && typeof provider.authHeader !== "boolean") {
      errors.push({ path: `${providerPath}.authHeader`, message: "authHeader 必须是布尔值。" });
    }
    checkStringRecord(provider.headers, `${providerPath}.headers`, errors);

    const models = provider.models;
    let providerModelCount = 0;
    if (models !== undefined) {
      if (!Array.isArray(models)) {
        errors.push({ path: `${providerPath}.models`, message: "models 必须是数组。" });
      } else {
        const ids = new Set<string>();
        for (let index = 0; index < models.length; index += 1) {
          const model = models[index];
          const modelPath = `${providerPath}.models[${index}]`;
          if (!isRecord(model)) {
            errors.push({ path: modelPath, message: "模型定义必须是对象。" });
            continue;
          }
          providerModelCount += 1;
          const id = model.id;
          if (typeof id !== "string" || !id.trim()) {
            errors.push({ path: `${modelPath}.id`, message: "模型 id 必须是非空字符串。" });
          } else if (ids.has(id)) {
            errors.push({ path: `${modelPath}.id`, message: `模型 id 重复：${id}。` });
          } else {
            ids.add(id);
          }
          for (const field of ["name", "api", "baseUrl"] as const) checkOptionalString(model, field, modelPath, errors);
          checkOptionalBoolean(model, "reasoning", modelPath, errors);
          checkInputList(model.input, `${modelPath}.input`, errors);
          checkPositiveNumber(model.contextWindow, `${modelPath}.contextWindow`, errors);
          checkPositiveNumber(model.maxTokens, `${modelPath}.maxTokens`, errors);
          checkCost(model.cost, `${modelPath}.cost`, errors);
          checkStringRecord(model.headers, `${modelPath}.headers`, errors);
        }
      }
    }
    if (provider.modelOverrides !== undefined && !isRecord(provider.modelOverrides)) {
      errors.push({ path: `${providerPath}.modelOverrides`, message: "modelOverrides 必须是对象。" });
    }
    modelCount += providerModelCount;
    providers.push({
      id: providerId,
      name: typeof provider.name === "string" && provider.name.trim() ? provider.name.trim() : providerId,
      baseUrl: typeof provider.baseUrl === "string" ? provider.baseUrl.trim() : undefined,
      modelCount: providerModelCount,
      hasApiKey: typeof provider.apiKey === "string" && provider.apiKey.trim().length > 0,
    });
  }
  return { ...report(path, errors.length === 0 ? "valid" : "invalid", providers, errors, warnings), modelCount };
}

export async function inspectSakuraProviderConfig(agentDir: string): Promise<SakuraProviderConfigReport> {
  const path = join(resolve(agentDir), "models.json");
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") {
      return report(path, "missing", [], [], []);
    }
    return report(path, "invalid", [], [{ path: "root", message: `无法读取 models.json：${errorMessage(error)}` }], []);
  }
  try {
    return validateSakuraProviderConfig(JSON.parse(content) as unknown, path);
  } catch (error) {
    return report(path, "invalid", [], [{ path: "root", message: `models.json 不是有效 JSON：${errorMessage(error)}` }], []);
  }
}

export async function migrateSakuraProviderConfig(
  agentDir: string,
  sourceAgentDir: string,
): Promise<SakuraProviderMigrationResult> {
  const destinationPath = join(resolve(agentDir), "models.json");
  const sourcePath = join(resolve(sourceAgentDir), "models.json");
  let content: string;
  try {
    content = await readFile(sourcePath, "utf8");
  } catch (error) {
    const missing = report(sourcePath, "missing", [], [{ path: "root", message: `源 models.json 不可用：${errorMessage(error)}` }], []);
    return { status: "invalid", sourcePath, destinationPath, report: missing, message: "源 Provider 配置不存在，未执行迁移。" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch (error) {
    const invalid = report(sourcePath, "invalid", [], [{ path: "root", message: `源 models.json 不是有效 JSON：${errorMessage(error)}` }], []);
    return { status: "invalid", sourcePath, destinationPath, report: invalid, message: "源 Provider 配置格式错误，未执行迁移。" };
  }
  const validation = validateSakuraProviderConfig(parsed, sourcePath);
  if (!validation.valid) {
    return { status: "invalid", sourcePath, destinationPath, report: validation, message: "源 Provider 配置校验失败，未执行迁移。" };
  }
  try {
    await access(destinationPath, constants.F_OK);
    return { status: "skipped", sourcePath, destinationPath, report: validation, message: "Sakura models.json 已存在，默认不覆盖。" };
  } catch (error) {
    if (!isErrnoException(error) || error.code !== "ENOENT") throw error;
  }
  if (resolve(sourcePath) === resolve(destinationPath)) {
    return { status: "skipped", sourcePath, destinationPath, report: validation, message: "源和目标是同一个文件，未执行迁移。" };
  }
  await mkdir(resolve(agentDir), { recursive: true, mode: 0o700 });
  try {
    await writeFile(destinationPath, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if (isErrnoException(error) && error.code === "EEXIST") {
      return { status: "skipped", sourcePath, destinationPath, report: validation, message: "Sakura models.json 已存在，默认不覆盖。" };
    }
    throw error;
  }
  await chmod(destinationPath, 0o600).catch(() => undefined);
  return { status: "migrated", sourcePath, destinationPath, report: validation, message: `已迁移 ${validation.providerCount} 个 Provider、${validation.modelCount} 个模型。` };
}

export function renderSakuraProviderConfigReport(report: SakuraProviderConfigReport): string {
  const lines = [
    `Sakura Provider 配置：${report.status}`,
    `文件：${report.path === undefined ? "未指定" : sanitizeText(report.path)}`,
    `Provider：${report.providerCount}，模型：${report.modelCount}`,
  ];
  if (report.providers.length > 0) {
    lines.push("目录：", ...report.providers.map((provider) => `- ${provider.id}（${provider.name}，模型 ${provider.modelCount}，认证 ${provider.hasApiKey ? "已配置" : "未在 models.json 配置"}）`));
  }
  if (report.errors.length > 0) lines.push("错误：", ...report.errors.map((error) => `- ${sanitizeText(error.path)}: ${sanitizeText(error.message)}`));
  if (report.warnings.length > 0) lines.push("警告：", ...report.warnings.map((warning) => `- ${sanitizeText(warning.path)}: ${sanitizeText(warning.message)}`));
  return lines.join("\n");
}

function report(
  path: string | undefined,
  status: SakuraProviderConfigStatus,
  providers: SakuraProviderSummary[],
  errors: SakuraProviderConfigDiagnostic[],
  warnings: SakuraProviderConfigDiagnostic[],
): SakuraProviderConfigReport {
  return {
    path,
    status,
    valid: status === "valid",
    providerCount: providers.length,
    modelCount: providers.reduce((sum, provider) => sum + provider.modelCount, 0),
    providers,
    errors,
    warnings,
  };
}

function checkOptionalString(value: Record<string, unknown>, key: string, path: string, errors: SakuraProviderConfigDiagnostic[]): void {
  if (value[key] !== undefined && (typeof value[key] !== "string" || !value[key].trim())) {
    errors.push({ path: `${path}.${key}`, message: `${key} 必须是非空字符串。` });
  }
}

function checkOptionalBoolean(value: Record<string, unknown>, key: string, path: string, errors: SakuraProviderConfigDiagnostic[]): void {
  if (value[key] !== undefined && typeof value[key] !== "boolean") errors.push({ path: `${path}.${key}`, message: `${key} 必须是布尔值。` });
}

function checkStringRecord(value: unknown, path: string, errors: SakuraProviderConfigDiagnostic[]): void {
  if (value === undefined) return;
  if (!isRecord(value)) {
    errors.push({ path, message: "必须是字符串键值对象。" });
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") errors.push({ path: `${path}.${key}`, message: "值必须是字符串。" });
  }
}

function checkInputList(value: unknown, path: string, errors: SakuraProviderConfigDiagnostic[]): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.some((entry) => entry !== "text" && entry !== "image")) {
    errors.push({ path, message: 'input 只能包含 "text" 或 "image"。' });
  }
}

function checkPositiveNumber(value: unknown, path: string, errors: SakuraProviderConfigDiagnostic[]): void {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) errors.push({ path, message: "必须是大于 0 的有限数字。" });
}

function checkCost(value: unknown, path: string, errors: SakuraProviderConfigDiagnostic[]): void {
  if (value === undefined) return;
  if (!isRecord(value)) {
    errors.push({ path, message: "cost 必须是对象。" });
    return;
  }
  for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
    if (value[key] !== undefined && (typeof value[key] !== "number" || !Number.isFinite(value[key]) || value[key] < 0)) {
      errors.push({ path: `${path}.${key}`, message: "费用必须是非负有限数字。" });
    }
  }
}

function isSupportedBaseUrl(value: string): boolean {
  const normalized = value.trim();
  if (normalized.startsWith("$") || normalized.startsWith("!")) return true;
  try {
    const parsed = new URL(normalized);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function compareCodePoints(left: string, right: string): number {
  const leftPoints = [...left];
  const rightPoints = [...right];
  for (let index = 0; index < Math.min(leftPoints.length, rightPoints.length); index += 1) {
    const difference = leftPoints[index]!.codePointAt(0)! - rightPoints[index]!.codePointAt(0)!;
    if (difference !== 0) return difference;
  }
  return leftPoints.length - rightPoints.length;
}
