import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { analyzeChangeImpact, collectReviewSnapshot, runProjectChecks } from "../src/sakura/features/review/service.js";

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

test("collectReviewSnapshot reports bounded heuristic findings for risky added lines", async () => {
  const workspace = await makeGitWorkspace();
  try {
    await writeFile(join(workspace, "src.ts"), [
      'const apiKey = "sk-this-is-a-test-secret";',
      "const result: any = eval(input);",
      "console.log(result);",
    ].join("\n"), "utf8");

    const snapshot = await collectReviewSnapshot(workspace);
    assert.deepEqual(snapshot.heuristicFindings.map(({ ruleId, severity, file, line }) => ({ ruleId, severity, file, line })), [
      { ruleId: "secret-literal", severity: "high", file: "src.ts", line: 1 },
      { ruleId: "eval", severity: "high", file: "src.ts", line: 2 },
      { ruleId: "explicit-any", severity: "medium", file: "src.ts", line: 2 },
      { ruleId: "console-log", severity: "low", file: "src.ts", line: 3 },
    ]);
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
    await mkdir(join(workspace, "src/auth"), { recursive: true });
    await writeFile(join(workspace, "src/auth/token.ts"), "export const token = 'ok';\n", "utf8");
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

test("analyzeChangeImpact tracks TypeScript dependents and affected tests", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-impact-"));
  try {
    await mkdir(join(workspace, "src/core"), { recursive: true });
    await mkdir(join(workspace, "test"), { recursive: true });
    await writeFile(join(workspace, "src/core/token.ts"), "export const token = 'ok';\n", "utf8");
    await writeFile(join(workspace, "src/app.ts"), "import { token } from './core/token.js';\nexport const app = token;\n", "utf8");
    await writeFile(join(workspace, "src/page.ts"), "import { app } from './app.js';\nexport const page = app;\n", "utf8");
    await writeFile(join(workspace, "test/app.test.ts"), "import { app } from '../src/app.js';\nvoid app;\n", "utf8");
    await writeFile(join(workspace, "test/page.spec.ts"), "import { page } from '../src/page.js';\nvoid page;\n", "utf8");

    const result = await analyzeChangeImpact(workspace, { changedFiles: ["src/core/token.ts"] });

    assert.equal(result.status, "ready");
    assert.deepEqual(result.affectedFiles, ["src/app.ts", "src/page.ts"]);
    assert.deepEqual(result.affectedTests, ["test/app.test.ts", "test/page.spec.ts"]);
    assert.equal(result.risk, "medium");
    assert.equal(result.confidence, "high");
    assert.equal(result.fullCheckRequired, false);
    assert.ok(result.dependencyEdges.some((edge) => edge.from === "src/app.ts" && edge.to === "src/core/token.ts"));
    assert.ok(result.dependencyEdges.some((edge) => edge.from === "src/page.ts" && edge.to === "src/app.ts"));
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("analyzeChangeImpact requires full checks for configuration changes", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-impact-config-"));
  try {
    await writeFile(join(workspace, "package.json"), "{\"name\":\"impact-fixture\"}\n", "utf8");

    const result = await analyzeChangeImpact(workspace, { changedFiles: ["package.json"] });

    assert.equal(result.status, "ready");
    assert.equal(result.risk, "high");
    assert.equal(result.confidence, "high");
    assert.equal(result.fullCheckRequired, true);
    assert.match(result.warnings.join(" "), /配置|完整/u);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("runProjectChecks selects tests affected through the dependency graph", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-checks-impact-"));
  try {
    await mkdir(join(workspace, "src/core"), { recursive: true });
    await writeFile(join(workspace, "src/core/token.ts"), "export const token = 'ok';\n", "utf8");
    await writeFile(join(workspace, "src/app.ts"), "import { token } from './core/token.js';\nexport const app = token;\n", "utf8");
    await writeFile(join(workspace, "package.json"), JSON.stringify({
      name: "impact-check-fixture",
      scripts: {
        check: "node -e \"console.log('check')\"",
        test: "node -e \"console.log('full test')\"",
        "test:app": "node -e \"console.log('app test')\"",
        "test:billing": "node -e \"console.log('billing test')\"",
        build: "node -e \"console.log('build')\"",
      },
    }), "utf8");

    const result = await runProjectChecks(workspace, { changedFiles: ["src/core/token.ts"] });

    assert.equal(result.status, "passed");
    assert.deepEqual(result.selectedChecks, ["check", "test:app", "build"]);
    assert.deepEqual(result.skippedChecks, ["test", "test:billing"]);
    assert.equal(result.impact?.fullCheckRequired, false);
    assert.deepEqual(result.impact?.affectedFiles, ["src/app.ts"]);
    assert.deepEqual(result.impact?.affectedTests, []);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("runProjectChecks falls back to the full test script when impact requires it", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "sakura-checks-impact-config-"));
  try {
    await writeFile(join(workspace, "package.json"), JSON.stringify({
      name: "impact-config-check-fixture",
      scripts: {
        check: "node -e \"console.log('check')\"",
        test: "node -e \"console.log('full test')\"",
        "test:app": "node -e \"console.log('app test')\"",
        build: "node -e \"console.log('build')\"",
      },
    }), "utf8");

    const result = await runProjectChecks(workspace, { changedFiles: ["package.json"] });

    assert.equal(result.status, "passed");
    assert.deepEqual(result.selectedChecks, ["check", "test", "build"]);
    assert.deepEqual(result.skippedChecks, ["test:app"]);
    assert.equal(result.impact?.fullCheckRequired, true);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
