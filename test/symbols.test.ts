import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { indexProjectSymbols, renderSymbolIndex, SymbolIndexCache } from "../src/project-analysis/symbols.js";
import { registerSymbolTool } from "../src/project-analysis/symbol-tool.js";

async function createSymbolFixture() {
  const root = await mkdtemp(join(tmpdir(), "sakura-symbols-"));
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "node_modules"), { recursive: true });
  await writeFile(join(root, "src", "main.ts"), [
    'import { helper } from "./lib.js";',
    "export interface Config { enabled: boolean; }",
    "export function main(): string { return helper(); }",
  ].join("\n"));
  await writeFile(join(root, "src", "lib.ts"), [
    "export const helper = (): string => \"ok\";",
    "class Hidden {}",
  ].join("\n"));
  await writeFile(join(root, "node_modules", "ignored.ts"), "export function ignored() {}\n");
  return root;
}

test("indexes bounded TypeScript symbols and resolves relative import edges", async () => {
  const root = await createSymbolFixture();
  try {
    const result = await indexProjectSymbols(root);
    assert.equal(result.truncated, false);
    assert.deepEqual(result.files, ["src/lib.ts", "src/main.ts"]);
    assert.deepEqual(result.symbols.map(({ file, name, kind, exported }) => ({ file, name, kind, exported })), [
      { file: "src/lib.ts", name: "helper", kind: "variable", exported: true },
      { file: "src/lib.ts", name: "Hidden", kind: "class", exported: false },
      { file: "src/main.ts", name: "Config", kind: "interface", exported: true },
      { file: "src/main.ts", name: "main", kind: "function", exported: true },
    ]);
    assert.deepEqual(result.dependencyEdges, [{ from: "src/main.ts", to: "src/lib.ts" }]);
    assert.deepEqual(result.callEdges, [{ from: "src/main.ts:main", to: "src/lib.ts:helper" }]);
    assert.match(renderSymbolIndex(result), /符号索引/);
    assert.match(renderSymbolIndex(result), /main/);
    assert.match(renderSymbolIndex(result), /src\/main\.ts.*src\/lib\.ts/u);
    assert.match(renderSymbolIndex(result), /调用关系：[\s\S]*src\/main\.ts:main -> src\/lib\.ts:helper/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("filters symbols by a safe relative path and query without following symlinked files", async () => {
  const root = await createSymbolFixture();
  const outside = await mkdtemp(join(tmpdir(), "sakura-symbols-outside-"));
  try {
    await writeFile(join(outside, "secret.ts"), "export const secret = \"outside\";\n");
    await symlink(join(outside, "secret.ts"), join(root, "src", "linked.ts"));
    const result = await indexProjectSymbols(root, { pathPrefix: "src", query: "main" });
    assert.deepEqual(result.symbols.map(({ name }) => name), ["main"]);
    assert.ok(result.files.includes("src/main.ts"));
    assert.ok(!result.files.includes("src/linked.ts"));
    await assert.rejects(indexProjectSymbols(root, { pathPrefix: "../outside" }), /pathPrefix/i);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("reports deterministic truncation and tool output for symbol inspection", async () => {
  const root = await createSymbolFixture();
  try {
    const result = await indexProjectSymbols(root, { maxFiles: 1 });
    assert.equal(result.truncated, true);

    const registered = new Map<string, { execute: (...args: never[]) => Promise<{ content: Array<{ type: string; text?: string }>; details?: unknown }> }>();
    registerSymbolTool({
      registerTool(tool: { name: string; execute: (...args: never[]) => Promise<{ content: Array<{ type: string; text?: string }>; details?: unknown }> }) {
        registered.set(tool.name, tool);
      },
    } as never, root);
    const tool = registered.get("inspect_symbols");
    assert.ok(tool);
    const toolResult = await tool.execute(undefined as never, {} as never);
    assert.match(toolResult.content[0]?.text ?? "", /符号索引/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reuses unchanged files and invalidates changed and removed files", async () => {
  const root = await createSymbolFixture();
  const cache = new SymbolIndexCache();
  try {
    const first = await indexProjectSymbols(root, { cache });
    assert.deepEqual(first.cacheStats, { reusedFiles: 0, reindexedFiles: 2, removedFiles: 0 });

    const second = await indexProjectSymbols(root, { cache });
    assert.deepEqual(second.cacheStats, { reusedFiles: 2, reindexedFiles: 0, removedFiles: 0 });

    await writeFile(join(root, "src", "lib.ts"), "export const replacement = (): string => \"changed\";\n");
    const future = new Date(Date.now() + 10_000);
    await utimes(join(root, "src", "lib.ts"), future, future);
    const changed = await indexProjectSymbols(root, { cache });
    assert.deepEqual(changed.cacheStats, { reusedFiles: 1, reindexedFiles: 1, removedFiles: 0 });
    assert.ok(changed.symbols.some(({ name }) => name === "replacement"));
    assert.ok(!changed.symbols.some(({ name }) => name === "helper"));

    await rm(join(root, "src", "main.ts"));
    const removed = await indexProjectSymbols(root, { cache });
    assert.deepEqual(removed.cacheStats, { reusedFiles: 1, reindexedFiles: 0, removedFiles: 1 });
    assert.ok(!removed.files.includes("src/main.ts"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
