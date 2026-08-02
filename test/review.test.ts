import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { collectReviewSnapshot, runProjectChecks } from "../src/review/service.js";

const execFile = promisify(execFileCallback);

async function makeGitWorkspace(): Promise<string> {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-review-"));
  await execFile("git", ["init", "-q"], { cwd: workspace });
  await execFile("git", ["config", "user.email", "test@example.com"], { cwd: workspace });
  await execFile("git", ["config", "user.name", "Sakura Test"], { cwd: workspace });
  await writeFile(join(workspace, "src.ts"), "export const value = 1;\n", "utf8");
  await execFile("git", ["add", "src.ts"], { cwd: workspace });
  await execFile("git", ["commit", "-qm", "initial"], { cwd: workspace });
  return workspace;
}

test("collectReviewSnapshot includes tracked and untracked changes with bounded diff", async () => {
  const workspace = await makeGitWorkspace();
  try {
    await writeFile(join(workspace, "src.ts"), "export const value = 2;\n", "utf8");
    await writeFile(join(workspace, "new.ts"), "export const added = true;\n", "utf8");

    const snapshot = await collectReviewSnapshot(workspace);

    assert.equal(snapshot.status, "ready");
    assert.deepEqual(snapshot.changedFiles, ["new.ts", "src.ts"]);
    assert.match(snapshot.diff, /-export const value = 1;/);
    assert.match(snapshot.diff, /\+export const value = 2;/);
    assert.match(snapshot.diff, /\+export const added = true;/);
    assert.equal(snapshot.truncated, false);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("collectReviewSnapshot reports an unavailable repository without throwing", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-review-no-git-"));
  try {
    const snapshot = await collectReviewSnapshot(workspace);

    assert.equal(snapshot.status, "not_available");
    assert.deepEqual(snapshot.changedFiles, []);
    assert.ok(snapshot.warnings.length > 0);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("collectReviewSnapshot omits oversized untracked files and marks a truncated diff", async () => {
  const workspace = await makeGitWorkspace();
  try {
    await writeFile(join(workspace, "large.ts"), `${"x".repeat(140 * 1024)}\n`, "utf8");
    const snapshot = await collectReviewSnapshot(workspace, { maxDiffBytes: 50 });

    assert.equal(snapshot.status, "ready");
    assert.equal(snapshot.truncated, true);
    assert.match(snapshot.diff, /output truncated by Sakura/);
    assert.ok(snapshot.changedFiles.includes("large.ts"));
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("runProjectChecks runs only supported package scripts and reports failures", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-checks-"));
  try {
    await writeFile(
      join(workspace, "package.json"),
      JSON.stringify(
        {
          name: "checks-fixture",
          scripts: {
            check: "node -e \"console.log('check ok')\"",
            test: "node -e \"console.error('test failed'); process.exit(3)\"",
            lint: "node -e \"process.exit(99)\"",
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const result = await runProjectChecks(workspace);

    assert.equal(result.status, "failed");
    assert.deepEqual(
      result.checks.map((check) => check.name),
      ["check", "test"],
    );
    assert.equal(result.checks[0]?.status, "passed");
    assert.equal(result.checks[1]?.status, "failed");
    assert.match(result.checks[1]?.output ?? "", /test failed/);
    assert.ok(!result.checks.some((check) => check.name === "lint"));
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("runProjectChecks reports not_configured when no supported script exists", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-checks-empty-"));
  try {
    await writeFile(join(workspace, "package.json"), JSON.stringify({ name: "empty" }), "utf8");

    const result = await runProjectChecks(workspace);

    assert.equal(result.status, "not_configured");
    assert.deepEqual(result.checks, []);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("runProjectChecks selects a matching scoped regression test for changed files", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-checks-selection-"));
  try {
    await writeFile(
      join(workspace, "package.json"),
      JSON.stringify({
        name: "selection-fixture",
        scripts: {
          check: "node -e \"console.log('check')\"",
          test: "node -e \"console.log('full test')\"",
          "test:auth": "node -e \"console.log('auth test')\"",
          "test:billing": "node -e \"console.log('billing test')\"",
          build: "node -e \"console.log('build')\"",
        },
      }),
      "utf8",
    );

    const result = await runProjectChecks(workspace, { changedFiles: ["src/auth/token.ts"] });

    assert.equal(result.status, "passed");
    assert.deepEqual(result.selectedChecks, ["check", "test:auth", "build"]);
    assert.deepEqual(result.skippedChecks, ["test", "test:billing"]);
    assert.deepEqual(result.checks.map((check) => check.name), ["check", "test:auth", "build"]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("runProjectChecks classifies a TypeScript failure and extracts its location", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-checks-diagnostic-"));
  try {
    await writeFile(
      join(workspace, "package.json"),
      JSON.stringify({
        name: "diagnostic-fixture",
        scripts: {
          check: "node -e \"console.error('src/auth/token.ts:7:3 - error TS2322: Type string is not assignable'); process.exit(2)\"",
        },
      }),
      "utf8",
    );

    const result = await runProjectChecks(workspace);
    const diagnostic = result.checks[0]?.diagnostic;

    assert.equal(result.status, "failed");
    assert.equal(diagnostic?.category, "type_error");
    assert.equal(diagnostic?.file, "src/auth/token.ts");
    assert.equal(diagnostic?.line, 7);
    assert.match(diagnostic?.likelyCause ?? "", /类型|TypeScript/u);
    assert.ok(result.diagnostics.some((entry) => entry.category === "type_error"));
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
