import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionAPI, ExtensionCommandContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";

import { dispatchSakuraFrontend, parseSakuraCliArgs } from "../src/pi/cli.js";
import { createSakuraExtension } from "../src/pi/compatibility.js";
import type { TaskCoordinator } from "../src/sakura/workflow/coordinator.js";

test("parses a frontend flag in either position", () => {
  assert.deepEqual(parseSakuraCliArgs(["--tui", "pi", "--continue"]), {
    frontend: "pi",
    session: { mode: "continue" },
  });
  assert.deepEqual(parseSakuraCliArgs(["--session", "session-123", "--tui", "sakura"]), {
    frontend: "sakura",
    session: { mode: "session", id: "session-123" },
  });
});

test("rejects duplicate frontend flags and unknown frontend values", () => {
  assert.equal(parseSakuraCliArgs(["--tui", "pi", "--tui", "sakura"]), undefined);
  assert.equal(parseSakuraCliArgs(["--tui", "other"]), undefined);
});

test("dispatches the explicit Pi frontend without touching the Bun launcher", async () => {
  let piLaunches = 0;
  const exitCode = await dispatchSakuraFrontend({
    selection: { frontend: "pi", session: { mode: "continue" } },
    agentDir: "/agent",
    sessionArgs: ["--continue"],
    readPreference: async () => {
      assert.fail("an explicit Pi frontend must not read the stored preference");
    },
    launchPiTui: async () => {
      piLaunches += 1;
      return 0;
    },
    launchSakuraTui: async () => {
      assert.fail("the Pi frontend must not invoke Bun or the Sakura launcher");
    },
  });

  assert.equal(exitCode, 0);
  assert.equal(piLaunches, 1);
});

test("uses the stored Sakura preference and passes only session flags to Bun", async () => {
  let receivedArgs: string[] | undefined;
  const exitCode = await dispatchSakuraFrontend({
    selection: { frontend: undefined, session: { mode: "session", id: "session-123" } },
    agentDir: "/agent",
    sessionArgs: ["--session", "session-123"],
    readPreference: async (agentDir) => {
      assert.equal(agentDir, "/agent");
      return "sakura";
    },
    launchPiTui: async () => {
      assert.fail("the Sakura preference must not launch the Pi frontend");
    },
    launchSakuraTui: async (args) => {
      receivedArgs = args;
      return 0;
    },
  });

  assert.equal(exitCode, 0);
  assert.deepEqual(receivedArgs, ["--session", "session-123"]);
});

test("the tui command saves the preference and tells the user to restart", async () => {
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
  const notifications: Array<{ message: string; type: "info" | "warning" | "error" | undefined }> = [];
  const saved: string[] = [];
  const pi = {
    registerTool: () => undefined,
    registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) => {
      commands.set(name, command);
    },
    on: () => undefined,
  } as unknown as ExtensionAPI;
  const createExtension = createSakuraExtension as unknown as (
    workspace: string,
    coordinator: TaskCoordinator,
    options: {
      persistThemeSettings(): Promise<void>;
      tuiPreference: { write(frontend: "pi" | "sakura"): Promise<void> };
    },
  ) => ExtensionFactory;

  createExtension("/workspace", {} as TaskCoordinator, {
    persistThemeSettings: async () => undefined,
    tuiPreference: {
      write: async (frontend) => { saved.push(frontend); },
    },
  })(pi);

  const command = commands.get("tui");
  assert.ok(command);
  await command.handler("pi", {
    ui: {
      notify: (message: string, type?: "info" | "warning" | "error") => notifications.push({ message, type }),
    },
  } as unknown as ExtensionCommandContext);

  assert.deepEqual(saved, ["pi"]);
  assert.deepEqual(notifications, [{ message: "已保存 pi 前端偏好，重启 Sakura 后生效。", type: "info" }]);
});
