import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";

import type { KnowledgeEmbeddingProvider } from "./embedding.js";
import { rerankKnowledgeResults } from "./rerank.js";

const INDEX_VERSION = 1 as const;
const VECTOR_INDEX_VERSION = 1 as const;
const MAX_FILE_BYTES = 512 * 1024;
const CHUNK_LINES = 80;
const CHUNK_OVERLAP = 10;
const IGNORED_DIRECTORIES = new Set([
  ".git",
  ".sakura",
  ".worktrees",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".cache",
  ".next",
  ".nuxt",
  "target",
  "vendor",
  ".venv",
]);
const ALLOWED_EXTENSIONS = new Set([
  ".cjs",
  ".css",
  ".go",
  ".html",
  ".java",
  ".js",
  ".json",
  ".jsx",
  ".md",
  ".mdx",
  ".mjs",
  ".py",
  ".rs",
  ".scss",
  ".sh",
  ".sql",
  ".swift",
  ".toml",
  ".ts",
  ".tsx",
  ".txt",
  ".vue",
  ".xml",
  ".yaml",
  ".yml",
]);
const ALLOWED_BASENAMES = new Set(["AGENTS.md", "Dockerfile", "Makefile", "README", "LICENSE"]);
const SENSITIVE_BASENAME = /^(?:\.env(?:\..*)?|auth(?:[._-].*)?\.json|credentials?(?:[._-].*)?\.json|models(?:[._-].*)?\.json|settings(?:[._-].*)?\.json|secrets?(?:[._-].*)?\.json|.*\.(?:key|pem|p12|pfx|crt))$/iu;
const SENSITIVE_CONTENT = /(?:api[_-]?key|access[_-]?token|auth(?:entication)?[_-]?token|password|secret|private[_-]?key)\s*["']?\s*[:=]/iu;

export interface KnowledgeChunk {
  id: string;
  path: string;
  startLine: number;
  endLine: number;
  content: string;
  hash: string;
}

export interface KnowledgeFile {
  path: string;
  hash: string;
  size: number;
  mtimeMs: number;
  chunks: KnowledgeChunk[];
}

export interface WorkspaceKnowledgeIndex {
  version: typeof INDEX_VERSION;
  workspace: string;
  workspaceKey: string;
  updatedAt: string;
  files: KnowledgeFile[];
}

export interface KnowledgeIndexResult {
  indexPath: string;
  workspace: string;
  filesIndexed: number;
  filesReused: number;
  filesRemoved: number;
  chunks: number;
  skippedFiles: number;
  embedding: KnowledgeEmbeddingStatus;
}

export interface KnowledgeSearchResult {
  path: string;
  startLine: number;
  endLine: number;
  score: number;
  excerpt: string;
  keywordScore?: number;
  semanticScore?: number;
  rank?: number;
  rerankScore?: number;
}

export interface KnowledgeSearchResponse {
  indexed: boolean;
  workspace: string;
  query: string;
  results: KnowledgeSearchResult[];
  retrieval: "keyword" | "hybrid";
  reranked: boolean;
  rerankStrategy?: "local-mmr";
  embedding: KnowledgeSearchEmbeddingStatus;
  needsReindex: boolean;
  stalePaths: string[];
  pathPrefix?: string;
  updatedAt?: string;
  message?: string;
}

export interface KnowledgeSearchOptions {
  topK?: number;
  pathPrefix?: string;
  embedding?: KnowledgeEmbeddingProvider;
}

export interface KnowledgeIndexOptions {
  embedding?: KnowledgeEmbeddingProvider;
}

export interface KnowledgeEmbeddingStatus {
  configured: boolean;
  status: "disabled" | "ready" | "fallback";
  embeddedChunks: number;
  reusedChunks: number;
  model?: string;
  dimensions?: number;
  message?: string;
}

export interface KnowledgeSearchEmbeddingStatus {
  configured: boolean;
  status: "disabled" | "used" | "fallback";
  model?: string;
  dimensions?: number;
  message?: string;
}

export interface KnowledgeStatus {
  indexed: boolean;
  workspace: string;
  indexPath: string;
  fileCount: number;
  chunkCount: number;
  needsReindex: boolean;
  stalePaths: string[];
  embeddingIndexed: boolean;
  embeddingModel?: string;
  embeddingDimensions?: number;
  updatedAt?: string;
  message?: string;
}

interface CandidateFile {
  path: string;
  size: number;
  mtimeMs: number;
  hash: string;
  content: string;
}

interface CollectionResult {
  files: CandidateFile[];
  skippedFiles: number;
}

interface KnowledgeVectorStore {
  version: typeof VECTOR_INDEX_VERSION;
  workspace: string;
  workspaceKey: string;
  embeddingModel: string;
  dimensions: number;
  updatedAt: string;
  vectors: Record<string, number[]>;
}

interface SearchCandidate {
  chunk: KnowledgeChunk;
  keywordScore: number;
  semanticScore: number;
}

export async function indexWorkspaceKnowledge(
  workspace: string,
  storeDir: string,
  options: KnowledgeIndexOptions = {},
): Promise<KnowledgeIndexResult> {
  const canonicalWorkspace = await canonicalWorkspacePath(workspace);
  const indexPath = getKnowledgeIndexPath(canonicalWorkspace, storeDir);
  const previous = await loadWorkspaceKnowledge(canonicalWorkspace, storeDir);
  const collected = await collectFiles(canonicalWorkspace);
  const previousFiles = new Map(previous?.files.map((file) => [file.path, file]) ?? []);
  const currentPaths = new Set(collected.files.map((file) => file.path));
  let filesIndexed = 0;
  let filesReused = 0;
  const files: KnowledgeFile[] = [];

  for (const candidate of collected.files) {
    const oldFile = previousFiles.get(candidate.path);
    if (oldFile?.hash === candidate.hash && oldFile.size === candidate.size) {
      files.push({ ...oldFile, mtimeMs: candidate.mtimeMs });
      filesReused += 1;
      continue;
    }

    files.push({
      path: candidate.path,
      hash: candidate.hash,
      size: candidate.size,
      mtimeMs: candidate.mtimeMs,
      chunks: chunkFile(candidate.path, candidate.hash, candidate.content),
    });
    filesIndexed += 1;
  }

  const index: WorkspaceKnowledgeIndex = {
    version: INDEX_VERSION,
    workspace: canonicalWorkspace,
    workspaceKey: workspaceKey(canonicalWorkspace),
    updatedAt: new Date().toISOString(),
    files,
  };
  await persistIndex(indexPath, index);

  const embedding = await updateKnowledgeVectors(canonicalWorkspace, storeDir, files, options.embedding);

  return {
    indexPath,
    workspace: canonicalWorkspace,
    filesIndexed,
    filesReused,
    filesRemoved: previous?.files.filter((file) => !currentPaths.has(file.path)).length ?? 0,
    chunks: files.reduce((total, file) => total + file.chunks.length, 0),
    skippedFiles: collected.skippedFiles,
    embedding,
  };
}

export async function loadWorkspaceKnowledge(workspace: string, storeDir: string): Promise<WorkspaceKnowledgeIndex | undefined> {
  const canonicalWorkspace = await canonicalWorkspacePath(workspace);
  const indexPath = getKnowledgeIndexPath(canonicalWorkspace, storeDir);
  let raw: string;
  try {
    raw = await readFile(indexPath, "utf8");
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  return isWorkspaceKnowledgeIndex(parsed)
    && parsed.workspace === canonicalWorkspace
    && parsed.workspaceKey === workspaceKey(canonicalWorkspace)
    ? parsed
    : undefined;
}

export async function searchWorkspaceKnowledge(
  workspace: string,
  storeDir: string,
  query: string,
  options: KnowledgeSearchOptions = {},
): Promise<KnowledgeSearchResponse> {
  const canonicalWorkspace = await canonicalWorkspacePath(workspace);
  const pathPrefix = normalizePathPrefix(options.pathPrefix);
  const index = await loadWorkspaceKnowledge(canonicalWorkspace, storeDir);
  if (!index) {
    return {
      indexed: false,
      workspace: canonicalWorkspace,
      query,
      results: [],
      retrieval: "keyword",
      reranked: false,
      embedding: searchEmbeddingStatus(options.embedding),
      needsReindex: true,
      stalePaths: [],
      ...(pathPrefix === undefined ? {} : { pathPrefix }),
      message: "项目知识索引尚未建立，请先调用 knowledge_index。",
    };
  }

  const stalePaths = (await findStalePaths(index)).filter((path) => isPathInPrefix(path, pathPrefix));
  const stalePathSet = new Set(stalePaths);
  const terms = tokenize(query);
  const topK = Math.min(Math.max(options.topK ?? 5, 1), 20);
  const normalizedQuery = compact(query);
  const vectorStore = options.embedding === undefined
    ? undefined
    : await loadCompatibleVectorStore(canonicalWorkspace, storeDir, options.embedding);
  let queryVector: number[] | undefined;
  let searchEmbedding = searchEmbeddingStatus(options.embedding);
  if (options.embedding !== undefined) {
    if (!vectorStore || Object.keys(vectorStore.vectors).length === 0) {
      searchEmbedding = {
        ...searchEmbedding,
        status: "fallback",
        message: "Embedding 索引尚未建立，请先调用 knowledge_index；当前使用关键词检索。",
      };
    } else {
      try {
        const vectors = await options.embedding.embed([query]);
        validateVectors(vectors, 1, vectorStore.dimensions);
        queryVector = [...(vectors[0] ?? [])];
        searchEmbedding = {
          ...searchEmbedding,
          status: "used",
          dimensions: vectorStore.dimensions,
        };
      } catch (error) {
        searchEmbedding = {
          ...searchEmbedding,
          status: "fallback",
          message: formatEmbeddingFailure(error),
        };
      }
    }
  }

  const candidates: SearchCandidate[] = [];
  for (const file of index.files) {
    if (!isPathInPrefix(file.path, pathPrefix)) continue;
    if (stalePathSet.has(file.path)) continue;
    for (const chunk of file.chunks) {
      const content = chunk.content.toLocaleLowerCase();
      const path = chunk.path.toLocaleLowerCase();
      let score = 0;
      for (const term of terms) {
        score += countOccurrences(content, term) * (term.length === 1 ? 1 : 2);
        score += countOccurrences(path, term) * 3;
      }
      if (normalizedQuery.length > 1 && compact(content).includes(normalizedQuery)) score += 5;
      const semanticScore = queryVector && vectorStore
        ? Math.max(0, cosineSimilarity(queryVector, vectorStore.vectors[chunk.hash] ?? []))
        : 0;
      if (score > 0 || semanticScore > 0) candidates.push({ chunk, keywordScore: score, semanticScore });
    }
  }

  const maxKeywordScore = candidates.reduce((maximum, candidate) => Math.max(maximum, candidate.keywordScore), 0);
  const hybrid = queryVector !== undefined;
  const results = candidates.flatMap(({ chunk, keywordScore, semanticScore }) => {
    const score = hybrid
      ? (maxKeywordScore > 0 ? (keywordScore / maxKeywordScore) * 0.4 : 0) + semanticScore * 0.6
      : keywordScore;
    if (score <= 0) return [];
    return [{
      path: chunk.path,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      score,
      excerpt: chunk.content,
      ...(hybrid ? { keywordScore, semanticScore } : {}),
    }];
  });
  results.sort((left, right) => right.score - left.score || left.path.localeCompare(right.path) || left.startLine - right.startLine);
  const rerankedResults = rerankKnowledgeResults(results, query, { topK });
  const messages = [
    ...(stalePaths.length > 0 ? ["项目知识索引已过期，请先调用 knowledge_index 再使用检索结果。"] : []),
    ...(searchEmbedding.message ? [searchEmbedding.message] : []),
  ];
  return {
    indexed: true,
    workspace: canonicalWorkspace,
    query,
    results: rerankedResults,
    retrieval: hybrid ? "hybrid" : "keyword",
    reranked: rerankedResults.length > 0,
    ...(rerankedResults.length > 0 ? { rerankStrategy: "local-mmr" as const } : {}),
    embedding: searchEmbedding,
    needsReindex: stalePaths.length > 0,
    stalePaths,
    ...(pathPrefix === undefined ? {} : { pathPrefix }),
    updatedAt: index.updatedAt,
    ...(messages.length > 0 ? { message: messages.join(" ") } : {}),
  };
}

export async function getWorkspaceKnowledgeStatus(workspace: string, storeDir: string): Promise<KnowledgeStatus> {
  const canonicalWorkspace = await canonicalWorkspacePath(workspace);
  const indexPath = getKnowledgeIndexPath(canonicalWorkspace, storeDir);
  const index = await loadWorkspaceKnowledge(canonicalWorkspace, storeDir);
  if (!index) {
    return {
      indexed: false,
      workspace: canonicalWorkspace,
      indexPath,
      fileCount: 0,
      chunkCount: 0,
      needsReindex: true,
      stalePaths: [],
      embeddingIndexed: false,
      message: "项目知识索引尚未建立，请先调用 knowledge_index。",
    };
  }
  const stalePaths = await findStalePaths(index);
  const vectors = await loadKnowledgeVectors(canonicalWorkspace, storeDir);
  return {
    indexed: true,
    workspace: canonicalWorkspace,
    indexPath,
    fileCount: index.files.length,
    chunkCount: index.files.reduce((total, file) => total + file.chunks.length, 0),
    needsReindex: stalePaths.length > 0,
    stalePaths,
    embeddingIndexed: vectors !== undefined && Object.keys(vectors.vectors).length > 0,
    ...(vectors === undefined ? {} : {
      embeddingModel: vectors.embeddingModel,
      embeddingDimensions: vectors.dimensions,
    }),
    updatedAt: index.updatedAt,
  };
}

async function findStalePaths(index: WorkspaceKnowledgeIndex): Promise<string[]> {
  const stalePaths: string[] = [];
  for (const file of index.files) {
    const absolutePath = resolve(index.workspace, file.path);
    const relativePath = relative(index.workspace, absolutePath);
    if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || relativePath.startsWith(sep)) {
      stalePaths.push(file.path);
      continue;
    }
    try {
      const fileStats = await stat(absolutePath);
      if (!fileStats.isFile() || fileStats.size !== file.size || fileStats.mtimeMs !== file.mtimeMs) stalePaths.push(file.path);
    } catch {
      stalePaths.push(file.path);
    }
  }
  return stalePaths.sort((left, right) => left.localeCompare(right));
}

function getKnowledgeIndexPath(workspace: string, storeDir: string): string {
  return join(resolve(storeDir), "knowledge", `${workspaceKey(workspace)}.json`);
}

function getKnowledgeVectorPath(workspace: string, storeDir: string): string {
  return join(resolve(storeDir), "knowledge", `${workspaceKey(workspace)}.vectors.json`);
}

async function updateKnowledgeVectors(
  workspace: string,
  storeDir: string,
  files: KnowledgeFile[],
  provider: KnowledgeEmbeddingProvider | undefined,
): Promise<KnowledgeEmbeddingStatus> {
  if (provider === undefined) {
    return { configured: false, status: "disabled", embeddedChunks: 0, reusedChunks: 0 };
  }

  const vectorPath = getKnowledgeVectorPath(workspace, storeDir);
  const previous = await loadKnowledgeVectors(workspace, storeDir);
  const compatible = previous !== undefined
    && previous.embeddingModel === provider.model
    && (provider.dimensions === undefined || provider.dimensions === previous.dimensions);
  const vectors = new Map<string, number[]>();
  let reusedChunks = 0;
  const pending: KnowledgeChunk[] = [];
  const currentChunks = files.flatMap((file) => file.chunks);
  const currentHashes = new Set(currentChunks.map((chunk) => chunk.hash));
  if (compatible && previous) {
    for (const chunk of currentChunks) {
      const vector = previous.vectors[chunk.hash];
      if (vector && isValidVector(vector, provider.dimensions ?? previous.dimensions)) {
        vectors.set(chunk.hash, [...vector]);
        reusedChunks += 1;
      } else {
        pending.push(chunk);
      }
    }
  } else {
    pending.push(...currentChunks);
  }

  let dimensions = provider.dimensions ?? (compatible ? previous?.dimensions : undefined);
  let embeddedChunks = 0;
  let failure: string | undefined;
  const batchSize = provider.batchSize ?? 32;
  for (let start = 0; start < pending.length; start += batchSize) {
    const batch = pending.slice(start, start + batchSize);
    try {
      const embedded = await provider.embed(batch.map((chunk) => chunk.content));
      dimensions = validateVectors(embedded, batch.length, dimensions);
      batch.forEach((chunk, index) => {
        const vector = embedded[index];
        if (!vector) throw new Error("Embedding provider returned a missing vector");
        vectors.set(chunk.hash, [...vector]);
      });
      embeddedChunks += batch.length;
    } catch (error) {
      failure = formatEmbeddingFailure(error);
      break;
    }
  }

  if (dimensions !== undefined) {
    const storedVectors = Object.fromEntries(
      [...vectors.entries()].filter(([hash]) => currentHashes.has(hash)),
    );
    await persistKnowledgeVectors(vectorPath, {
      version: VECTOR_INDEX_VERSION,
      workspace,
      workspaceKey: workspaceKey(workspace),
      embeddingModel: provider.model,
      dimensions,
      updatedAt: new Date().toISOString(),
      vectors: storedVectors,
    });
  }

  return {
    configured: true,
    status: failure ? "fallback" : "ready",
    embeddedChunks,
    reusedChunks,
    model: provider.model,
    ...(dimensions === undefined ? {} : { dimensions }),
    ...(failure ? { message: failure } : {}),
  };
}

async function loadCompatibleVectorStore(
  workspace: string,
  storeDir: string,
  provider: KnowledgeEmbeddingProvider,
): Promise<KnowledgeVectorStore | undefined> {
  const vectors = await loadKnowledgeVectors(workspace, storeDir);
  if (!vectors || vectors.embeddingModel !== provider.model) return undefined;
  if (provider.dimensions !== undefined && vectors.dimensions !== provider.dimensions) return undefined;
  return vectors;
}

async function loadKnowledgeVectors(workspace: string, storeDir: string): Promise<KnowledgeVectorStore | undefined> {
  const canonicalWorkspace = await canonicalWorkspacePath(workspace);
  const vectorPath = getKnowledgeVectorPath(canonicalWorkspace, storeDir);
  let raw: string;
  try {
    raw = await readFile(vectorPath, "utf8");
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  return isKnowledgeVectorStore(parsed)
    && parsed.workspace === canonicalWorkspace
    && parsed.workspaceKey === workspaceKey(canonicalWorkspace)
    ? parsed
    : undefined;
}

async function persistKnowledgeVectors(vectorPath: string, vectors: KnowledgeVectorStore): Promise<void> {
  const directory = dirname(vectorPath);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const temporaryPath = `${vectorPath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(vectors)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(temporaryPath, 0o600);
  await rename(temporaryPath, vectorPath);
  await chmod(vectorPath, 0o600);
}

function searchEmbeddingStatus(provider: KnowledgeEmbeddingProvider | undefined): KnowledgeSearchEmbeddingStatus {
  if (provider === undefined) return { configured: false, status: "disabled" };
  return {
    configured: true,
    status: "fallback",
    model: provider.model,
    ...(provider.dimensions === undefined ? {} : { dimensions: provider.dimensions }),
  };
}

function validateVectors(
  vectors: readonly number[][],
  expectedCount: number,
  expectedDimensions: number | undefined,
): number {
  if (vectors.length !== expectedCount) throw new Error("Embedding provider returned an invalid vector count");
  const dimensions = expectedDimensions ?? vectors[0]?.length;
  if (!dimensions || vectors.some((vector) => !isValidVector(vector, dimensions))) {
    throw new Error("Embedding provider returned vectors with inconsistent dimensions");
  }
  return dimensions;
}

function isValidVector(vector: readonly number[], dimensions: number): boolean {
  return vector.length === dimensions && vector.every((value) => typeof value === "number" && Number.isFinite(value));
}

function cosineSimilarity(left: readonly number[], right: readonly number[]): number {
  if (left.length === 0 || left.length !== right.length) return 0;
  let dot = 0;
  let leftMagnitude = 0;
  let rightMagnitude = 0;
  for (let index = 0; index < left.length; index += 1) {
    const leftValue = left[index] ?? 0;
    const rightValue = right[index] ?? 0;
    dot += leftValue * rightValue;
    leftMagnitude += leftValue ** 2;
    rightMagnitude += rightValue ** 2;
  }
  if (leftMagnitude === 0 || rightMagnitude === 0) return 0;
  return dot / Math.sqrt(leftMagnitude * rightMagnitude);
}

function formatEmbeddingFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `Embedding 检索不可用，已回退关键词检索：${message.replace(/Bearer\s+\S+/giu, "Bearer [REDACTED]").slice(0, 240)}`;
}

function normalizePathPrefix(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  let normalized = value.trim().replaceAll("\\", "/");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  normalized = normalized.replace(/\/+$/u, "");
  if (!normalized || normalized === ".") return undefined;
  if (normalized.startsWith("/") || /^[A-Za-z]:\//u.test(normalized) || normalized.split("/").some((segment) => segment === "..")) {
    throw new Error("Knowledge pathPrefix must be a relative path within the workspace");
  }
  return normalized;
}

function isPathInPrefix(path: string, prefix: string | undefined): boolean {
  return prefix === undefined || path === prefix || path.startsWith(`${prefix}/`);
}

function workspaceKey(workspace: string): string {
  return createHash("sha256").update(workspace).digest("hex").slice(0, 32);
}

async function canonicalWorkspacePath(workspace: string): Promise<string> {
  const resolved = resolve(workspace);
  const canonical = await realpath(resolved);
  const workspaceStats = await stat(canonical);
  if (!workspaceStats.isDirectory()) throw new Error(`Knowledge workspace is not a directory: ${resolved}`);
  return canonical;
}

async function collectFiles(workspace: string): Promise<CollectionResult> {
  const files: CandidateFile[] = [];
  let skippedFiles = 0;
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        skippedFiles += 1;
        continue;
      }
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(entry.name)) {
          skippedFiles += 1;
          continue;
        }
        await visit(join(directory, entry.name));
        continue;
      }
      if (!entry.isFile()) {
        skippedFiles += 1;
        continue;
      }
      if (!isIndexableFile(entry.name)) {
        skippedFiles += 1;
        continue;
      }
      const absolutePath = join(directory, entry.name);
      const fileStats = await stat(absolutePath);
      if (fileStats.size > MAX_FILE_BYTES) {
        skippedFiles += 1;
        continue;
      }
      const buffer = await readFile(absolutePath);
      if (buffer.includes(0)) {
        skippedFiles += 1;
        continue;
      }
      const content = buffer.toString("utf8");
      if (SENSITIVE_CONTENT.test(content)) {
        skippedFiles += 1;
        continue;
      }
      files.push({
        path: normalizeRelativePath(relative(workspace, absolutePath)),
        size: fileStats.size,
        mtimeMs: fileStats.mtimeMs,
        hash: createHash("sha256").update(buffer).digest("hex"),
        content,
      });
    }
  };
  await visit(workspace);
  return { files, skippedFiles };
}

function isIndexableFile(name: string): boolean {
  if (SENSITIVE_BASENAME.test(name)) return false;
  return ALLOWED_BASENAMES.has(name) || ALLOWED_EXTENSIONS.has(extname(name).toLocaleLowerCase());
}

function normalizeRelativePath(path: string): string {
  return path.split(sep).join("/");
}

function chunkFile(path: string, fileHash: string, content: string): KnowledgeChunk[] {
  const normalized = content.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const lines = normalized.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.length === 0) return [];
  const chunks: KnowledgeChunk[] = [];
  for (let start = 0; start < lines.length; start += CHUNK_LINES - CHUNK_OVERLAP) {
    const end = Math.min(start + CHUNK_LINES, lines.length);
    const chunkContent = lines.slice(start, end).join("\n");
    const startLine = start + 1;
    const endLine = end;
    chunks.push({
      id: createHash("sha256").update(`${path}:${fileHash}:${startLine}:${endLine}`).digest("hex").slice(0, 24),
      path,
      startLine,
      endLine,
      content: chunkContent,
      hash: createHash("sha256").update(chunkContent).digest("hex"),
    });
    if (end === lines.length) break;
  }
  return chunks;
}

async function persistIndex(indexPath: string, index: WorkspaceKnowledgeIndex): Promise<void> {
  const directory = dirname(indexPath);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const temporaryPath = `${indexPath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(index)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(temporaryPath, 0o600);
  await rename(temporaryPath, indexPath);
  await chmod(indexPath, 0o600);
}

function tokenize(value: string): string[] {
  const tokens = value.toLocaleLowerCase().match(/[a-z0-9_./:@-]+|\p{Script=Han}/gu) ?? [];
  return [...new Set(tokens.filter((token) => token.length > 0))];
}

function compact(value: string): string {
  return value.toLocaleLowerCase().replace(/\s+/gu, "");
}

function countOccurrences(value: string, term: string): number {
  let count = 0;
  let position = 0;
  while (true) {
    const found = value.indexOf(term, position);
    if (found === -1) return count;
    count += 1;
    position = found + Math.max(term.length, 1);
  }
}

function isMissingFile(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

function isWorkspaceKnowledgeIndex(value: unknown): value is WorkspaceKnowledgeIndex {
  if (!isRecord(value) || value.version !== INDEX_VERSION || typeof value.workspace !== "string" || typeof value.workspaceKey !== "string" || !Array.isArray(value.files)) return false;
  return value.files.every((file) => {
    if (!isRecord(file) || typeof file.path !== "string" || typeof file.hash !== "string" || typeof file.size !== "number" || typeof file.mtimeMs !== "number" || !Array.isArray(file.chunks)) return false;
    return file.chunks.every((chunk) => isRecord(chunk)
      && typeof chunk.id === "string"
      && typeof chunk.path === "string"
      && typeof chunk.startLine === "number"
      && typeof chunk.endLine === "number"
      && typeof chunk.content === "string"
      && typeof chunk.hash === "string");
  });
}

function isKnowledgeVectorStore(value: unknown): value is KnowledgeVectorStore {
  if (!isRecord(value)
    || value.version !== VECTOR_INDEX_VERSION
    || typeof value.workspace !== "string"
    || typeof value.workspaceKey !== "string"
    || typeof value.embeddingModel !== "string"
    || typeof value.dimensions !== "number"
    || !Number.isInteger(value.dimensions)
    || value.dimensions < 1
    || Array.isArray(value.vectors)) {
    return false;
  }
  const vectors = value.vectors as unknown;
  if (!isRecord(vectors)) return false;
  return Object.values(vectors).every((vector) => Array.isArray(vector) && isValidVector(vector, value.dimensions as number));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
