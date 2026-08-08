import assert from "node:assert/strict";
import test from "node:test";

import { main } from "../src/main.js";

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
