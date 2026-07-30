import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

import { scanProject } from "../src/project-analysis/scan.js";
import { registerProjectTool } from "../src/project-analysis/tool.js";

test("scans a deterministic project tree with annotations and manifests", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-project-scan-"));
  await mkdir(join(root, "src"));
  await writeFile(join(root, "AGENTS.md"), "# Rules");
  await writeFile(join(root, "Cargo.toml"), "");
  await writeFile(join(root, "go.mod"), "");
  await writeFile(join(root, "README.md"), "# Example");
  await writeFile(join(root, "package.json"), "{}");
  await writeFile(join(root, "pyproject.toml"), "");
  await writeFile(join(root, "src", "main.ts"), "export {};\n");
  await writeFile(join(root, "dist"), "ignored file");
  await symlink("README.md", join(root, "node_modules"));

  try {
    const result = await scanProject(root);

    assert.equal(result.workspace, root);
    assert.equal(result.tree, [
      `${root.split("/").at(-1)!}/`,
      "├── AGENTS.md # Agent 项目规则",
      "├── Cargo.toml # Rust 项目配置",
      "├── go.mod # Go 模块配置",
      "├── package.json # Node 包配置",
      "├── pyproject.toml # Python 项目配置",
      "├── README.md # 项目说明",
      "└── src/",
      "    └── main.ts",
    ].join("\n"));
    assert.deepEqual(result.manifests, ["Cargo.toml", "go.mod", "package.json", "pyproject.toml"]);
    assert.equal(result.entryCount, 8);
    assert.equal(result.truncated, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("marks a nested scan as truncated at the active tree prefix", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-project-limit-"));
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "a.txt"), "");
  await writeFile(join(root, "src", "b.txt"), "");

  try {
    const result = await scanProject(root, { maxEntries: 2 });

    assert.equal(result.tree, [
      `${root.split("/").at(-1)!}/`,
      "└── src/",
      "    ├── a.txt",
      "    … # 已达到 2 项限制",
    ].join("\n"));
    assert.equal(result.entryCount, 2);
    assert.equal(result.truncated, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("does not mark an exact entry-limit fit as truncated", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-project-exact-limit-"));
  await writeFile(join(root, "a.txt"), "");
  await writeFile(join(root, "b.txt"), "");

  try {
    const result = await scanProject(root, { maxEntries: 2 });

    assert.equal(result.tree, [
      `${root.split("/").at(-1)!}/`,
      "├── a.txt",
      "└── b.txt",
    ].join("\n"));
    assert.equal(result.entryCount, 2);
    assert.equal(result.truncated, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("stops at the configured depth and does not follow symlink directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-project-depth-"));
  await mkdir(join(root, "one", "two", "three", "four", "five"), { recursive: true });
  await writeFile(join(root, "one", "two", "three", "four", "five", "hidden.ts"), "");
  await mkdir(join(root, "actual"));
  await writeFile(join(root, "actual", "inside.ts"), "");
  await symlink("actual", join(root, "linked"));

  try {
    const result = await scanProject(root, { maxDepth: 4 });

    assert.equal(result.tree, [
      `${root.split("/").at(-1)!}/`,
      "├── actual/",
      "│   └── inside.ts",
      "├── linked",
      "└── one/",
      "    └── two/",
      "        └── three/",
      "            └── four/",
    ].join("\n"));
    assert.equal(result.entryCount, 7);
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
    assert.equal(registered?.label, "Inspect Project");
    assert.equal(registered?.description, "Return a bounded project tree and manifest list. Use this before explaining an unfamiliar project.");
    assert.deepEqual(registered?.parameters, { type: "object", properties: {}, additionalProperties: false });

    const result = await registered!.execute("call-1", {}, undefined, undefined, {} as never);
    const text = result.content[0];

    assert.deepEqual(text, {
      type: "text",
      text: `${root.split("/").at(-1)!}/\n└── README.md # 项目说明\n\nManifests: (none)\nEntries: 1; truncated: false`,
    });
    assert.deepEqual(result.details, {
      workspace: root,
      tree: `${root.split("/").at(-1)!}/\n└── README.md # 项目说明`,
      manifests: [],
      entryCount: 1,
      truncated: false,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
