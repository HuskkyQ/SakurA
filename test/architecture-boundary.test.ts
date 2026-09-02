import assert from "node:assert/strict";
import { access, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const capabilityDirectories = [
  "git",
  "knowledge",
  "memory",
  "network",
  "project-analysis",
  "requirements",
  "review",
  "session",
];

async function listTypeScriptFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listTypeScriptFiles(path));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(path);
    }
  }
  return files;
}

test("capability tool registrations stay independent from host SDKs", async () => {
  const toolFiles: string[] = [];
  for (const directory of capabilityDirectories) {
    const files = await listTypeScriptFiles(join(projectRoot, "src", "sakura", "features", directory));
    for (const file of files) {
      if (file.endsWith("tool.ts")) toolFiles.push(file);
    }
  }

  assert.ok(toolFiles.length > 0);
  const forbiddenImport = /@earendil-works\/(?:pi-coding-agent|pi-ai|pi-tui)/u;
  for (const file of toolFiles) {
    const source = await readFile(file, "utf8");
    assert.doesNotMatch(source, forbiddenImport, file);
  }
});

test("workflow sources stay independent from Pi UI and host SDKs", async () => {
  const workflowDirectory = join(projectRoot, "src", "sakura", "workflow");
  const files = await listTypeScriptFiles(workflowDirectory);
  const forbiddenImport = /@earendil-works\/(?:pi-coding-agent|pi-ai|pi-tui)/u;
  for (const file of files) {
    const source = await readFile(file, "utf8");
    assert.doesNotMatch(source, forbiddenImport, file);
  }
});

test("Sakura sources stay independent from Pi host packages", async () => {
  const sakuraDirectory = join(projectRoot, "src", "sakura");
  const files = await listTypeScriptFiles(sakuraDirectory);
  const forbiddenImport = /@earendil-works\/(?:pi-coding-agent|pi-ai|pi-tui)/u;
  assert.ok(files.length > 0);
  for (const file of files) {
    const source = await readFile(file, "utf8");
    assert.doesNotMatch(source, forbiddenImport, file);
  }
});

test("Pi host directory and thin CLI entry exist", async () => {
  await access(join(projectRoot, "src", "pi"));
  const source = await readFile(join(projectRoot, "src", "main.ts"), "utf8");
  assert.doesNotMatch(source, /@earendil-works\/(?:pi-coding-agent|pi-ai|pi-tui)/u);
});
