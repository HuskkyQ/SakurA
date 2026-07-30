import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

import { scanProject } from "../src/project-analysis/scan.js";
import { registerProjectTool } from "../src/project-analysis/tool.js";

test("scans a bounded project tree with annotations and manifests", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-project-scan-"));
  await mkdir(join(root, "src"));
  await mkdir(join(root, "node_modules", "ignored"), { recursive: true });
  await writeFile(join(root, "README.md"), "# Example");
  await writeFile(join(root, "package.json"), "{}");
  await writeFile(join(root, "src", "main.ts"), "export {};\n");
  await writeFile(join(root, "node_modules", "ignored", "index.js"), "");

  try {
    const result = await scanProject(root);

    assert.equal(result.workspace, root);
    assert.match(result.tree, new RegExp(`${root.split("/").at(-1)!}/`));
    assert.match(result.tree, /README\.md # 项目说明/);
    assert.match(result.tree, /package\.json # Node 包配置/);
    assert.match(result.tree, /src\//);
    assert.match(result.tree, /main\.ts/);
    assert.doesNotMatch(result.tree, /node_modules/);
    assert.deepEqual(result.manifests, ["package.json"]);
    assert.equal(result.truncated, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("marks a scan as truncated once its entry limit is reached", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-project-limit-"));
  await writeFile(join(root, "a.txt"), "");
  await writeFile(join(root, "b.txt"), "");

  try {
    const result = await scanProject(root, { maxEntries: 1 });

    assert.equal(result.entryCount, 1);
    assert.equal(result.truncated, true);
    assert.match(result.tree, /… # 已达到 1 项限制/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("registers project inspection without a model-controlled workspace path", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-project-tool-"));
  await writeFile(join(root, "README.md"), "# Example");
  let registered: ToolDefinition | undefined;
  const pi = { registerTool(tool: ToolDefinition) { registered = tool; } };

  try {
    registerProjectTool(pi as never, root);
    assert.equal(registered?.name, "inspect_project");
    assert.equal(registered?.description, "Return a bounded project tree and manifest list. Use this before explaining an unfamiliar project.");
    assert.deepEqual(registered?.parameters, { type: "object", properties: {}, additionalProperties: false });

    const result = await registered!.execute("call-1", {}, undefined, undefined, {} as never);
    const text = result.content[0];

    assert.equal(text?.type, "text");
    assert.match(text?.type === "text" ? text.text : "", /README\.md # 项目说明/);
    assert.deepEqual(result.details, {
      workspace: root,
      tree: (result.details as { tree: string }).tree,
      manifests: [],
      entryCount: 1,
      truncated: false,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
