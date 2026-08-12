import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { MULTI_AGENT_HARD_LIMITS } from "../src/sakura/features/multi-agent/config.js";
import { normalizeBatchResults, normalizeSubagentResult } from "../src/sakura/features/multi-agent/normalize.js";
import { formatTaskEnvelope, ROLE_PROMPTS } from "../src/sakura/features/multi-agent/prompts.js";
import type { ModelSelection, SubagentResult, ValidatedSubagentTask } from "../src/sakura/features/multi-agent/types.js";

const task: ValidatedSubagentTask = { id: "s1", role: "scout", task: "inspect", dependsOn: [] };
const selection: ModelSelection = { tier: "light", model: "test/model", thinking: "low", reason: "automatic difficulty" };
const usage = { turns: 1, tokens: 20, elapsedMs: 10 };

test("normalizes workspace evidence and redacts secrets", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-normalize-"));
  const workspace = join(root, "workspace");
  const file = join(workspace, "src", "a.ts");
  await mkdir(join(workspace, "src"), { recursive: true });
  await writeFile(file, "export const a = 1;\n");
  try {
    const result = await normalizeSubagentResult({
      rawText: JSON.stringify({ summary: "API_KEY=secret-123456789", evidence: [{ file, reason: "entry" }], risks: [], recommendations: [] }),
      task, selection, usage, workspace,
    });
    assert.equal(result.evidence[0]?.file, "src/a.ts");
    assert.doesNotMatch(result.summary, /secret-123456789/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects invalid schema, parent traversal, and symlink escape", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-normalize-escape-"));
  const workspace = join(root, "workspace");
  const outside = join(root, "outside.ts");
  await mkdir(workspace, { recursive: true });
  await writeFile(outside, "secret\n");
  await symlink(outside, join(workspace, "link.ts"));
  try {
    await assert.rejects(normalizeSubagentResult({ rawText: "{}", task, selection, usage, workspace }), /schema/i);
    for (const file of ["../outside.ts", join(workspace, "link.ts")]) {
      await assert.rejects(normalizeSubagentResult({
        rawText: JSON.stringify({ summary: "x", evidence: [{ file, reason: "x" }], risks: [], recommendations: [] }),
        task, selection, usage, workspace,
      }), /workspace/i);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps individual and aggregate results under byte caps", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-normalize-cap-"));
  try {
    const result = await normalizeSubagentResult({
      rawText: JSON.stringify({ summary: "x".repeat(40_000), evidence: [], risks: [], recommendations: ["y".repeat(20_000)] }),
      task, selection, usage, workspace,
    });
    assert.equal(result.truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") <= MULTI_AGENT_HARD_LIMITS.resultBytes);
    const many = Array.from({ length: 6 }, (_, index): SubagentResult => ({ ...result, taskId: `s${index}`, summary: "z".repeat(12_000), truncated: true }));
    const bounded = normalizeBatchResults(many);
    assert.ok(Buffer.byteLength(JSON.stringify(bounded), "utf8") <= MULTI_AGENT_HARD_LIMITS.batchResultBytes);
    assert.equal(bounded.length, 6);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("formats a fixed read-only Task Envelope without child histories", () => {
  const envelope = formatTaskEnvelope(task, [], MULTI_AGENT_HARD_LIMITS.tiers.light);
  assert.match(ROLE_PROMPTS.scout, /read-only/i);
  assert.match(envelope, /priorResults/);
  assert.doesNotMatch(envelope, /messageHistory|messages/);
});
