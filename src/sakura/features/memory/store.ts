import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

import { sanitizeText } from "../../workflow/state/index.js";

const MEMORY_VERSION = 1 as const;
const MAX_ENTRIES = 500;
const MAX_TITLE_LENGTH = 160;
const MAX_CONTENT_LENGTH = 8_000;
const MAX_TAGS = 10;
const MAX_TAG_LENGTH = 40;
const MAX_SOURCE_LENGTH = 240;
const MAX_QUERY_LENGTH = 500;
const SENSITIVE_CONTENT = /(?:api[_-]?key|access[_-]?token|auth(?:entication)?[_-]?token|password|secret|private[_-]?key)\s*["']?\s*[:=]/iu;

interface LockOptions {
  realpath: boolean;
  stale: number;
  update: number;
  retries: {
    retries: number;
    factor: number;
    minTimeout: number;
    maxTimeout: number;
    randomize: boolean;
  };
}

interface ProperLockfile {
  lock(path: string, options: LockOptions): Promise<() => Promise<void>>;
  check(path: string, options: Pick<LockOptions, "realpath">): Promise<boolean>;
}

const require = createRequire(import.meta.url);
const properLockfile = require("proper-lockfile") as ProperLockfile;

export interface ProjectMemoryInput {
  title: string;
  content: string;
  tags?: readonly string[];
  source?: string;
  expiresAt?: string;
}

export interface ProjectMemoryEntry {
  id: string;
  title: string;
  content: string;
  tags: string[];
  source?: string;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
}

export interface ProjectMemoryFile {
  version: typeof MEMORY_VERSION;
  workspace: string;
  workspaceKey: string;
  updatedAt: string;
  entries: ProjectMemoryEntry[];
}

export interface ProjectMemorySearchOptions {
  topK?: number;
  tag?: string;
}

export interface ProjectMemorySearchResult extends ProjectMemoryEntry {
  score: number;
  matchedFields: string[];
}

export interface ProjectMemoryStatus {
  indexed: boolean;
  workspace: string;
  memoryPath: string;
  entryCount: number;
  activeCount: number;
  expiredCount: number;
  updatedAt?: string;
}

export class ProjectMemoryStore {
  readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  pathFor(workspace: string): string {
    return this.pathForResolved(canonicalPathForKey(workspace));
  }

  workspaceKey(workspace: string): string {
    return workspaceKey(canonicalPathForKey(workspace));
  }

  async load(workspace: string): Promise<ProjectMemoryFile | undefined> {
    const canonicalWorkspace = await canonicalWorkspacePath(workspace);
    return this.loadResolved(canonicalWorkspace);
  }

  async status(workspace: string, now = new Date()): Promise<ProjectMemoryStatus> {
    const canonicalWorkspace = await canonicalWorkspacePath(workspace);
    const memory = await this.loadResolved(canonicalWorkspace);
    const expiredCount = memory?.entries.filter((entry) => isExpired(entry, now)).length ?? 0;
    return {
      indexed: memory !== undefined,
      workspace: canonicalWorkspace,
      memoryPath: this.pathForResolved(canonicalWorkspace),
      entryCount: memory?.entries.length ?? 0,
      activeCount: (memory?.entries.length ?? 0) - expiredCount,
      expiredCount,
      ...(memory === undefined ? {} : { updatedAt: memory.updatedAt }),
    };
  }

  async save(workspace: string, input: ProjectMemoryInput, now = new Date()): Promise<ProjectMemoryEntry> {
    const canonicalWorkspace = await canonicalWorkspacePath(workspace);
    const normalized = normalizeInput(input);
    const timestamp = timestampFor(now);
    const memoryPath = this.pathForResolved(canonicalWorkspace);
    await ensureMemoryDirectory(memoryPath, this.root);
    const release = await properLockfile.lock(memoryPath, lockOptions());
    let committed = false;
    try {
      const current = await this.loadResolved(canonicalWorkspace);
      if ((current?.entries.length ?? 0) >= MAX_ENTRIES) {
        throw new Error(`Sakura 项目记忆最多保存 ${MAX_ENTRIES} 条`);
      }
      const entry: ProjectMemoryEntry = {
        id: `mem-${randomUUID()}`,
        title: normalized.title,
        content: normalized.content,
        tags: normalized.tags,
        ...(normalized.source === undefined ? {} : { source: normalized.source }),
        createdAt: timestamp,
        updatedAt: timestamp,
        ...(normalized.expiresAt === undefined ? {} : { expiresAt: normalized.expiresAt }),
      };
      const next: ProjectMemoryFile = {
        version: MEMORY_VERSION,
        workspace: canonicalWorkspace,
        workspaceKey: workspaceKey(canonicalWorkspace),
        updatedAt: timestamp,
        entries: [...(current?.entries ?? []), entry],
      };
      await persistMemory(memoryPath, next);
      committed = true;
      return entry;
    } finally {
      await releaseLock(release, memoryPath, committed);
    }
  }

  async delete(workspace: string, id: string, now = new Date()): Promise<boolean> {
    const canonicalWorkspace = await canonicalWorkspacePath(workspace);
    const normalizedId = normalizeId(id);
    const timestamp = timestampFor(now);
    const memoryPath = this.pathForResolved(canonicalWorkspace);
    await ensureMemoryDirectory(memoryPath, this.root);
    const release = await properLockfile.lock(memoryPath, lockOptions());
    let committed = false;
    try {
      const current = await this.loadResolved(canonicalWorkspace);
      if (current === undefined || !current.entries.some((entry) => entry.id === normalizedId)) return false;
      const next: ProjectMemoryFile = {
        ...current,
        updatedAt: timestamp,
        entries: current.entries.filter((entry) => entry.id !== normalizedId),
      };
      await persistMemory(memoryPath, next);
      committed = true;
      return true;
    } finally {
      await releaseLock(release, memoryPath, committed);
    }
  }

  async search(
    workspace: string,
    query: string,
    options: ProjectMemorySearchOptions = {},
    now = new Date(),
  ): Promise<ProjectMemorySearchResult[]> {
    const canonicalWorkspace = await canonicalWorkspacePath(workspace);
    const normalizedQuery = normalizeQuery(query);
    const topK = normalizeTopK(options.topK);
    const tag = options.tag === undefined ? undefined : normalizeTag(options.tag, "tag");
    const memory = await this.loadResolved(canonicalWorkspace);
    if (memory === undefined) return [];

    return memory.entries
      .filter((entry) => !isExpired(entry, now))
      .filter((entry) => tag === undefined || entry.tags.some((candidate) => candidate.toLocaleLowerCase() === tag.toLocaleLowerCase()))
      .map((entry) => scoreEntry(entry, normalizedQuery))
      .filter((entry) => entry.score > 0)
      .sort((left, right) => right.score - left.score || right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id))
      .slice(0, topK);
  }

  private pathForResolved(workspace: string): string {
    return join(this.root, "memory", `${workspaceKey(workspace)}.json`);
  }

  private async loadResolved(workspace: string): Promise<ProjectMemoryFile | undefined> {
    const memoryPath = this.pathForResolved(workspace);
    let raw: string;
    try {
      raw = await readFile(memoryPath, "utf8");
    } catch (error: unknown) {
      if (isMissingFile(error)) return undefined;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("Sakura 项目记忆文件不是有效 JSON");
    }
    assertValidProjectMemoryFile(parsed, workspace);
    return parsed;
  }
}

const USER_MEMORY_VERSION = 1 as const;

export interface UserMemoryEntry {
  id: string;
  title: string;
  content: string;
  tags: string[];
  source?: string;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
}

export interface UserMemoryFile {
  version: typeof USER_MEMORY_VERSION;
  scope: "user";
  updatedAt: string;
  entries: UserMemoryEntry[];
}

export interface UserMemoryStatus {
  indexed: boolean;
  memoryPath: string;
  entryCount: number;
  activeCount: number;
  expiredCount: number;
  updatedAt?: string;
}

export type UserMemorySearchResult = ProjectMemorySearchResult;

/**
 * User memory is deliberately separate from project memory. It is scoped to
 * Sakura's agent directory, not to the current workspace, and is never
 * written implicitly by the runtime.
 */
export class UserMemoryStore {
  readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  path(): string {
    return join(this.root, "memory", "user.json");
  }

  async load(): Promise<UserMemoryFile | undefined> {
    let raw: string;
    try {
      raw = await readFile(this.path(), "utf8");
    } catch (error: unknown) {
      if (isMissingFile(error)) return undefined;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("Sakura 用户记忆文件不是有效 JSON");
    }
    assertValidUserMemoryFile(parsed);
    return parsed;
  }

  async status(now = new Date()): Promise<UserMemoryStatus> {
    const memory = await this.load();
    const expiredCount = memory?.entries.filter((entry) => isExpired(entry, now)).length ?? 0;
    return {
      indexed: memory !== undefined,
      memoryPath: this.path(),
      entryCount: memory?.entries.length ?? 0,
      activeCount: (memory?.entries.length ?? 0) - expiredCount,
      expiredCount,
      ...(memory === undefined ? {} : { updatedAt: memory.updatedAt }),
    };
  }

  async save(input: ProjectMemoryInput, now = new Date()): Promise<UserMemoryEntry> {
    const normalized = normalizeInput(input);
    const timestamp = timestampFor(now);
    const memoryPath = this.path();
    await ensureMemoryDirectory(memoryPath, this.root);
    const release = await properLockfile.lock(memoryPath, lockOptions());
    let committed = false;
    try {
      const current = await this.load();
      if ((current?.entries.length ?? 0) >= MAX_ENTRIES) {
        throw new Error(`Sakura 用户记忆最多保存 ${MAX_ENTRIES} 条`);
      }
      const entry: UserMemoryEntry = {
        id: `umem-${randomUUID()}`,
        title: normalized.title,
        content: normalized.content,
        tags: normalized.tags,
        ...(normalized.source === undefined ? {} : { source: normalized.source }),
        createdAt: timestamp,
        updatedAt: timestamp,
        ...(normalized.expiresAt === undefined ? {} : { expiresAt: normalized.expiresAt }),
      };
      const next: UserMemoryFile = {
        version: USER_MEMORY_VERSION,
        scope: "user",
        updatedAt: timestamp,
        entries: [...(current?.entries ?? []), entry],
      };
      await persistMemory(memoryPath, next);
      committed = true;
      return entry;
    } finally {
      await releaseLock(release, memoryPath, committed);
    }
  }

  async delete(id: string, now = new Date()): Promise<boolean> {
    const normalizedId = normalizeUserMemoryId(id);
    const timestamp = timestampFor(now);
    const memoryPath = this.path();
    await ensureMemoryDirectory(memoryPath, this.root);
    const release = await properLockfile.lock(memoryPath, lockOptions());
    let committed = false;
    try {
      const current = await this.load();
      if (current === undefined || !current.entries.some((entry) => entry.id === normalizedId)) return false;
      const next: UserMemoryFile = {
        ...current,
        updatedAt: timestamp,
        entries: current.entries.filter((entry) => entry.id !== normalizedId),
      };
      await persistMemory(memoryPath, next);
      committed = true;
      return true;
    } finally {
      await releaseLock(release, memoryPath, committed);
    }
  }

  async search(query: string, options: ProjectMemorySearchOptions = {}, now = new Date()): Promise<UserMemorySearchResult[]> {
    const normalizedQuery = normalizeQuery(query);
    const topK = normalizeTopK(options.topK);
    const tag = options.tag === undefined ? undefined : normalizeTag(options.tag, "tag");
    const memory = await this.load();
    if (memory === undefined) return [];

    return memory.entries
      .filter((entry) => !isExpired(entry, now))
      .filter((entry) => tag === undefined || entry.tags.some((candidate) => candidate.toLocaleLowerCase() === tag.toLocaleLowerCase()))
      .map((entry) => scoreEntry(entry, normalizedQuery))
      .filter((entry) => entry.score > 0)
      .sort((left, right) => right.score - left.score || right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id))
      .slice(0, topK);
  }
}

function normalizeInput(input: ProjectMemoryInput): {
  title: string;
  content: string;
  tags: string[];
  source?: string;
  expiresAt?: string;
} {
  if (!isRecord(input)) throw new Error("项目记忆输入必须是对象");
  const title = normalizeSafeText(input.title, "title", MAX_TITLE_LENGTH);
  const content = normalizeSafeText(input.content, "content", MAX_CONTENT_LENGTH);
  const rawTags = input.tags ?? [];
  if (!Array.isArray(rawTags) || rawTags.length > MAX_TAGS) {
    throw new Error(`项目记忆 tags 必须是最多 ${MAX_TAGS} 项的数组`);
  }
  const tags = [...new Set(rawTags.map((tag) => normalizeTag(tag, "tag")))];
  const source = input.source === undefined ? undefined : normalizeSafeText(input.source, "source", MAX_SOURCE_LENGTH);
  const expiresAt = input.expiresAt === undefined ? undefined : normalizeTimestamp(input.expiresAt, "expiresAt");
  return {
    title,
    content,
    tags,
    ...(source === undefined ? {} : { source }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
}

function normalizeSafeText(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string") throw new Error(`项目记忆 ${field} 必须是字符串`);
  const normalized = value.trim();
  if (!normalized) throw new Error(`项目记忆 ${field} 不能为空`);
  if (normalized.length > maxLength) throw new Error(`项目记忆 ${field} 不能超过 ${maxLength} 个字符`);
  if (SENSITIVE_CONTENT.test(normalized) || sanitizeText(normalized) !== normalized) {
    throw new Error(`项目记忆 ${field} 包含敏感信息或凭据，拒绝保存`);
  }
  return normalized;
}

function normalizeTag(value: unknown, field: string): string {
  const tag = normalizeSafeText(value, field, MAX_TAG_LENGTH);
  if (/[,\n\r]/u.test(tag)) throw new Error("项目记忆 tag 不能包含逗号或换行");
  return tag;
}

function normalizeId(value: unknown): string {
  if (typeof value !== "string" || !/^mem-[0-9a-f-]{36}$/u.test(value)) {
    throw new Error("项目记忆 id 无效");
  }
  return value;
}

function normalizeUserMemoryId(value: unknown): string {
  if (typeof value !== "string" || !/^umem-[0-9a-f-]{36}$/u.test(value)) {
    throw new Error("用户记忆 id 无效");
  }
  return value;
}

function normalizeQuery(value: unknown): string {
  if (typeof value !== "string") throw new Error("项目记忆 query 必须是字符串");
  const query = value.trim();
  if (!query) throw new Error("项目记忆 query 不能为空");
  if (query.length > MAX_QUERY_LENGTH) throw new Error(`项目记忆 query 不能超过 ${MAX_QUERY_LENGTH} 个字符`);
  return query.toLocaleLowerCase();
}

function normalizeTopK(value: number | undefined): number {
  if (value === undefined) return 10;
  if (!Number.isInteger(value) || value < 1 || value > 20) throw new Error("项目记忆 topK 必须是 1 到 20 的整数");
  return value;
}

function normalizeTimestamp(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`项目记忆 ${field} 必须是 ISO 时间`);
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error(`项目记忆 ${field} 必须是有效时间`);
  return date.toISOString();
}

function timestampFor(value: Date): string {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new Error("项目记忆时间无效");
  return value.toISOString();
}

function scoreEntry(entry: ProjectMemoryEntry, query: string): ProjectMemorySearchResult {
  const fields: Array<[string, string, number]> = [
    ["title", entry.title, 5],
    ["content", entry.content, 3],
    ["tags", entry.tags.join(" "), 4],
    ["source", entry.source ?? "", 1],
  ];
  const matchedFields: string[] = [];
  let score = 0;
  for (const [name, value, weight] of fields) {
    if (value.toLocaleLowerCase().includes(query)) {
      matchedFields.push(name);
      score += weight;
    }
  }
  const terms = query.split(/\s+/u).filter(Boolean);
  const haystack = fields.map(([, value]) => value.toLocaleLowerCase()).join("\n");
  const matchedTerms = terms.filter((term) => haystack.includes(term)).length;
  if (terms.length > 1 && matchedTerms < terms.length) {
    return { ...entry, score: 0, matchedFields };
  }
  score += terms.length === 0 ? 0 : matchedTerms / terms.length;
  if (haystack.includes(query)) score += 2;
  return { ...entry, score, matchedFields };
}

function isExpired(entry: ProjectMemoryEntry, now: Date): boolean {
  return entry.expiresAt !== undefined && new Date(entry.expiresAt).getTime() <= now.getTime();
}

async function canonicalWorkspacePath(workspace: string): Promise<string> {
  const resolved = resolve(workspace);
  const canonical = await realpath(resolved);
  if (!(await stat(canonical)).isDirectory()) throw new Error(`Sakura 项目记忆工作区不是目录：${resolved}`);
  return canonical;
}

function workspaceKey(workspace: string): string {
  return createHash("sha256").update(workspace).digest("hex").slice(0, 32);
}

async function ensureMemoryDirectory(memoryPath: string, root: string): Promise<void> {
  const directory = dirname(memoryPath);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700).catch(() => undefined);
  await chmod(directory, 0o700).catch(() => undefined);
}

async function persistMemory(memoryPath: string, memory: unknown): Promise<void> {
  const temporaryPath = `${memoryPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, `${JSON.stringify(memory, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await chmod(temporaryPath, 0o600);
    await rename(temporaryPath, memoryPath);
    await chmod(memoryPath, 0o600);
  } finally {
    await unlink(temporaryPath).catch(() => undefined);
  }
}

async function releaseLock(release: () => Promise<void>, memoryPath: string, committed: boolean): Promise<void> {
  try {
    await release();
  } catch (error) {
    let lockRemains: boolean;
    try {
      lockRemains = await properLockfile.check(memoryPath, { realpath: false });
    } catch {
      throw error;
    }
    if (lockRemains || !committed) throw error;
  }
}

function lockOptions(): LockOptions {
  return {
    realpath: false,
    stale: 10_000,
    update: 2_000,
    retries: {
      retries: 20,
      factor: 1.2,
      minTimeout: 5,
      maxTimeout: 50,
      randomize: true,
    },
  };
}

function assertValidProjectMemoryFile(value: unknown, workspace: string): asserts value is ProjectMemoryFile {
  if (!isRecord(value)
    || !hasOnlyKeys(value, ["version", "workspace", "workspaceKey", "updatedAt", "entries"])
    || value.version !== MEMORY_VERSION
    || value.workspace !== workspace
    || value.workspaceKey !== workspaceKey(workspace)
    || !isValidTimestamp(value.updatedAt)
    || !Array.isArray(value.entries)
    || value.entries.length > MAX_ENTRIES
    || value.entries.some((entry) => !isProjectMemoryEntry(entry))) {
    throw new Error("Sakura 项目记忆文件无效或工作区不匹配");
  }
}

function assertValidUserMemoryFile(value: unknown): asserts value is UserMemoryFile {
  if (!isRecord(value)
    || !hasOnlyKeys(value, ["version", "scope", "updatedAt", "entries"])
    || value.version !== USER_MEMORY_VERSION
    || value.scope !== "user"
    || !isValidTimestamp(value.updatedAt)
    || !Array.isArray(value.entries)
    || value.entries.length > MAX_ENTRIES
    || value.entries.some((entry) => !isUserMemoryEntry(entry))) {
    throw new Error("Sakura 用户记忆文件无效");
  }
}

function isUserMemoryEntry(value: unknown): value is UserMemoryEntry {
  if (!isRecord(value)
    || !hasOnlyKeys(value, ["id", "title", "content", "tags", "source", "createdAt", "updatedAt", "expiresAt"])
    || typeof value.id !== "string"
    || !/^umem-[0-9a-f-]{36}$/u.test(value.id)
    || typeof value.title !== "string"
    || value.title.length === 0
    || value.title.length > MAX_TITLE_LENGTH
    || typeof value.content !== "string"
    || value.content.length === 0
    || value.content.length > MAX_CONTENT_LENGTH
    || !Array.isArray(value.tags)
    || value.tags.length > MAX_TAGS
    || value.tags.some((tag) => typeof tag !== "string" || tag.length === 0 || tag.length > MAX_TAG_LENGTH)
    || !isValidTimestamp(value.createdAt)
    || !isValidTimestamp(value.updatedAt)
    || (value.source !== undefined && typeof value.source !== "string")
    || (value.source !== undefined && (value.source.length === 0 || value.source.length > MAX_SOURCE_LENGTH))
    || (value.expiresAt !== undefined && !isValidTimestamp(value.expiresAt))) {
    return false;
  }
  return sanitizeText(value.title) === value.title
    && sanitizeText(value.content) === value.content
    && value.tags.every((tag) => sanitizeText(tag) === tag)
    && (value.source === undefined || sanitizeText(value.source) === value.source);
}

function isProjectMemoryEntry(value: unknown): value is ProjectMemoryEntry {
  if (!isRecord(value)
    || !hasOnlyKeys(value, ["id", "title", "content", "tags", "source", "createdAt", "updatedAt", "expiresAt"])
    || typeof value.id !== "string"
    || !/^mem-[0-9a-f-]{36}$/u.test(value.id)
    || typeof value.title !== "string"
    || value.title.length === 0
    || value.title.length > MAX_TITLE_LENGTH
    || typeof value.content !== "string"
    || value.content.length === 0
    || value.content.length > MAX_CONTENT_LENGTH
    || !Array.isArray(value.tags)
    || value.tags.length > MAX_TAGS
    || value.tags.some((tag) => typeof tag !== "string" || tag.length === 0 || tag.length > MAX_TAG_LENGTH)
    || !isValidTimestamp(value.createdAt)
    || !isValidTimestamp(value.updatedAt)
    || (value.source !== undefined && typeof value.source !== "string")
    || (value.source !== undefined && (value.source.length === 0 || value.source.length > MAX_SOURCE_LENGTH))
    || (value.expiresAt !== undefined && !isValidTimestamp(value.expiresAt))) {
    return false;
  }
  return sanitizeText(value.title) === value.title
    && sanitizeText(value.content) === value.content
    && value.tags.every((tag) => sanitizeText(tag) === tag)
    && (value.source === undefined || sanitizeText(value.source) === value.source);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function isValidTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function canonicalPathForKey(workspace: string): string {
  const resolved = resolve(workspace);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}
