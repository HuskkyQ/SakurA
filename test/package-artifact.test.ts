import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

const execFileAsync = promisify(execFile);
const packageRoot = dirname(fileURLToPath(new URL("../package.json", import.meta.url)));

test("npm package contains the executable, compiled runtime, and twenty themes", async () => {
  const packDirectory = await mkdtemp(join(tmpdir(), "sakura-package-test-"));

  try {
    await execFileAsync("npm", ["pack", "--pack-destination", packDirectory, "--silent"], {
      cwd: packageRoot,
    });
    const archives = (await readdir(packDirectory)).filter((file) => file.endsWith(".tgz"));
    assert.equal(archives.length, 1);

    const { stdout } = await execFileAsync("tar", ["-tzf", join(packDirectory, archives[0]!)], {
      cwd: packageRoot,
    });
    const entries = stdout.trim().split("\n");
    assert.ok(entries.includes("package/bin/sakura.js"));
    assert.ok(entries.includes("package/dist/main.js"));
    assert.equal(entries.filter((entry) => /^package\/themes\/[^/]+\.json$/u.test(entry)).length, 20);
  } finally {
    await rm(packDirectory, { recursive: true, force: true });
  }
});
