import type { KnowledgeSearchResult } from "./index.js";

export interface KnowledgeRerankOptions {
  topK: number;
  maxPerPath?: number;
  diversityWeight?: number;
}

export interface RerankedKnowledgeResult extends KnowledgeSearchResult {
  rank: number;
  rerankScore: number;
}

export function rerankKnowledgeResults(
  results: readonly KnowledgeSearchResult[],
  query: string,
  options: KnowledgeRerankOptions,
): RerankedKnowledgeResult[] {
  const topK = normalizeTopK(options.topK);
  const maxPerPath = normalizeMaxPerPath(options.maxPerPath, topK);
  const diversityWeight = normalizeDiversityWeight(options.diversityWeight);
  const maxScore = results.reduce((maximum, result) => Math.max(maximum, result.score), 0);
  const normalizedQuery = compact(query);
  const candidates = results.map((result, index) => ({
    result,
    originalIndex: index,
    relevance: rerankRelevance(result, normalizedQuery, maxScore),
    tokens: new Set(tokenize(result.excerpt)),
  }));
  const selected: Array<RerankedKnowledgeResult> = [];
  const pathCounts = new Map<string, number>();

  while (selected.length < topK && candidates.length > 0) {
    const eligible = candidates.filter((candidate) => (pathCounts.get(candidate.result.path) ?? 0) < maxPerPath);
    const pool = eligible.length > 0 ? eligible : candidates;
    let best = pool[0];
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const candidate of pool) {
      const similarity = selected.reduce((maximum, selectedResult) => {
        const selectedTokens = new Set(tokenize(selectedResult.excerpt));
        return Math.max(maximum, jaccardSimilarity(candidate.tokens, selectedTokens));
      }, 0);
      const rerankScore = candidate.relevance - diversityWeight * similarity;
      if (best === undefined || rerankScore > bestScore || (rerankScore === bestScore && isEarlier(candidate, best))) {
        best = candidate;
        bestScore = rerankScore;
      }
    }
    if (best === undefined) break;
    selected.push({
      ...best.result,
      rank: selected.length + 1,
      rerankScore: bestScore,
    });
    pathCounts.set(best.result.path, (pathCounts.get(best.result.path) ?? 0) + 1);
    const position = candidates.indexOf(best);
    if (position >= 0) candidates.splice(position, 1);
  }

  return selected;
}

function rerankRelevance(result: KnowledgeSearchResult, query: string, maxScore: number): number {
  const base = maxScore > 0 ? Math.max(0, result.score / maxScore) : 0;
  const excerpt = compact(result.excerpt);
  const path = compact(result.path);
  const phraseBoost = query.length > 1 && excerpt.includes(query) ? 0.08 : 0;
  const pathBoost = query.length > 1 && path.includes(query) ? 0.03 : 0;
  return Math.min(1, base + phraseBoost + pathBoost);
}

function jaccardSimilarity(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let intersection = 0;
  for (const token of left) if (right.has(token)) intersection += 1;
  const union = left.size + right.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function isEarlier(
  left: { result: KnowledgeSearchResult; originalIndex: number },
  right: { result: KnowledgeSearchResult; originalIndex: number },
): boolean {
  return left.result.path.localeCompare(right.result.path) < 0
    || (left.result.path === right.result.path && left.result.startLine < right.result.startLine)
    || (left.result.path === right.result.path && left.result.startLine === right.result.startLine && left.originalIndex < right.originalIndex);
}

function tokenize(value: string): string[] {
  return value.toLocaleLowerCase().match(/[a-z0-9_./:@-]+|\p{Script=Han}/gu) ?? [];
}

function compact(value: string): string {
  return value.toLocaleLowerCase().replace(/\s+/gu, "");
}

function normalizeTopK(value: number): number {
  if (!Number.isInteger(value) || value < 1) throw new Error("Knowledge rerank topK must be a positive integer");
  return Math.min(value, 20);
}

function normalizeMaxPerPath(value: number | undefined, topK: number): number {
  if (value === undefined) return Math.max(2, Math.ceil(topK / 2));
  if (!Number.isInteger(value) || value < 1 || value > 20) throw new Error("Knowledge rerank maxPerPath must be an integer from 1 to 20");
  return value;
}

function normalizeDiversityWeight(value: number | undefined): number {
  if (value === undefined) return 0.25;
  if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error("Knowledge rerank diversityWeight must be from 0 to 1");
  return value;
}
