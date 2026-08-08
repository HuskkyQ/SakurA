import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { analyzeSemanticReview } from "../src/sakura/features/review/semantic.js";
import { runProjectChecks } from "../src/sakura/features/review/service.js";

const execFile = promisify(execFileCallback);

async function makeSemanticWorkspace(): Promise<string> {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-semantic-"));
  await mkdir(join(workspace, "src"), { recursive: true });
  await mkdir(join(workspace, "test"), { recursive: true });
  await writeFile(join(workspace, "src", "api.ts"), [
    "export function createUser(name: string): string { return name; }",
    "export function removed(): void {}",
  ].join("\n") + "\n", "utf8");
  await writeFile(join(workspace, "src", "consumer.ts"), [
    "import { createUser } from './api.js';",
    "export function render(): string { return createUser('sakura'); }",
  ].join("\n") + "\n", "utf8");
  await writeFile(join(workspace, "test", "api.test.ts"), [
    "import { createUser } from '../src/api.js';",
    "void createUser('test');",
  ].join("\n") + "\n", "utf8");
  await writeFile(join(workspace, "package.json"), JSON.stringify({
    name: "semantic-fixture",
    scripts: {
      check: "node -e \"console.log('check')\"",
      test: "node -e \"console.log('full test')\"",
      "test:api": "node -e \"console.log('api test')\"",
      build: "node -e \"console.log('build')\"",
    },
  }), "utf8");
  await execFile("git", ["init", "-q"], { cwd: workspace });
  await execFile("git", ["config", "user.email", "test@example.com"], { cwd: workspace });
  await execFile("git", ["config", "user.name", "Sakura Test"], { cwd: workspace });
  await execFile("git", ["add", "."], { cwd: workspace });
  await execFile("git", ["commit", "-qm", "initial"], { cwd: workspace });
  return workspace;
}

test("detects exported signature changes and removed exports against the Git baseline", async () => {
  const workspace = await makeSemanticWorkspace();
  try {
    await writeFile(join(workspace, "src", "api.ts"), [
      "export function createUser(name: string, role: string): string { return `${role}:${name}`; }",
    ].join("\n") + "\n", "utf8");

    const result = await analyzeSemanticReview(workspace, { changedFiles: ["src/api.ts"] });

    assert.equal(result.status, "ready");
    assert.equal(result.confidence, "high");
    assert.deepEqual(result.changes.map(({ kind, name }) => ({ kind, name })), [
      { kind: "signature_changed", name: "createUser" },
      { kind: "export_removed", name: "removed" },
    ]);
    const signatureChange = result.changes.find(({ name }) => name === "createUser");
    assert.ok(signatureChange);
    assert.match(signatureChange.evidence, /name:string/);
    assert.match(signatureChange.evidence, /role:string/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("upgrades regression selection and records semantic call-chain impact", async () => {
  const workspace = await makeSemanticWorkspace();
  try {
    await writeFile(join(workspace, "src", "api.ts"), [
      "export function createUser(name: string, role: string): string { return `${role}:${name}`; }",
      "export function removed(): void {}",
    ].join("\n") + "\n", "utf8");

    const result = await runProjectChecks(workspace, { changedFiles: ["src/api.ts"] });

    assert.equal(result.status, "passed");
    assert.deepEqual(result.selectedChecks, ["check", "test", "build"]);
    assert.equal(result.semantic?.status, "ready");
    const signatureChange = result.semantic?.changes.find(({ name }) => name === "createUser");
    assert.ok(signatureChange);
    assert.deepEqual(signatureChange.affectedFiles, ["src/consumer.ts"]);
    assert.deepEqual(signatureChange.affectedTests, ["test/api.test.ts"]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("marks dynamic module references as incomplete and low-confidence evidence", async () => {
  const workspace = await makeSemanticWorkspace();
  try {
    await writeFile(join(workspace, "src", "api.ts"), [
      "export async function loadModule(path: string): Promise<unknown> { return import(path); }",
    ].join("\n") + "\n", "utf8");

    const result = await analyzeSemanticReview(workspace, { changedFiles: ["src/api.ts"] });

    assert.equal(result.status, "incomplete");
    assert.equal(result.confidence, "medium");
    assert.match(result.warnings.join(" "), /动态 import|动态 require/u);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
