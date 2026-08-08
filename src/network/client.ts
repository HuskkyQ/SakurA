import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { join, resolve } from "node:path";

const TAVILY_SEARCH_ENDPOINT = "https://api.tavily.com/search";
export const TAVILY_API_URL = "https://tavily.com/";
export const TAVILY_API_KEYS_URL = "https://app.tavily.com";
const TAVILY_SECRETS_FILE = "network.json";
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024;
const DEFAULT_MAX_RETRIES = 2;
const MAX_QUERY_LENGTH = 400;

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface WebRequestOptions {
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
  sleep?: (milliseconds: number) => Promise<void>;
  timeoutMs?: number;
  maxRetries?: number;
  maxResponseBytes?: number;
}

export interface WebSearchResult {
  query: string;
  results: Array<{
    title: string;
    url: string;
    description: string;
  }>;
}

export interface FetchedUrlResult {
  url: string;
  title?: string;
  contentType: string;
  text: string;
  truncated: boolean;
}

export function tavilySearchSetupMessage(): string {
  return [
    "Sakura 联网搜索需要配置 Tavily API Key。",
    `获取说明：${TAVILY_API_URL}`,
    `登录并创建 Key：${TAVILY_API_KEYS_URL}`,
    "也可以通过环境变量 SAKURA_TAVILY_API_KEY 配置。",
    "配置后可以重试当前搜索。",
  ].join("\n");
}

export async function loadTavilyApiKey(agentDir: string): Promise<string | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(resolve(agentDir), TAVILY_SECRETS_FILE), "utf8"));
    if (!isRecord(parsed) || typeof parsed.tavilyApiKey !== "string") return undefined;
    const apiKey = parsed.tavilyApiKey.trim();
    return apiKey || undefined;
  } catch (error) {
    if (isErrnoException(error) && error.code === "ENOENT") return undefined;
    return undefined;
  }
}

export async function saveTavilyApiKey(agentDir: string, apiKey: string): Promise<void> {
  const normalized = apiKey.trim();
  if (!normalized) throw new Error("Tavily API Key cannot be empty");
  const directory = resolve(agentDir);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, TAVILY_SECRETS_FILE);
  await writeFile(path, `${JSON.stringify({ version: 1, tavilyApiKey: normalized }, null, 2)}\n`, { mode: 0o600 });
  await chmod(path, 0o600).catch(() => undefined);
}

export async function searchTavily(
  query: string,
  options: WebRequestOptions & { apiKey: string; maxResults?: number },
): Promise<WebSearchResult> {
  const normalizedQuery = query.trim();
  if (!normalizedQuery) throw new Error("Search query cannot be empty");
  if (normalizedQuery.length > MAX_QUERY_LENGTH) {
    throw new Error(`Search query cannot exceed ${MAX_QUERY_LENGTH} characters`);
  }
  if (!options.apiKey.trim()) {
    throw new Error(`SAKURA_TAVILY_API_KEY is required for web_search\n${tavilySearchSetupMessage()}`);
  }
  const maxResults = options.maxResults ?? 5;
  if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 20) {
    throw new Error("maxResults must be an integer from 1 to 20");
  }

  const url = new URL(TAVILY_SEARCH_ENDPOINT);
  const response = await requestWithRetry(url, {
    ...options,
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${options.apiKey.trim()}`,
    },
    body: JSON.stringify({
      query: normalizedQuery,
      search_depth: "basic",
      include_answer: false,
      include_raw_content: false,
      max_results: maxResults,
    }),
  });
  const body = await readBoundedText(response, options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES);
  if (!response.ok) throw new Error(`Tavily Search request failed (${response.status})`);

  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error("Tavily Search returned invalid JSON");
  }
  const rawResults = isRecord(payload) && Array.isArray(payload.results)
    ? payload.results
    : [];
  return {
    query: normalizedQuery,
    results: rawResults.slice(0, maxResults).flatMap((entry) => {
      if (!isRecord(entry)) return [];
      const urlValue = typeof entry.url === "string" ? entry.url : "";
      if (!isPublicHttpUrl(urlValue)) return [];
      return [{
        title: cleanText(entry.title, 240),
        url: urlValue,
        description: cleanText(entry.content ?? entry.raw_content ?? entry.description, 1000),
      }];
    }),
  };
}

export async function fetchUrl(url: string, options: WebRequestOptions = {}): Promise<FetchedUrlResult> {
  if (!isPublicHttpUrl(url)) throw new Error("Only public HTTP(S) URLs are allowed");
  const response = await requestWithRetry(url, {
    ...options,
    headers: { Accept: "text/html, text/plain, application/json;q=0.9, */*;q=0.1" },
  });
  const body = await readBoundedText(response, options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES);
  if (!response.ok) throw new Error(`URL request failed (${response.status})`);

  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim() || "application/octet-stream";
  const html = contentType === "text/html" || /<html[\s>]/iu.test(body);
  const title = html ? extractHtmlTitle(body) : undefined;
  return {
    url,
    ...(title ? { title } : {}),
    contentType,
    text: html ? htmlToText(body) : cleanText(body, Number.MAX_SAFE_INTEGER),
    truncated: body.length >= (options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES),
  };
}

export function isPublicHttpUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  const hostname = url.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (!hostname || hostname === "localhost" || hostname.endsWith(".local")) return false;
  const ipVersion = isIP(hostname);
  if (ipVersion === 4 && isPrivateIpv4(hostname)) return false;
  if (ipVersion === 6 && (hostname === "::1" || hostname.startsWith("fc") || hostname.startsWith("fd") || hostname.startsWith("fe80:"))) return false;
  return true;
}

async function requestWithRetry(url: string | URL, options: WebRequestOptions & { headers: HeadersInit; method?: string; body?: BodyInit }): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", abortFromCaller, { once: true });
    const timeout = setTimeout(() => controller.abort(new Error("Web request timed out")), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        headers: options.headers,
        ...(options.method === undefined ? {} : { method: options.method }),
        ...(options.body === undefined ? {} : { body: options.body }),
        signal: controller.signal,
      });
      if (isRetryableStatus(response.status) && attempt < maxRetries) {
        await response.body?.cancel();
        await sleep(250 * (attempt + 1));
        continue;
      }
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
  throw lastError instanceof Error ? lastError : new Error("Web request failed");
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new Error("maxResponseBytes must be a positive integer");
  if (!response.body) return (await response.text()).slice(0, maxBytes);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const next = await reader.read();
      if (next.done) break;
      const remaining = maxBytes - total;
      const chunk = next.value.byteLength <= remaining ? next.value : next.value.slice(0, remaining);
      chunks.push(chunk);
      total += chunk.byteLength;
      if (chunk.byteLength < next.value.byteLength) {
        await reader.cancel();
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function isPrivateIpv4(hostname: string): boolean {
  const octets = hostname.split(".").map(Number);
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return true;
  return octets[0] === 10 || octets[0] === 127 || octets[0] === 0 ||
    (octets[0] === 169 && octets[1] === 254) ||
    (octets[0] === 172 && octets[1]! >= 16 && octets[1]! <= 31) ||
    (octets[0] === 192 && octets[1] === 168);
}

function extractHtmlTitle(html: string): string | undefined {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/iu);
  const title = match ? cleanText(decodeEntities(match[1] ?? ""), 240) : "";
  return title || undefined;
}

function htmlToText(html: string): string {
  return cleanText(decodeEntities(html
    .replace(/<!--[\s\S]*?-->/gu, " ")
    .replace(/<(?:script|style|noscript|template)[^>]*>[\s\S]*?<\/(?:script|style|noscript|template)>/giu, " ")
    .replace(/<[^>]+>/gu, " ")), 20_000);
}

function decodeEntities(value: string): string {
  return value
    .replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&#39;/giu, "'");
}

function cleanText(value: unknown, maxLength: number): string {
  return String(value ?? "")
    .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, maxLength);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
