import assert from "node:assert/strict";
import test from "node:test";

import {
  ensureSupportedBun,
  isSupportedBunVersion,
  launchSakuraOpenTui,
  type SakuraTuiChild,
} from "../src/sakura/tui/bun.js";

test("rejects a missing Bun executable with a Pi TUI recovery command", async () => {
  await assert.rejects(
    ensureSupportedBun({
      getVersion: async () => { throw new Error("ENOENT"); },
    }),
    /Sakura TUI 需要 Bun.*sakura --tui pi/u,
  );
});

test("accepts Bun 1.3.14 and rejects adjacent unsupported versions", async () => {
  assert.equal(isSupportedBunVersion("1.3.14"), true);
  assert.equal(isSupportedBunVersion("1.3.13"), false);
  assert.equal(isSupportedBunVersion("2.0.0"), false);
  assert.equal(
    await ensureSupportedBun({ getVersion: async () => "1.3.14\n" }),
    "bun",
  );
  await assert.rejects(
    ensureSupportedBun({ getVersion: async () => "1.3.13\n" }),
    />=1\.3\.14 <2/u,
  );
});

test("passes the Node executable and raw session flags to the Bun child", async () => {
  const calls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = [];
  class FakeChild implements SakuraTuiChild {
    once(event: "error", listener: (error: Error) => void): this;
    once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
    once(
      event: "error" | "exit",
      listener: ((error: Error) => void) | ((code: number | null, signal: NodeJS.Signals | null) => void),
    ): this {
      if (event === "exit") {
        queueMicrotask(() => (listener as (code: number | null, signal: NodeJS.Signals | null) => void)(0, null));
      }
      return this;
    }
  }
  const child = new FakeChild();

  const exitCode = await launchSakuraOpenTui(["--continue"], {
    getVersion: async () => "1.3.14\n",
    nodePath: "/node",
    frontendEntry: "/frontend.js",
    agentDir: "/sakura-agent",
    spawn: (command, args, options) => {
      calls.push({ command, args, options: options as unknown as Record<string, unknown> });
      return child;
    },
  });

  assert.equal(exitCode, 0);
  assert.deepEqual(calls[0]?.args, ["/frontend.js", "--continue"]);
  assert.equal(calls[0]?.command, "bun");
  assert.equal(calls[0]?.options.shell, false);
  assert.equal((calls[0]?.options.env as NodeJS.ProcessEnv).SAKURA_NODE_EXECUTABLE, "/node");
  assert.equal((calls[0]?.options.env as NodeJS.ProcessEnv).PI_CODING_AGENT_DIR, "/sakura-agent");
});

test("rejects the Sakura TUI on Windows without starting Bun", async () => {
  await assert.rejects(
    ensureSupportedBun({ platform: "win32" }),
    /仅支持 macOS 和 Linux.*sakura --tui pi/u,
  );
});
