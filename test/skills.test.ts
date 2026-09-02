import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { prepareSakuraSkillPaths } from "../src/sakura/runtime/skills.js";

test("builds a skill file manifest and reuses it without recursive discovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-skills-"));
  const source = join(root, "shared");
  const agentDir = join(root, "agent");
  await mkdir(join(source, "reviewer", "scripts"), { recursive: true });
  await writeFile(join(source, "reviewer", "SKILL.md"), "---\nname: reviewer\ndescription: Review code\n---\n", "utf8");
  await writeFile(join(source, "reviewer", "scripts", "check.sh"), "echo check\n", "utf8");

  try {
    const first = await prepareSakuraSkillPaths(agentDir, [source]);
    assert.equal(first.status, "refreshed");
    assert.deepEqual(first.skillPaths, [join(source, "reviewer", "SKILL.md")]);
    assert.equal(first.skillIndexPath, join(agentDir, ".skills-index"));
    const indexEntries = await readdir(first.skillIndexPath);
    assert.equal(indexEntries.length, 1);
    assert.equal((await lstat(join(first.skillIndexPath, indexEntries[0]!))).isSymbolicLink(), true);

    const manifestPath = join(agentDir, "skills-index.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { entries: Array<{ path: string }> };
    assert.deepEqual(manifest.entries.map(({ path }) => path), first.skillPaths);

    const second = await prepareSakuraSkillPaths(agentDir, [source]);
    assert.equal(second.status, "cached");
    assert.deepEqual(second.skillPaths, first.skillPaths);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refreshes the manifest when a known skill changes or a new skill appears", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-skills-"));
  const source = join(root, "shared");
  const agentDir = join(root, "agent");
  const reviewer = join(source, "reviewer", "SKILL.md");
  await mkdir(join(source, "reviewer"), { recursive: true });
  await writeFile(reviewer, "---\nname: reviewer\ndescription: Review code\n---\n", "utf8");

  try {
    await prepareSakuraSkillPaths(agentDir, [source]);
    await writeFile(reviewer, "---\nname: reviewer\ndescription: Review changed code\n---\n", "utf8");
    await utimes(reviewer, new Date(), new Date(Date.now() + 2_000));
    const changed = await prepareSakuraSkillPaths(agentDir, [source]);
    assert.equal(changed.status, "refreshed");

    await mkdir(join(source, "planner"), { recursive: true });
    await writeFile(join(source, "planner", "SKILL.md"), "---\nname: planner\ndescription: Plan work\n---\n", "utf8");
    const added = await prepareSakuraSkillPaths(agentDir, [source]);
    assert.equal(added.status, "refreshed");
    assert.deepEqual(added.skillPaths.sort(), [reviewer, join(source, "planner", "SKILL.md")].sort());
    assert.equal((await readdir(added.skillIndexPath)).length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("can use the cached index before checking changed skill content", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-skills-"));
  const source = join(root, "shared");
  const agentDir = join(root, "agent");
  const reviewer = join(source, "reviewer", "SKILL.md");
  await mkdir(join(source, "reviewer"), { recursive: true });
  await writeFile(reviewer, "---\nname: reviewer\ndescription: Original\n---\n", "utf8");

  try {
    await prepareSakuraSkillPaths(agentDir, [source]);
    await writeFile(reviewer, "---\nname: reviewer\ndescription: Updated\n---\n", "utf8");
    await utimes(reviewer, new Date(), new Date(Date.now() + 2_000));

    const cached = await prepareSakuraSkillPaths(agentDir, [source], { checkForChanges: false });
    assert.equal(cached.status, "cached");
    const refreshed = await prepareSakuraSkillPaths(agentDir, [source]);
    assert.equal(refreshed.status, "refreshed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
