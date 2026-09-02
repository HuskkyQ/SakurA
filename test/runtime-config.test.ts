import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  initializeSakuraAgentDir,
  initializeSakuraSkills,
  resolveSakuraAgentDir,
} from "../src/sakura/runtime/config.js";

test("initializes Sakura config by copying Pi settings without copying runtime resources", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-config-"));
  const piDir = join(root, "pi");
  const sakuraDir = join(root, "sakura");
  await mkdir(piDir, { recursive: true });
  await mkdir(join(piDir, "extensions", "demo"), { recursive: true });
  await mkdir(join(piDir, "sessions", "demo"), { recursive: true });
  await writeFile(join(piDir, "settings.json"), '{"defaultModel":"pi-model"}\n');
  await writeFile(join(piDir, "models.json"), '{"providers":{}}\n');
  await writeFile(join(piDir, "auth.json"), '{"anthropic":{"type":"api_key","key":"secret"}}\n');
  await writeFile(join(piDir, "models-store.json"), '{"cached":true}\n');
  await writeFile(join(piDir, "keybindings.json"), '{"editor_submit":"enter"}\n');

  try {
    const result = await initializeSakuraAgentDir(sakuraDir, piDir);

    assert.deepEqual(result.copiedFiles.sort(), [
      "auth.json",
      "keybindings.json",
      "models-store.json",
      "models.json",
      "settings.json",
    ]);
    assert.equal(await readFile(join(sakuraDir, "settings.json"), "utf8"), '{"defaultModel":"pi-model"}\n');
    assert.equal(await readFile(join(sakuraDir, "auth.json"), "utf8"), '{"anthropic":{"type":"api_key","key":"secret"}}\n');
    await assert.rejects(readFile(join(sakuraDir, "sessions")), { code: "ENOENT" });
    await assert.rejects(readFile(join(sakuraDir, "extensions")), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("initializes Sakura config without overwriting an existing Sakura setting", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-config-"));
  const piDir = join(root, "pi");
  const sakuraDir = join(root, "sakura");
  await mkdir(piDir, { recursive: true });
  await mkdir(sakuraDir, { recursive: true });
  await writeFile(join(piDir, "settings.json"), '{"defaultModel":"pi-model"}\n');
  await writeFile(join(sakuraDir, "settings.json"), '{"defaultModel":"sakura-model"}\n');

  try {
    const result = await initializeSakuraAgentDir(sakuraDir, piDir);

    assert.deepEqual(result.copiedFiles, []);
    assert.equal(await readFile(join(sakuraDir, "settings.json"), "utf8"), '{"defaultModel":"sakura-model"}\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolves Sakura config from its own environment variable", () => {
  assert.equal(
    resolveSakuraAgentDir({ SAKURA_AGENT_DIR: "~/custom-sakura" }, "/Users/tester"),
    "/Users/tester/custom-sakura",
  );
});

test("rejects using the Pi agent directory as Sakura's agent directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-config-"));
  const sharedDir = join(root, "shared-agent");

  try {
    await assert.rejects(
      initializeSakuraAgentDir(sharedDir, sharedDir),
      /Sakura and Pi agent directories must be different/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("does not repopulate deleted Sakura config after the first initialization", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-config-"));
  const piDir = join(root, "pi");
  const sakuraDir = join(root, "sakura");
  await mkdir(piDir, { recursive: true });
  await writeFile(join(piDir, "settings.json"), '{"defaultModel":"pi-model"}\n');

  try {
    await initializeSakuraAgentDir(sakuraDir, piDir);
    await rm(join(sakuraDir, "settings.json"));
    const result = await initializeSakuraAgentDir(sakuraDir, piDir);

    assert.deepEqual(result.copiedFiles, []);
    await assert.rejects(readFile(join(sakuraDir, "settings.json")), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("syncs Pi skills into Sakura without overwriting the existing skill set", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-config-"));
  const piSkills = join(root, "pi", "skills");
  const agentsSkills = join(root, "agents", "skills");
  const sakuraDir = join(root, "sakura");
  await mkdir(join(piSkills, "project-reader"), { recursive: true });
  await mkdir(join(agentsSkills, "reviewer", "scripts"), { recursive: true });
  await writeFile(join(piSkills, "project-reader", "SKILL.md"), "pi skill\n");
  await writeFile(join(agentsSkills, "reviewer", "SKILL.md"), "review skill\n");
  await writeFile(join(agentsSkills, "reviewer", "scripts", "check.sh"), "echo check\n");

  try {
    const result = await initializeSakuraSkills(sakuraDir, [piSkills, agentsSkills]);

    assert.deepEqual(result.copiedSkills.sort(), ["project-reader", "reviewer"]);
    assert.equal(await readFile(join(sakuraDir, "skills", "project-reader", "SKILL.md"), "utf8"), "pi skill\n");
    assert.equal(await readFile(join(sakuraDir, "skills", "reviewer", "scripts", "check.sh"), "utf8"), "echo check\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
