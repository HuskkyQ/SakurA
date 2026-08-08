import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import { GitPreparationError, GitService } from "../src/sakura/features/git/service.js";

const execGit = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await execGit("git", args, { cwd, encoding: "utf8" });
  return result.stdout.trim();
}

async function createRemote(defaultBranch = "main") {
  const root = await mkdtemp(join(tmpdir(), "sakura-git-service-"));
  const bare = join(root, "remote.git");
  const seed = join(root, "seed");
  const workspace = join(root, "workspace");
  await git(root, "init", "--bare", bare);
  await git(root, "init", "-b", defaultBranch, seed);
  await git(seed, "config", "user.email", "test@example.com");
  await git(seed, "config", "user.name", "Sakura Test");
  await writeFile(join(seed, "README.md"), "initial\n");
  await git(seed, "add", "README.md");
  await git(seed, "commit", "-m", "initial");
  await git(seed, "remote", "add", "origin", bare);
  await git(seed, "push", "origin", defaultBranch);
  await git(bare, "symbolic-ref", "HEAD", `refs/heads/${defaultBranch}`);
  await git(root, "clone", bare, workspace);
  await git(workspace, "config", "user.email", "test@example.com");
  await git(workspace, "config", "user.name", "Sakura Test");
  return { root, bare, seed, workspace, defaultBranch };
}

test("prepares a clean repository from the latest remote default branch", async () => {
  const fixture = await createRemote("trunk");
  try {
    await writeFile(join(fixture.seed, "REMOTE.txt"), "remote update\n");
    await git(fixture.seed, "add", "REMOTE.txt");
    await git(fixture.seed, "commit", "-m", "remote update");
    await git(fixture.seed, "push", "origin", "trunk");

    const result = await new GitService(fixture.workspace).prepare("sakura/feat/add-login");

    assert.equal(result.defaultBranch, "trunk");
    assert.equal(result.developmentBranch, "sakura/feat/add-login");
    assert.equal(await git(fixture.workspace, "branch", "--show-current"), "sakura/feat/add-login");
    assert.equal(await git(fixture.workspace, "status", "--porcelain"), "");
    assert.equal(await git(fixture.workspace, "show", "--format=%s", "-s", "HEAD"), "remote update");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("blocks modified, staged, and untracked files before fetch or branch creation", async () => {
  const fixture = await createRemote();
  try {
    await writeFile(join(fixture.workspace, "README.md"), "changed\n");
    await assert.rejects(
      new GitService(fixture.workspace).prepare("sakura/feat/change"),
      (error: unknown) => error instanceof GitPreparationError && error.code === "dirty_worktree",
    );
    assert.equal(await git(fixture.workspace, "branch", "--show-current"), fixture.defaultBranch);

    await git(fixture.workspace, "restore", "README.md");
    await writeFile(join(fixture.workspace, "STAGED.txt"), "staged\n");
    await git(fixture.workspace, "add", "STAGED.txt");
    await assert.rejects(
      new GitService(fixture.workspace).prepare("sakura/feat/change"),
      (error: unknown) => error instanceof GitPreparationError && error.code === "dirty_worktree",
    );

    await git(fixture.workspace, "restore", "--staged", "STAGED.txt");
    await rm(join(fixture.workspace, "STAGED.txt"));
    await writeFile(join(fixture.workspace, "UNTRACKED.txt"), "untracked\n");
    await assert.rejects(
      new GitService(fixture.workspace).prepare("sakura/feat/change"),
      (error: unknown) => error instanceof GitPreparationError && error.code === "dirty_worktree",
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("blocks a non-fast-forward default branch", async () => {
  const fixture = await createRemote();
  try {
    await writeFile(join(fixture.workspace, "LOCAL.txt"), "local\n");
    await git(fixture.workspace, "add", "LOCAL.txt");
    await git(fixture.workspace, "commit", "-m", "local change");
    await writeFile(join(fixture.seed, "REMOTE.txt"), "remote\n");
    await git(fixture.seed, "add", "REMOTE.txt");
    await git(fixture.seed, "commit", "-m", "remote change");
    await git(fixture.seed, "push", "origin", fixture.defaultBranch);

    await assert.rejects(
      new GitService(fixture.workspace).prepare("sakura/feat/change"),
      (error: unknown) => error instanceof GitPreparationError && error.code === "non_fast_forward",
    );
    assert.equal(await git(fixture.workspace, "branch", "--show-current"), fixture.defaultBranch);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("blocks a local or remote collision for the requested development branch", async () => {
  const fixture = await createRemote();
  try {
    await git(fixture.workspace, "switch", "-c", "sakura/feat/change");
    await git(fixture.workspace, "switch", fixture.defaultBranch);
    await assert.rejects(
      new GitService(fixture.workspace).prepare("sakura/feat/change"),
      (error: unknown) => error instanceof GitPreparationError && error.code === "branch_exists",
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("blocks a development branch that already exists on the remote", async () => {
  const fixture = await createRemote();
  try {
    await git(fixture.seed, "switch", "-c", "sakura/feat/remote-change");
    await writeFile(join(fixture.seed, "REMOTE-BRANCH.txt"), "remote branch\n");
    await git(fixture.seed, "add", "REMOTE-BRANCH.txt");
    await git(fixture.seed, "commit", "-m", "remote branch");
    await git(fixture.seed, "push", "origin", "HEAD:sakura/feat/remote-change");
    await git(fixture.seed, "switch", fixture.defaultBranch);

    await assert.rejects(
      new GitService(fixture.workspace).prepare("sakura/feat/remote-change"),
      (error: unknown) => error instanceof GitPreparationError && error.code === "branch_exists",
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("blocks repositories without an unambiguous remote default branch", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-git-no-remote-"));
  try {
    await git(root, "init");
    await assert.rejects(
      new GitService(root).prepare("sakura/feat/change"),
      (error: unknown) => error instanceof GitPreparationError && error.code === "no_remote",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
