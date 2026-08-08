import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SAKURA_PI_PACKAGES, updateSakuraPiPackages, type PiUpdateCommandRunner } from "../src/pi/pi-update.js";

function captureIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: { write: (chunk: string) => { stdout += chunk; } },
      stderr: { write: (chunk: string) => { stderr += chunk; } },
    },
    output: () => ({ stdout, stderr }),
  };
}

async function createPackageRoot(withLock = true): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "sakura-updatepi-"));
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "@huskky/sakurai" }));
  if (withLock) await writeFile(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  return root;
}

test("updates all Pi packages to latest and verifies the source tree", async () => {
  const root = await createPackageRoot();
  const calls: Array<{ command: string; args: readonly string[]; cwd: string }> = [];
  const runner: PiUpdateCommandRunner = async (command, args, cwd) => {
    calls.push({ command, args, cwd });
    return { stdout: `${args[0]} ok\n`, stderr: "" };
  };
  const capture = captureIo();

  try {
    const exitCode = await updateSakuraPiPackages(capture.io, { packageRoot: root, runCommand: runner });

    assert.equal(exitCode, 0);
    assert.deepEqual(calls.map(({ args }) => args[0]), ["update", "check", "build", "test"]);
    assert.deepEqual(calls[0]?.args.slice(0, 3), ["update", "--latest", "--reporter=append-only"]);
    assert.deepEqual(calls[0]?.args.slice(3), SAKURA_PI_PACKAGES);
    assert.ok(calls.every(({ command, cwd }) => command === "pnpm" && cwd === root));
    assert.match(capture.output().stdout, /Pi.*最新稳定版本/u);
    assert.equal(capture.output().stderr, "");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("stops after a failed Pi update and does not run verification", async () => {
  const root = await createPackageRoot();
  const calls: string[][] = [];
  const runner: PiUpdateCommandRunner = async (_command, args) => {
    calls.push([...args]);
    if (args[0] === "update") throw Object.assign(new Error("update failed"), { stderr: "network unavailable\n" });
    return { stdout: "", stderr: "" };
  };
  const capture = captureIo();

  try {
    const exitCode = await updateSakuraPiPackages(capture.io, { packageRoot: root, runCommand: runner });

    assert.equal(exitCode, 1);
    assert.equal(calls.length, 1);
    assert.match(capture.output().stderr, /更新失败|network unavailable/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses to update outside a Sakura source tree", async () => {
  const root = await createPackageRoot(false);
  let called = false;
  const runner: PiUpdateCommandRunner = async () => {
    called = true;
    return { stdout: "", stderr: "" };
  };
  const capture = captureIo();

  try {
    const exitCode = await updateSakuraPiPackages(capture.io, { packageRoot: root, runCommand: runner });

    assert.equal(exitCode, 1);
    assert.equal(called, false);
    assert.match(capture.output().stderr, /源码目录|pnpm-lock\.yaml/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
