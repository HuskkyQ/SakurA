import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  readSakuraFrontendPreference,
  writeSakuraFrontendPreference,
} from "../src/sakura/tui/preference.js";
import { initializeSakuraAgentDir } from "../src/sakura/runtime/config.js";

test("uses the Sakura frontend when tui.json is absent", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "sakura-tui-preference-"));

  try {
    assert.equal(await readSakuraFrontendPreference(agentDir), "sakura");
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("persists a Sakura-owned frontend preference with private permissions", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "sakura-tui-preference-"));

  try {
    await writeSakuraFrontendPreference(agentDir, "pi");

    assert.equal(await readSakuraFrontendPreference(agentDir), "pi");
    assert.deepEqual(JSON.parse(await readFile(join(agentDir, "tui.json"), "utf8")), {
      version: 1,
      frontend: "pi",
    });
    assert.equal((await stat(join(agentDir, "tui.json"))).mode & 0o777, 0o600);
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("falls back to Sakura for a malformed frontend preference", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "sakura-tui-preference-"));

  try {
    await writeFile(join(agentDir, "tui.json"), '{"version":1,"frontend":"other"}\n');

    assert.equal(await readSakuraFrontendPreference(agentDir), "sakura");
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("does not copy a Pi tui.json into Sakura configuration", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-tui-preference-"));
  const piDir = join(root, "pi");
  const sakuraDir = join(root, "sakura");
  await mkdir(piDir, { recursive: true });
  await writeFile(join(piDir, "settings.json"), '{"defaultModel":"pi-model"}\n');
  await writeFile(join(piDir, "tui.json"), '{"version":1,"frontend":"pi"}\n');

  try {
    await initializeSakuraAgentDir(sakuraDir, piDir);

    await assert.rejects(readFile(join(sakuraDir, "tui.json")), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
