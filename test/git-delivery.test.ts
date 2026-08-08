import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import {
  GitDeliveryError,
  GitHubApiClient,
  GitService,
  type GitPreparationSnapshot,
} from "../src/sakura/features/git/service.js";

const execGit = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await execGit("git", args, { cwd, encoding: "utf8" });
  return result.stdout.trim();
}

async function createRemote() {
  const root = await mkdtemp(join(tmpdir(), "sakura-git-delivery-"));
  const bare = join(root, "remote.git");
  const seed = join(root, "seed");
  const workspace = join(root, "workspace");
  await git(root, "init", "--bare", bare);
  await git(root, "init", "-b", "main", seed);
  await git(seed, "config", "user.email", "test@example.com");
  await git(seed, "config", "user.name", "Sakura Test");
  await writeFile(join(seed, "README.md"), "initial\n");
  await git(seed, "add", "README.md");
  await git(seed, "commit", "-m", "initial");
  await git(seed, "remote", "add", "origin", bare);
  await git(seed, "push", "origin", "main");
  await git(bare, "symbolic-ref", "HEAD", "refs/heads/main");
  await git(root, "clone", bare, workspace);
  await git(workspace, "config", "user.email", "test@example.com");
  await git(workspace, "config", "user.name", "Sakura Test");
  return { root, bare, workspace };
}

test("previews, commits, pushes, and rolls back a development branch", async () => {
  const fixture = await createRemote();
  try {
    const service = new GitService(fixture.workspace);
    const prepared = await service.prepare("sakura/fix/token-refresh");
    const snapshot: GitPreparationSnapshot = { ...prepared, requirementRevision: 1 };

    await writeFile(join(fixture.workspace, "README.md"), "fixed\n");
    const preview = await service.previewCommit(snapshot);
    assert.deepEqual(preview.changedFiles, ["README.md"]);
    assert.match(preview.diffStat, /README\.md/u);

    const commit = await service.commit(snapshot, "fix: refresh expired token");
    assert.equal(commit.branch, "sakura/fix/token-refresh");
    assert.equal(commit.message, "fix: refresh expired token");
    assert.equal(commit.changedFiles[0], "README.md");
    assert.equal(await git(fixture.workspace, "status", "--porcelain"), "");

    const pushed = await service.push(snapshot);
    assert.equal(pushed.branch, "sakura/fix/token-refresh");
    assert.match(await git(fixture.root, "--git-dir", fixture.bare, "show-ref"), /sakura\/fix\/token-refresh/u);

    const rollback = await service.rollback(snapshot, commit.commitSha);
    assert.equal(rollback.branch, "sakura/fix/token-refresh");
    assert.equal(await readFile(join(fixture.workspace, "README.md"), "utf8"), "initial\n");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("reports a newly prepared branch even before it has an upstream", async () => {
  const fixture = await createRemote();
  try {
    const service = new GitService(fixture.workspace);
    const prepared = await service.prepare("sakura/feat/status");
    const status = await service.status({ ...prepared, requirementRevision: 1 });
    assert.equal(status.currentBranch, "sakura/feat/status");
    assert.equal(status.clean, true);
    assert.equal(status.ahead, 0);
    assert.equal(status.behind, 0);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("GitHub API client creates and merges a pull request without exposing its token", async () => {
  const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    requests.push({ url: String(input), init });
    if (String(input).endsWith("/pulls")) {
      return new Response(JSON.stringify({ number: 17, html_url: "https://github.com/HuskkyQ/SakurA/pull/17", state: "open" }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ merged: true, sha: "a".repeat(40), message: "Pull Request successfully merged" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const client = new GitHubApiClient({ token: "github_pat_test_secret", fetchImpl });

  const pullRequest = await client.createPullRequest({
    owner: "HuskkyQ",
    repository: "SakurA",
    head: "sakura/fix/token-refresh",
    base: "main",
    title: "fix: refresh expired token",
    body: "Review and tests passed.",
  });
  assert.equal(pullRequest.number, 17);
  assert.equal(pullRequest.url, "https://github.com/HuskkyQ/SakurA/pull/17");

  const merge = await client.mergePullRequest({ owner: "HuskkyQ", repository: "SakurA", number: 17, method: "squash" });
  assert.equal(merge.number, 17);
  assert.equal(merge.commitSha, "a".repeat(40));
  assert.equal(requests.length, 2);
  assert.equal(new Headers(requests[0]!.init?.headers).get("authorization"), "Bearer github_pat_test_secret");
  assert.match(JSON.stringify(requests[0]!.init?.body), /sakura\/fix\/token-refresh/u);
});

test("does not push a development branch with new uncommitted changes", async () => {
  const fixture = await createRemote();
  try {
    const service = new GitService(fixture.workspace);
    const prepared = await service.prepare("sakura/feat/dirty-push");
    const snapshot: GitPreparationSnapshot = { ...prepared, requirementRevision: 1 };
    await writeFile(join(fixture.workspace, "README.md"), "committed\n");
    await service.commit(snapshot, "feat: commit change");
    await writeFile(join(fixture.workspace, "README.md"), "uncommitted\n");

    await assert.rejects(
      service.push(snapshot),
      (error: unknown) => error instanceof GitDeliveryError && error.code === "push_failed",
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("GitHub API client rejects missing credentials before making a request", async () => {
  let called = false;
  const client = new GitHubApiClient({ fetchImpl: async () => {
    called = true;
    return new Response("{}", { status: 500 });
  } });

  await assert.rejects(
    client.createPullRequest({ owner: "HuskkyQ", repository: "SakurA", head: "feature", base: "main", title: "x", body: "y" }),
    (error: unknown) => error instanceof GitDeliveryError && error.code === "github_credentials_missing",
  );
  assert.equal(called, false);
});
