import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { main } from "../src/main.js";
import { parseSakuraSessionArgs, rewriteSakuraResumeHint, suppressPiStartupUpdateChecks } from "../src/pi/cli.js";
import { createSakuraSessionManager } from "../src/pi/runtime.js";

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

test("prints the version", async () => {
  const capture = captureIo();

  const exitCode = await main(["--version"], capture.io);

  assert.equal(exitCode, 0);
  assert.deepEqual(capture.output(), { stdout: "0.1.0\n", stderr: "" });
});

test("rejects extra arguments after the version option", async () => {
  const capture = captureIo();

  const exitCode = await main(["--version", "--unknown"], capture.io);

  assert.equal(exitCode, 2);
  assert.deepEqual(capture.output(), { stdout: "", stderr: "Unknown option: --version\n" });
});

test("rejects an unknown option", async () => {
  const capture = captureIo();

  const exitCode = await main(["--unknown"], capture.io);

  assert.equal(exitCode, 2);
  assert.deepEqual(capture.output(), { stdout: "", stderr: "Unknown option: --unknown\n" });
});

test("does not echo an absolute path from an unknown option", async () => {
  const capture = captureIo();

  const exitCode = await main(["/Users/tester/ai-tasks/pi-agent/sakura"], capture.io);

  assert.equal(exitCode, 2);
  assert.deepEqual(capture.output(), { stdout: "", stderr: "Unknown option: [PATH REDACTED]\n" });
});

test("dispatches updatepi without starting InteractiveMode", async () => {
  const capture = captureIo();
  let called = false;

  const exitCode = await main(["updatepi"], capture.io, {
    updatePi: async () => {
      called = true;
      return 0;
    },
  });

  assert.equal(exitCode, 0);
  assert.equal(called, true);
  assert.deepEqual(capture.output(), { stdout: "", stderr: "" });
});

test("checks Pi dependencies before starting Sakura", async () => {
  const capture = captureIo();
  let checked = false;

  const exitCode = await main([], capture.io, {
    autoUpdatePi: async () => {
      checked = true;
      return 1;
    },
  });

  assert.equal(exitCode, 1);
  assert.equal(checked, true);
});

test("keeps automatic Pi update output out of Sakura startup", async () => {
  const capture = captureIo();

  const exitCode = await main([], capture.io, {
    autoUpdatePi: async (silentIo) => {
      silentIo.stdout.write("Pi update details");
      silentIo.stderr.write("Pi update diagnostics");
      return 1;
    },
  });

  assert.equal(exitCode, 1);
  assert.deepEqual(capture.output(), {
    stdout: "",
    stderr: "Sakura 启动时 Pi 依赖更新失败，已停止启动。\n",
  });
});

test("suppresses Pi package update notices in Sakura's interactive mode", async () => {
  const mode = {
    checkForPackageUpdates: async () => ["pi-extension"],
  };

  suppressPiStartupUpdateChecks(mode as any);

  assert.deepEqual(await mode.checkForPackageUpdates(), []);
});

test("parses Sakura startup session selectors without accepting unsafe IDs", () => {
  assert.deepEqual(parseSakuraSessionArgs([]), { mode: "new" });
  assert.deepEqual(parseSakuraSessionArgs(["--continue"]), { mode: "continue" });
  assert.deepEqual(parseSakuraSessionArgs(["--session", "019fe236-f3ad-76e7-9f73-3fba41c3ee53"]), {
    mode: "session",
    id: "019fe236-f3ad-76e7-9f73-3fba41c3ee53",
  });
  assert.equal(parseSakuraSessionArgs(["--session", "../private"]), undefined);
  assert.equal(parseSakuraSessionArgs(["--session"]), undefined);
});

test("rewrites Pi's shutdown resume hint to the Sakura command", () => {
  assert.equal(
    rewriteSakuraResumeHint("To resume this session: pi --session 019fe236-f3ad-76e7-9f73-3fba41c3ee53\n"),
    "To resume this session: sakura --session 019fe236-f3ad-76e7-9f73-3fba41c3ee53\n",
  );
  assert.equal(
    rewriteSakuraResumeHint("\u001B[2mTo resume this session:\u001B[22m pi --session-dir '/private/tmp/sakura sessions' --session 019fe236-f3ad-76e7-9f73-3fba41c3ee53\n"),
    "\u001B[2mTo resume this session:\u001B[22m sakura --session 019fe236-f3ad-76e7-9f73-3fba41c3ee53\n",
  );
  assert.equal(rewriteSakuraResumeHint("other output\n"), "other output\n");
});

test("opens Sakura sessions by id and continues the latest session", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-cli-session-"));
  const workspace = join(root, "workspace");
  const agentDir = join(root, "agent");
  await mkdir(workspace, { recursive: true });

  try {
    const created = await createSakuraSessionManager(workspace, agentDir);
    created.appendMessage({ role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now() });
    created.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
      api: "test",
      provider: "test",
      model: "test",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    });

    const opened = await createSakuraSessionManager(workspace, agentDir, { mode: "session", id: created.getSessionId() });
    const continued = await createSakuraSessionManager(workspace, agentDir, { mode: "continue" });
    assert.equal(opened.getSessionId(), created.getSessionId());
    assert.equal(continued.getSessionId(), created.getSessionId());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
