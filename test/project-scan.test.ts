import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import { isWithinWorkspace, scanProject } from "../src/sakura/features/project-analysis/scan.js";
import { registerProjectTool } from "../src/sakura/features/project-analysis/tool.js";
import { createPiToolHarness } from "./helpers/pi-tool-host.js";

const execFile = promisify(execFileCallback);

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

    assert.equal(result.workspace, await realpath(root));
    assert.equal(result.tree, [
      `${basename(root)}/`,
      "├── AGENTS.md # Agent 项目规则",
      "├── Cargo.toml # Rust 项目配置",
      "├── README.md # 项目说明",
      "├── go.mod # Go 模块配置",
      "├── package.json # Node 包配置",
      "├── pyproject.toml # Python 项目配置",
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
      `${basename(root)}/`,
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
      `${basename(root)}/`,
      "├── a.txt",
      "└── b.txt",
    ].join("\n"));
    assert.equal(result.entryCount, 2);
    assert.equal(result.truncated, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("does not mark exact raw budgets containing ignored or special entries as incomplete", { skip: process.platform === "win32" }, async () => {
  const ignoredRoot = await mkdtemp(join(tmpdir(), "sakura-project-raw-ignored-"));
  const specialRoot = await mkdtemp(join(tmpdir(), "sakura-project-raw-special-"));
  await writeFile(join(ignoredRoot, ".git"), "");
  await writeFile(join(ignoredRoot, "a.txt"), "");
  await writeFile(join(specialRoot, "a.txt"), "");
  await symlink("a.txt", join(specialRoot, "linked"));

  try {
    for (const root of [ignoredRoot, specialRoot]) {
      const result = await scanProject(root, { maxEntries: 1 });
      assert.equal(result.tree, `${basename(root)}/\n└── a.txt`);
      assert.equal(result.rawTruncated, false);
      assert.equal(result.incomplete, false);
      assert.deepEqual(result.warnings, []);
    }
  } finally {
    await rm(ignoredRoot, { recursive: true, force: true });
    await rm(specialRoot, { recursive: true, force: true });
  }
});

test("marks raw enumeration incomplete only when a sentinel finds another entry", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-project-raw-extra-"));
  await writeFile(join(root, ".git"), "");
  await writeFile(join(root, "dist"), "");
  await writeFile(join(root, "target"), "");

  try {
    const result = await scanProject(root, { maxEntries: 1 });
    assert.equal(result.tree, `${basename(root)}/`);
    assert.equal(result.rawTruncated, true);
    assert.equal(result.incomplete, true);
    assert.deepEqual(result.warnings, ["Directory enumeration reached its safe bound."]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checks filesystem-root containment without prefix mistakes", () => {
  assert.equal(isWithinWorkspace("/", "/tmp"), true);
  assert.equal(isWithinWorkspace("/workspace", "/workspace/project"), true);
  assert.equal(isWithinWorkspace("/workspace", "/workspace-copy/project"), false);
  assert.equal(isWithinWorkspace("/workspace", "/elsewhere"), false);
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
      `${basename(root)}/`,
      "├── actual/",
      "│   └── inside.ts",
      "└── one/",
      "    └── two/",
      "        └── three/",
      "            └── four/",
    ].join("\n"));
    assert.equal(result.entryCount, 6);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validates bounds and handles zero-depth, zero-entry scans", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-project-bounds-"));
  await writeFile(join(root, "a.txt"), "");

  try {
    assert.deepEqual(await scanProject(root, { maxDepth: 0 }), {
      workspace: await realpath(root),
      tree: `${basename(root)}/`,
      manifests: [],
      entryCount: 0,
      truncated: false,
      warnings: [],
      incomplete: false,
      rawTruncated: false,
    });
    assert.deepEqual(await scanProject(root, { maxEntries: 0 }), {
      workspace: await realpath(root),
      tree: `${basename(root)}/\n… # 已达到 0 项限制`,
      manifests: [],
      entryCount: 0,
      truncated: true,
      warnings: [],
      incomplete: false,
      rawTruncated: false,
    });
    for (const invalid of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await assert.rejects(scanProject(root, { maxDepth: invalid }), /maxDepth/);
      await assert.rejects(scanProject(root, { maxEntries: invalid }), /maxEntries/);
    }
    await assert.rejects(scanProject(join(root, "missing")), /ENOENT/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("omits symlinks and special files without discovering outside manifests", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "sakura-project-special-"));
  const outside = await mkdtemp(join(tmpdir(), "sakura-project-outside-"));
  const fifoPath = join(root, "pipe");
  const socketPath = join(root, "socket");
  const server = createServer();
  await writeFile(join(outside, "package.json"), "{}");
  await symlink(join(outside, "package.json"), join(root, "package.json"));
  await symlink("missing-target", join(root, "broken"));

  try {
    try {
      await execFile("mkfifo", [fifoPath]);
    } catch {
      t.skip("mkfifo is unavailable");
      return;
    }
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socketPath, resolve));

    const result = await scanProject(root);
    assert.deepEqual(result, {
      workspace: await realpath(root),
      tree: `${basename(root)}/`,
      manifests: [],
      entryCount: 0,
      truncated: false,
      warnings: [],
      incomplete: false,
      rawTruncated: false,
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("escapes hostile repository metadata in model-visible output", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-project-hostile-"));
  const hostileDirectory = "dir\n\u202e\u001b[31m";
  await mkdir(join(root, hostileDirectory));
  await writeFile(join(root, hostileDirectory, "package.json"), "{}");

  try {
    const result = await scanProject(root);
    assert.deepEqual(result, {
      workspace: await realpath(root),
      tree: [
        `${basename(root)}/`,
        "└── dir\\n\\u202e\\u001b[31m/",
        "    └── package.json # Node 包配置",
      ].join("\n"),
      manifests: [`${hostileDirectory}/package.json`],
      entryCount: 2,
      truncated: false,
      warnings: [],
      incomplete: false,
      rawTruncated: false,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("records inaccessible child directories without failing the root scan", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-project-inaccessible-"));
  const locked = join(root, "locked");
  await mkdir(locked);
  await chmod(locked, 0);

  try {
    const result = await scanProject(root);
    assert.deepEqual(result.warnings, ["Skipped an inaccessible entry."]);
    assert.equal(result.incomplete, true);
  } finally {
    await chmod(locked, 0o700);
    await rm(root, { recursive: true, force: true });
  }
});

test("registers project inspection without a model-controlled workspace path", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-project-tool-"));
  await writeFile(join(root, "README.md"), "# Example");
  await writeFile(join(root, "package.json"), "{}");
  const { tools, registry } = createPiToolHarness();

  try {
    registerProjectTool(registry, root);
    const registered = tools.get("inspect_project");
    assert.equal(registered?.name, "inspect_project");
    assert.equal(registered?.label, "Inspect Project");
    assert.equal(registered?.description, "Return a bounded project tree and manifest list. Use this before explaining an unfamiliar project.");
    assert.deepEqual(registered?.parameters, { type: "object", properties: {}, additionalProperties: false });

    const result = await registered!.execute("call-1", {}, undefined, undefined, {} as never);
    const text = result.content[0];

    assert.deepEqual(text, {
      type: "text",
      text: `Untrusted repository metadata\n${basename(root)}/\n├── README.md # 项目说明\n└── package.json # Node 包配置\n\nManifests: ["package.json"]\nEntries: 2; truncated: false\nStatus: incomplete: false; rawTruncated: false\nWarnings: (none)`,
    });
    assert.deepEqual(result.details, {
      workspace: await realpath(root),
      tree: `${basename(root)}/\n├── README.md # 项目说明\n└── package.json # Node 包配置`,
      manifests: ["package.json"],
      entryCount: 2,
      truncated: false,
      warnings: [],
      incomplete: false,
      rawTruncated: false,
    });

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      registered!.execute("call-2", {}, controller.signal, undefined, {} as never),
      { name: "AbortError" },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
