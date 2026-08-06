import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const repositoryRoot = dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const smokeRoot = await mkdtemp(join(tmpdir(), "sakura-package-smoke-"));
const sourceRoot = join(smokeRoot, "source");
const packRoot = join(smokeRoot, "packed");
const consumerRoot = join(smokeRoot, "consumer");
const otherCwd = join(smokeRoot, "other-cwd");

try {
  await Promise.all([
    mkdir(sourceRoot),
    mkdir(packRoot),
    mkdir(consumerRoot),
    mkdir(otherCwd),
  ]);
  await copyCleanSource();

  await run("pnpm", ["install", "--frozen-lockfile"], sourceRoot);
  const ignoredBuilds = await run("pnpm", ["ignored-builds"], sourceRoot);
  assert.match(ignoredBuilds.stdout, /Automatically ignored builds during installation:\s+None/u);

  const packed = await run("npm", ["pack", "--pack-destination", packRoot, "--json", "--silent"], sourceRoot);
  const packResult = JSON.parse(packed.stdout);
  assert.equal(packResult.length, 1);
  const packageFiles = packResult[0].files.map(({ path }) => path);
  assert.ok(packageFiles.includes("bin/sakura.js"));
  assert.ok(packageFiles.includes("dist/main.js"));
  assert.ok(packageFiles.includes(".env.example"));
  assert.equal(packageFiles.filter((path) => /^themes\/[^/]+\.json$/u.test(path)).length, 20);

  const archivePath = join(packRoot, packResult[0].filename);
  await run("npm", [
    "install",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--prefix",
    consumerRoot,
    archivePath,
  ], consumerRoot);

  const installedPackage = join(consumerRoot, "node_modules", "@huskky", "sakurai");
  await access(join(installedPackage, "dist", "main.js"));
  const themes = (await readdir(join(installedPackage, "themes"))).filter((name) => name.endsWith(".json"));
  assert.equal(themes.length, 20);

  const executable = join(
    consumerRoot,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "sakura.cmd" : "sakura",
  );
  const version = await run(executable, ["--version"], otherCwd);
  assert.equal(version.stdout.trim(), "0.1.0");
  const shortExecutable = join(
    consumerRoot,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "skr.cmd" : "skr",
  );
  const shortVersion = await run(shortExecutable, ["--version"], otherCwd);
  assert.equal(shortVersion.stdout.trim(), "0.1.0");

  process.stdout.write("package smoke passed: version=0.1.0 aliases=sakura,skr themes=20 dist/main.js=present\n");
} finally {
  await rm(smokeRoot, { recursive: true, force: true });
}

async function copyCleanSource() {
  const { stdout } = await run(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    repositoryRoot,
  );
  const files = stdout.split("\0").filter(Boolean);
  for (const relativePath of files) {
    const destination = join(sourceRoot, relativePath);
    await mkdir(dirname(destination), { recursive: true });
    try {
      await copyFile(join(repositoryRoot, relativePath), destination);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
}

async function run(command, args, cwd) {
  try {
    return await execFileAsync(command, args, { cwd, maxBuffer: 20_000_000 });
  } catch (error) {
    const stdout = typeof error?.stdout === "string" ? error.stdout : "";
    const stderr = typeof error?.stderr === "string" ? error.stderr : "";
    throw new Error(`${command} ${args.join(" ")} failed\n${stdout}${stderr}`, { cause: error });
  }
}
