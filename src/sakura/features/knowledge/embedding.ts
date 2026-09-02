import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const KNOWLEDGE_CONFIG_FILE = "knowledge.json";
const MAX_BATCH_SIZE = 128;
const MAX_TEXT_LENGTH = 200_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export interface KnowledgeEmbeddingConfig {
  provider: string;
  model: string;
  dimensions?: number;
  batchSize?: number;
}

export interface KnowledgeEmbeddingProvider {
  readonly model: string;
  readonly dimensions?: number;
  readonly batchSize?: number;
  embed(texts: readonly string[], signal?: AbortSignal): Promise<readonly number[][]>;
}

export type KnowledgeFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface OpenAICompatibleEmbeddingOptions {
  model: string;
  modelKey?: string;
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  dimensions?: number;
  batchSize?: number;
  fetchImpl?: KnowledgeFetch;
  sleep?: (milliseconds: number) => Promise<void>;
  timeoutMs?: number;
  maxRetries?: number;
  maxResponseBytes?: number;
}

export interface KnowledgeEmbeddingModel {
  provider: string;
  id: string;
  baseUrl: string;
  headers?: Record<string, string>;
}

export interface KnowledgeEmbeddingAuth {
  ok: true;
  apiKey?: string;
  headers?: Record<string, string>;
}

export interface KnowledgeEmbeddingAuthFailure {
  ok: false;
  error: string;
}

export interface KnowledgeEmbeddingModelRegistry {
  find(provider: string, modelId: string): KnowledgeEmbeddingModel | undefined;
  getApiKeyAndHeaders(model: KnowledgeEmbeddingModel): Promise<KnowledgeEmbeddingAuth | KnowledgeEmbeddingAuthFailure>;
}

export async function loadKnowledgeEmbeddingConfig(agentDir: string): Promise<KnowledgeEmbeddingConfig | undefined> {
  const path = join(resolve(agentDir), KNOWLEDGE_CONFIG_FILE);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Sakura knowledge.json is not valid JSON");
  }
  if (!isRecord(parsed) || parsed.embedding === undefined || parsed.embedding === null) return undefined;
  if (!isRecord(parsed.embedding)) throw new Error("Sakura knowledge.json embedding must be an object");

  const provider = readRequiredString(parsed.embedding.provider, "provider");
  const model = readRequiredString(parsed.embedding.model, "model");
  const dimensions = readPositiveInteger(parsed.embedding.dimensions, "dimensions", 1, 32_768);
  const batchSize = readPositiveInteger(parsed.embedding.batchSize, "batchSize", 1, MAX_BATCH_SIZE);
  return {
    provider,
    model,
    ...(dimensions === undefined ? {} : { dimensions }),
    ...(batchSize === undefined ? {} : { batchSize }),
  };
}

export function createOpenAICompatibleEmbeddingProvider(
  options: OpenAICompatibleEmbeddingOptions,
): KnowledgeEmbeddingProvider {
  const model = options.model.trim();
  if (!model) throw new Error("Embedding model is required");
  const modelKey = options.modelKey?.trim() || model;
  const endpoint = resolveEmbeddingEndpoint(options.baseUrl);
  const dimensions = validateOptionalPositiveInteger(options.dimensions, "dimensions", 1, 32_768);
  const batchSize = validateOptionalPositiveInteger(options.batchSize, "batchSize", 1, MAX_BATCH_SIZE);

  return {
    model: modelKey,
    ...(dimensions === undefined ? {} : { dimensions }),
    ...(batchSize === undefined ? {} : { batchSize }),
    async embed(texts, signal) {
      if (texts.length === 0) return [];
      if (texts.length > MAX_BATCH_SIZE) throw new Error(`Embedding batch cannot exceed ${MAX_BATCH_SIZE} texts`);
      if (texts.some((text) => text.length > MAX_TEXT_LENGTH)) {
        throw new Error(`Embedding text cannot exceed ${MAX_TEXT_LENGTH} characters`);
      }

      const body: Record<string, unknown> = { model, input: [...texts] };
      if (dimensions !== undefined) body.dimensions = dimensions;
      const response = await requestWithRetry(endpoint, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          ...(options.headers ?? {}),
          ...(options.apiKey && !hasHeader(options.headers, "authorization")
            ? { Authorization: `Bearer ${options.apiKey}` }
            : {}),
        },
        body: JSON.stringify(body),
      }, {
        fetchImpl: options.fetchImpl ?? fetch,
        ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
        ...(signal === undefined ? {} : { signal }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options.maxRetries === undefined ? {} : { maxRetries: options.maxRetries }),
      });

      const payload = await readJson(response, options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES);
      return parseEmbeddingResponse(payload, texts.length, dimensions);
    },
  };
}

export async function createConfiguredKnowledgeEmbeddingProvider(
  agentDir: string,
  modelRegistry: KnowledgeEmbeddingModelRegistry,
  overrides: Pick<OpenAICompatibleEmbeddingOptions, "fetchImpl" | "sleep" | "timeoutMs" | "maxRetries" | "maxResponseBytes"> = {},
): Promise<KnowledgeEmbeddingProvider | undefined> {
  const config = await loadKnowledgeEmbeddingConfig(agentDir);
  if (config === undefined) return undefined;
  const model = modelRegistry.find(config.provider, config.model);
  if (model === undefined) {
    throw new Error(`Sakura embedding model not found: ${config.provider}/${config.model}`);
  }
  const auth = await modelRegistry.getApiKeyAndHeaders(model);
  if (!auth.ok) throw new Error(`Sakura embedding authentication unavailable: ${auth.error}`);
  const headers = { ...(model.headers ?? {}), ...(auth.headers ?? {}) };
  return createOpenAICompatibleEmbeddingProvider({
    model: model.id,
    modelKey: `${model.provider}/${model.id}`,
    baseUrl: model.baseUrl,
    ...(Object.keys(headers).length === 0 ? {} : { headers }),
    ...(auth.apiKey === undefined ? {} : { apiKey: auth.apiKey }),
    ...(config.dimensions === undefined ? {} : { dimensions: config.dimensions }),
    ...(config.batchSize === undefined ? {} : { batchSize: config.batchSize }),
    ...overrides,
  });
}

export function resolveEmbeddingEndpoint(baseUrl: string): string {
  const normalized = baseUrl.trim();
  if (!normalized) throw new Error("Embedding base URL is required");
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    throw new Error("Embedding base URL must be an absolute URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Embedding base URL must use HTTP(S)");
  }
  if (/\/chat\/completions\/?$/u.test(url.pathname)) {
    url.pathname = url.pathname.replace(/\/chat\/completions\/?$/u, "/");
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return new URL("embeddings", url).toString();
}

function parseEmbeddingResponse(
  payload: unknown,
  expectedCount: number,
  expectedDimensions: number | undefined,
): number[][] {
  if (!isRecord(payload) || !Array.isArray(payload.data) || payload.data.length !== expectedCount) {
    throw new Error("Embedding provider returned an invalid vector count");
  }
  const entries = payload.data.flatMap((entry, position) => {
    if (!isRecord(entry) || !Array.isArray(entry.embedding)) return [];
    const index = typeof entry.index === "number" && Number.isInteger(entry.index) ? entry.index : position;
    const vector = entry.embedding;
    if (vector.some((value) => typeof value !== "number" || !Number.isFinite(value))) return [];
    return [{ index, vector }];
  });
  if (entries.length !== expectedCount || new Set(entries.map((entry) => entry.index)).size !== expectedCount) {
    throw new Error("Embedding provider returned malformed vectors");
  }
  entries.sort((left, right) => left.index - right.index);
  const vectors = entries.map((entry) => entry.vector);
  const dimensions = expectedDimensions ?? vectors[0]?.length;
  if (!dimensions || vectors.some((vector) => vector.length !== dimensions)) {
    throw new Error("Embedding provider returned vectors with inconsistent dimensions");
  }
  return vectors;
}

async function requestWithRetry(
  input: string,
  init: RequestInit,
  options: {
    fetchImpl: KnowledgeFetch;
    sleep?: (milliseconds: number) => Promise<void>;
    signal?: AbortSignal;
    timeoutMs?: number;
    maxRetries?: number;
  },
): Promise<Response> {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) {
    throw new Error("Embedding maxRetries must be an integer from 0 to 5");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    throw new Error("Embedding timeoutMs must be an integer from 1 to 120000");
  }
  const sleep = options.sleep ?? ((milliseconds: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, milliseconds)));
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", abortFromCaller, { once: true });
    const timeout = setTimeout(() => controller.abort(new Error("Embedding request timed out")), timeoutMs);
    try {
      const response = await options.fetchImpl(input, { ...init, signal: controller.signal });
      if (isRetryableStatus(response.status) && attempt < maxRetries) {
        await response.body?.cancel();
        await sleep(250 * (attempt + 1));
        continue;
      }
      if (!response.ok) throw new Error(`Embedding request failed (${response.status})`);
      return response;
    } catch (error) {
      if (options.signal?.aborted) throw error;
      lastError = error;
      if (attempt >= maxRetries) throw error;
      await sleep(250 * (attempt + 1));
    } finally {
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", abortFromCaller);
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Embedding request failed");
}

async function readJson(response: Response, maxBytes: number): Promise<unknown> {
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > 16 * 1024 * 1024) {
    throw new Error("Embedding maxResponseBytes must be an integer from 1 to 16777216");
  }
  const text = await response.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) throw new Error("Embedding provider response is too large");
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Embedding provider returned invalid JSON");
  }
}

function readRequiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Sakura knowledge.json embedding ${name} is required`);
  return value.trim();
}

function readPositiveInteger(value: unknown, name: string, minimum: number, maximum: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`Sakura knowledge.json embedding ${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function validateOptionalPositiveInteger(value: number | undefined, name: string, minimum: number, maximum: number): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`Embedding ${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function hasHeader(headers: Record<string, string> | undefined, name: string): boolean {
  return Object.keys(headers ?? {}).some((header) => header.toLocaleLowerCase() === name);
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function isMissingFile(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
