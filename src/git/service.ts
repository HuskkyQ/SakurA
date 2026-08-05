import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";

const execGit = promisify(execFile);
const MAX_OUTPUT_BYTES = 128 * 1024;
const COMMAND_TIMEOUT_MS = 60_000;
const GITHUB_TIMEOUT_MS = 30_000;

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type GitPreparationErrorCode =
  | "not_repository"
  | "detached_head"
  | "no_remote"
  | "ambiguous_remote"
  | "default_branch_unknown"
  | "dirty_worktree"
  | "fetch_failed"
  | "default_branch_switch_failed"
  | "non_fast_forward"
  | "branch_exists"
  | "branch_create_failed"
  | "verification_failed";

export type GitDeliveryErrorCode =
  | "invalid_message"
  | "no_changes"
  | "protected_branch"
  | "commit_failed"
  | "push_failed"
  | "rollback_failed"
  | "unsupported_remote"
  | "github_credentials_missing"
  | "github_request_failed"
  | "github_response_invalid";

export class GitPreparationError extends Error {
  constructor(
    readonly code: GitPreparationErrorCode,
    message: string,
    readonly details: string[] = [],
  ) {
    super(message);
    this.name = "GitPreparationError";
  }
}

export class GitDeliveryError extends Error {
  constructor(
    readonly code: GitDeliveryErrorCode,
    message: string,
    readonly details: string[] = [],
  ) {
    super(message);
    this.name = "GitDeliveryError";
  }
}

export interface GitPreparationResult {
  repositoryRoot: string;
  remoteName: string;
  remoteUrl: string;
  defaultBranch: string;
  developmentBranch: string;
  previousDefaultCommit: string;
  syncedCommit: string;
  currentBranch: string;
  preparedAt: string;
}

export interface GitPreparationSnapshot {
  requirementRevision: number;
  repositoryRoot: string;
  remoteName: string;
  defaultBranch: string;
  developmentBranch: string;
  syncedCommit: string;
}

export interface GitStatusResult {
  repositoryRoot: string;
  currentBranch: string;
  remoteName: string;
  remoteUrl: string;
  defaultBranch?: string;
  changedFiles: string[];
  clean: boolean;
  headCommit: string;
  ahead: number;
  behind: number;
}

export interface GitCommitPreview {
  repositoryRoot: string;
  branch: string;
  changedFiles: string[];
  diffStat: string;
}

export interface GitCommitResult {
  commitSha: string;
  branch: string;
  message: string;
  changedFiles: string[];
  committedAt: string;
}

export interface GitPushResult {
  branch: string;
  remoteName: string;
  remoteUrl: string;
  commitSha: string;
  pushedAt: string;
}

export interface GitPullRequestResult {
  number: number;
  url: string;
  title: string;
  baseBranch: string;
  headBranch: string;
  createdAt: string;
}

export interface GitMergeResult {
  number: number;
  commitSha: string;
  mergedAt: string;
}

export interface GitRollbackResult {
  revertedCommitSha: string;
  rollbackCommitSha: string;
  branch: string;
  createdAt: string;
}

export interface GitPullRequestInput {
  owner: string;
  repository: string;
  head: string;
  base: string;
  title: string;
  body: string;
}

export interface GitMergePullRequestInput {
  owner: string;
  repository: string;
  number: number;
  method?: "merge" | "squash" | "rebase";
}

export interface GitHubApiClientOptions {
  token?: string;
  fetchImpl?: FetchLike;
  baseUrl?: string;
}

export class GitHubApiClient {
  private readonly token: string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly baseUrl: string;

  constructor(options: GitHubApiClientOptions = {}) {
    this.token = options.token?.trim() || process.env.SAKURA_GITHUB_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.baseUrl = options.baseUrl ?? "https://api.github.com";
  }

  async createPullRequest(input: GitPullRequestInput, signal?: AbortSignal): Promise<GitPullRequestResult> {
    const payload = await this.request("POST", `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repository)}/pulls`, {
      title: input.title,
      head: input.head,
      base: input.base,
      body: input.body,
    }, signal);
    if (!isRecord(payload) || !Number.isSafeInteger(payload.number) || (payload.number as number) < 1
      || typeof payload.html_url !== "string" || typeof payload.state !== "string") {
      throw new GitDeliveryError("github_response_invalid", "GitHub 创建 PR 返回了无效数据");
    }
    return {
      number: payload.number as number,
      url: payload.html_url,
      title: input.title,
      baseBranch: input.base,
      headBranch: input.head,
      createdAt: new Date().toISOString(),
    };
  }

  async mergePullRequest(input: GitMergePullRequestInput, signal?: AbortSignal): Promise<GitMergeResult> {
    if (!Number.isSafeInteger(input.number) || input.number < 1) {
      throw new GitDeliveryError("github_response_invalid", "Pull Request 编号无效");
    }
    const payload = await this.request(
      "PUT",
      `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repository)}/pulls/${input.number}/merge`,
      { merge_method: input.method ?? "squash" },
      signal,
    );
    if (!isRecord(payload) || payload.merged !== true || typeof payload.sha !== "string" || !isCommitSha(payload.sha)) {
      throw new GitDeliveryError("github_response_invalid", "GitHub 合并 PR 返回了未合并或无效数据");
    }
    return {
      number: input.number,
      commitSha: payload.sha,
      mergedAt: new Date().toISOString(),
    };
  }

  private async request(method: string, path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (!this.token) throw new GitDeliveryError("github_credentials_missing", "需要配置 SAKURA_GITHUB_TOKEN、GITHUB_TOKEN 或 GH_TOKEN 才能操作 GitHub PR");
    let response: Response;
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", abortFromCaller, { once: true });
    const timeout = setTimeout(() => controller.abort(new Error("GitHub request timed out")), GITHUB_TIMEOUT_MS);
    try {
      response = await this.fetchImpl(new URL(path, this.baseUrl), {
        method,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      throw new GitDeliveryError("github_request_failed", "GitHub 请求失败", [errorMessage(error)]);
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abortFromCaller);
    }
    const text = await response.text();
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new GitDeliveryError("github_response_invalid", "GitHub 返回了无效 JSON");
    }
    if (!response.ok) {
      const message = isRecord(payload) && typeof payload.message === "string" ? payload.message.slice(0, 300) : `HTTP ${response.status}`;
      throw new GitDeliveryError("github_request_failed", `GitHub 请求失败：${message}`);
    }
    return payload;
  }
}

export interface GitWorkspaceService {
  prepare(developmentBranch: string, signal?: AbortSignal): Promise<GitPreparationResult>;
  verify(snapshot: GitPreparationSnapshot, signal?: AbortSignal): Promise<void>;
}

export interface GitDeliveryService extends GitWorkspaceService {
  status(snapshot?: GitPreparationSnapshot, signal?: AbortSignal): Promise<GitStatusResult>;
  previewCommit(snapshot: GitPreparationSnapshot, signal?: AbortSignal): Promise<GitCommitPreview>;
  commit(snapshot: GitPreparationSnapshot, message: string, signal?: AbortSignal): Promise<GitCommitResult>;
  push(snapshot: GitPreparationSnapshot, signal?: AbortSignal): Promise<GitPushResult>;
  createPullRequest(snapshot: GitPreparationSnapshot, title: string, body: string, signal?: AbortSignal): Promise<GitPullRequestResult>;
  mergePullRequest(snapshot: GitPreparationSnapshot, number: number, signal?: AbortSignal): Promise<GitMergeResult>;
  rollback(snapshot: GitPreparationSnapshot, commitSha: string, signal?: AbortSignal): Promise<GitRollbackResult>;
}

interface GitOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
}

interface GitRunOptions {
  signal?: AbortSignal | undefined;
  allowExitCodes?: number[] | undefined;
}

export class GitService implements GitDeliveryService {
  constructor(
    private readonly workspace: string,
    private readonly options: { githubClient?: GitHubApiClient } = {},
  ) {}

  async prepare(developmentBranch: string, signal?: AbortSignal): Promise<GitPreparationResult> {
    const repositoryRoot = await this.repositoryRoot();
    const currentBranch = await this.currentBranch(repositoryRoot, signal);
    const remoteName = await this.selectRemote(repositoryRoot, currentBranch, signal);
    const remoteUrl = await this.remoteUrl(repositoryRoot, remoteName, signal);
    const dirtyPaths = await this.dirtyPaths(repositoryRoot, signal);
    if (dirtyPaths.length > 0) {
      throw new GitPreparationError(
        "dirty_worktree",
        "Git 工作区存在未提交修改、暂存修改或未跟踪文件",
        dirtyPaths.slice(0, 100),
      );
    }

    try {
      await this.runGit(repositoryRoot, ["fetch", remoteName], { signal });
    } catch (error) {
      throw new GitPreparationError("fetch_failed", `无法从远端 ${remoteName} fetch 最新引用`, [errorMessage(error)]);
    }

    const defaultBranch = await this.remoteDefaultBranch(repositoryRoot, remoteName, signal);
    const remoteDefaultRef = `refs/remotes/${remoteName}/${defaultBranch}`;
    if (!await this.refExists(repositoryRoot, remoteDefaultRef, signal)) {
      throw new GitPreparationError("default_branch_unknown", `远端默认分支 ${defaultBranch} 未出现在 fetch 结果中`);
    }

    try {
      if (await this.refExists(repositoryRoot, `refs/heads/${defaultBranch}`, signal)) {
        await this.runGit(repositoryRoot, ["switch", defaultBranch], { signal });
      } else {
        await this.runGit(repositoryRoot, ["switch", "--track", "-c", defaultBranch, `${remoteName}/${defaultBranch}`], { signal });
      }
    } catch (error) {
      throw new GitPreparationError("default_branch_switch_failed", `无法切换到默认分支 ${defaultBranch}`, [errorMessage(error)]);
    }

    const previousDefaultCommit = await this.revParse(repositoryRoot, "HEAD", signal);
    try {
      await this.runGit(repositoryRoot, ["pull", "--ff-only", remoteName, defaultBranch], { signal });
    } catch (error) {
      throw new GitPreparationError("non_fast_forward", `默认分支 ${defaultBranch} 无法通过 fast-forward 同步`, [errorMessage(error)]);
    }

    const syncedCommit = await this.revParse(repositoryRoot, "HEAD", signal);
    const remoteCommit = await this.revParse(repositoryRoot, remoteDefaultRef, signal);
    if (syncedCommit !== remoteCommit) {
      throw new GitPreparationError("non_fast_forward", "本地默认分支与远端默认分支同步提交不一致");
    }

    assertSafeGitRef(developmentBranch);
    if (await this.refExists(repositoryRoot, `refs/heads/${developmentBranch}`, signal)
      || await this.refExists(repositoryRoot, `refs/remotes/${remoteName}/${developmentBranch}`, signal)) {
      throw new GitPreparationError("branch_exists", `开发分支已存在：${developmentBranch}`);
    }

    try {
      await this.runGit(repositoryRoot, ["check-ref-format", "--branch", developmentBranch], { signal });
      await this.runGit(repositoryRoot, ["switch", "-c", developmentBranch], { signal });
    } catch (error) {
      throw new GitPreparationError("branch_create_failed", `无法创建开发分支 ${developmentBranch}`, [errorMessage(error)]);
    }

    const finalBranch = await this.currentBranch(repositoryRoot, signal);
    const finalDirtyPaths = await this.dirtyPaths(repositoryRoot, signal);
    if (finalBranch !== developmentBranch || finalDirtyPaths.length > 0) {
      throw new GitPreparationError("branch_create_failed", "开发分支创建后 Git 工作区状态未达到预期", finalDirtyPaths.slice(0, 100));
    }

    return {
      repositoryRoot,
      remoteName,
      remoteUrl,
      defaultBranch,
      developmentBranch,
      previousDefaultCommit,
      syncedCommit,
      currentBranch: finalBranch,
      preparedAt: new Date().toISOString(),
    };
  }

  async verify(snapshot: GitPreparationSnapshot, signal?: AbortSignal): Promise<void> {
    let repositoryRoot: string;
    try {
      repositoryRoot = await this.repositoryRoot();
    } catch (error) {
      throw new GitPreparationError("verification_failed", "当前目录不再是可验证的 Git 仓库", [errorMessage(error)]);
    }
    if (repositoryRoot !== resolve(snapshot.repositoryRoot)) {
      throw new GitPreparationError("verification_failed", "Git 仓库根目录已发生变化");
    }

    const currentBranch = await this.currentBranch(repositoryRoot, signal).catch((error) => {
      throw new GitPreparationError("verification_failed", "当前 Git HEAD 不是可验证的开发分支", [errorMessage(error)]);
    });
    if (currentBranch !== snapshot.developmentBranch) {
      throw new GitPreparationError("verification_failed", `当前分支为 ${currentBranch}，不是已记录的 ${snapshot.developmentBranch}`);
    }

    try {
      await this.runGit(repositoryRoot, ["cat-file", "-e", `${snapshot.syncedCommit}^{commit}`], { signal });
      await this.runGit(repositoryRoot, ["merge-base", "--is-ancestor", snapshot.syncedCommit, "HEAD"], { signal });
    } catch (error) {
      throw new GitPreparationError("verification_failed", "已记录的 Git 同步提交无法在当前分支中验证", [errorMessage(error)]);
    }
  }

  async status(snapshot?: GitPreparationSnapshot, signal?: AbortSignal): Promise<GitStatusResult> {
    const repositoryRoot = await this.repositoryRoot();
    const currentBranch = await this.currentBranch(repositoryRoot, signal);
    const remoteName = snapshot?.remoteName ?? await this.selectRemote(repositoryRoot, currentBranch, signal);
    const remoteUrl = await this.remoteUrl(repositoryRoot, remoteName, signal);
    const changedFiles = await this.changedFiles(repositoryRoot, signal);
    const headCommit = await this.revParse(repositoryRoot, "HEAD", signal);
    const upstream = (await this.runGit(repositoryRoot, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], { signal, allowExitCodes: [1, 128] })).stdout.trim();
    let ahead = 0;
    let behind = 0;
    if (upstream) {
      const counts = (await this.runGit(repositoryRoot, ["rev-list", "--left-right", "--count", `HEAD...${upstream}`], { signal })).stdout.trim().split(/\s+/u).map(Number);
      ahead = counts[0] ?? 0;
      behind = counts[1] ?? 0;
    }
    return {
      repositoryRoot,
      currentBranch,
      remoteName,
      remoteUrl,
      ...(snapshot?.defaultBranch ? { defaultBranch: snapshot.defaultBranch } : {}),
      changedFiles,
      clean: changedFiles.length === 0,
      headCommit,
      ahead,
      behind,
    };
  }

  async previewCommit(snapshot: GitPreparationSnapshot, signal?: AbortSignal): Promise<GitCommitPreview> {
    const repositoryRoot = await this.assertDeliveryBranch(snapshot, signal);
    const changedFiles = await this.changedFiles(repositoryRoot, signal);
    if (changedFiles.length === 0) throw new GitDeliveryError("no_changes", "当前开发分支没有可提交的修改");
    const diffStat = (await this.runGit(repositoryRoot, ["diff", "--stat", "HEAD", "--"], { signal })).stdout.trim();
    return { repositoryRoot, branch: snapshot.developmentBranch, changedFiles, diffStat };
  }

  async commit(snapshot: GitPreparationSnapshot, message: string, signal?: AbortSignal): Promise<GitCommitResult> {
    const normalizedMessage = message.trim();
    if (!normalizedMessage || normalizedMessage.length > 200 || normalizedMessage.includes("\n")) {
      throw new GitDeliveryError("invalid_message", "Commit 说明不能为空、不能换行且不能超过 200 个字符");
    }
    const repositoryRoot = await this.assertDeliveryBranch(snapshot, signal);
    const beforeFiles = await this.changedFiles(repositoryRoot, signal);
    if (beforeFiles.length === 0) throw new GitDeliveryError("no_changes", "当前开发分支没有可提交的修改");
    try {
      await this.runGit(repositoryRoot, ["add", "-A"], { signal });
      const stagedEmpty = await this.runGit(repositoryRoot, ["diff", "--cached", "--quiet"], { signal, allowExitCodes: [1] });
      if (stagedEmpty.exitCode === 0) throw new GitDeliveryError("no_changes", "暂存区没有可提交的修改");
      const changedFiles = await this.stagedFiles(repositoryRoot, signal);
      await this.runGit(repositoryRoot, ["commit", "-m", normalizedMessage], { signal });
      const commitSha = await this.revParse(repositoryRoot, "HEAD", signal);
      return {
        commitSha,
        branch: snapshot.developmentBranch,
        message: normalizedMessage,
        changedFiles,
        committedAt: new Date().toISOString(),
      };
    } catch (error) {
      if (error instanceof GitDeliveryError) throw error;
      throw new GitDeliveryError("commit_failed", "Git commit 失败", [errorMessage(error)]);
    }
  }

  async push(snapshot: GitPreparationSnapshot, signal?: AbortSignal): Promise<GitPushResult> {
    const repositoryRoot = await this.assertDeliveryBranch(snapshot, signal);
    if ((await this.changedFiles(repositoryRoot, signal)).length > 0) {
      throw new GitDeliveryError("push_failed", "推送前工作区必须保持干净，请先处理未提交修改");
    }
    try {
      await this.runGit(repositoryRoot, ["push", "-u", snapshot.remoteName, snapshot.developmentBranch], { signal });
    } catch (error) {
      throw new GitDeliveryError("push_failed", `无法推送开发分支 ${snapshot.developmentBranch}`, [errorMessage(error)]);
    }
    return {
      branch: snapshot.developmentBranch,
      remoteName: snapshot.remoteName,
      remoteUrl: await this.remoteUrl(repositoryRoot, snapshot.remoteName, signal),
      commitSha: await this.revParse(repositoryRoot, "HEAD", signal),
      pushedAt: new Date().toISOString(),
    };
  }

  async createPullRequest(snapshot: GitPreparationSnapshot, title: string, body: string, signal?: AbortSignal): Promise<GitPullRequestResult> {
    const repositoryRoot = await this.assertDeliveryBranch(snapshot, signal);
    const remoteUrl = await this.remoteUrl(repositoryRoot, snapshot.remoteName, signal);
    const repository = parseGitHubRemote(remoteUrl);
    if (!repository) throw new GitDeliveryError("unsupported_remote", "当前远端不是可自动创建 PR 的 GitHub 仓库");
    const client = this.options.githubClient ?? new GitHubApiClient();
    return client.createPullRequest({
      owner: repository.owner,
      repository: repository.repository,
      head: snapshot.developmentBranch,
      base: snapshot.defaultBranch,
      title: normalizePrText(title, "PR 标题"),
      body: normalizePrText(body, "PR 描述", 20_000),
    }, signal);
  }

  async mergePullRequest(snapshot: GitPreparationSnapshot, number: number, signal?: AbortSignal): Promise<GitMergeResult> {
    const repositoryRoot = await this.assertDeliveryBranch(snapshot, signal);
    const remoteUrl = await this.remoteUrl(repositoryRoot, snapshot.remoteName, signal);
    const repository = parseGitHubRemote(remoteUrl);
    if (!repository) throw new GitDeliveryError("unsupported_remote", "当前远端不是可自动合并 PR 的 GitHub 仓库");
    const client = this.options.githubClient ?? new GitHubApiClient();
    return client.mergePullRequest({ owner: repository.owner, repository: repository.repository, number, method: "squash" }, signal);
  }

  async rollback(snapshot: GitPreparationSnapshot, commitSha: string, signal?: AbortSignal): Promise<GitRollbackResult> {
    if (!isCommitSha(commitSha)) throw new GitDeliveryError("rollback_failed", "只能回滚完整的 commit SHA");
    const repositoryRoot = await this.assertDeliveryBranch(snapshot, signal);
    try {
      await this.runGit(repositoryRoot, ["cat-file", "-e", `${commitSha}^{commit}`], { signal });
      await this.runGit(repositoryRoot, ["revert", "--no-edit", commitSha], { signal });
      return {
        revertedCommitSha: commitSha,
        rollbackCommitSha: await this.revParse(repositoryRoot, "HEAD", signal),
        branch: snapshot.developmentBranch,
        createdAt: new Date().toISOString(),
      };
    } catch (error) {
      throw new GitDeliveryError("rollback_failed", "Git 回滚失败，可能需要人工处理冲突", [errorMessage(error)]);
    }
  }

  private async assertDeliveryBranch(snapshot: GitPreparationSnapshot, signal?: AbortSignal): Promise<string> {
    try {
      await this.verify(snapshot, signal);
    } catch (error) {
      throw new GitDeliveryError("protected_branch", "当前 Git 状态未通过开发分支校验，已阻止交付操作", [errorMessage(error)]);
    }
    if (snapshot.developmentBranch === snapshot.defaultBranch || !snapshot.developmentBranch.startsWith("sakura/")) {
      throw new GitDeliveryError("protected_branch", "Git 交付只允许在 sakura/ 开发分支执行");
    }
    return resolve(snapshot.repositoryRoot);
  }

  private async changedFiles(repositoryRoot: string, signal?: AbortSignal): Promise<string[]> {
    const output = (await this.runGit(repositoryRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { signal })).stdout;
    return output.split("\0").filter(Boolean).map((entry) => entry.slice(3).trim()).filter(Boolean).sort();
  }

  private async stagedFiles(repositoryRoot: string, signal?: AbortSignal): Promise<string[]> {
    return (await this.runGit(repositoryRoot, ["diff", "--cached", "--name-only", "-z"], { signal })).stdout.split("\0").filter(Boolean).sort();
  }

  private async repositoryRoot(): Promise<string> {
    try {
      const result = await this.runGit(resolve(this.workspace), ["rev-parse", "--show-toplevel"]);
      return realpath(result.stdout.trim());
    } catch (error) {
      throw new GitPreparationError("not_repository", "当前目录不是 Git 仓库", [errorMessage(error)]);
    }
  }

  private async currentBranch(repositoryRoot: string, signal?: AbortSignal): Promise<string> {
    try {
      const result = await this.runGit(repositoryRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], { signal });
      const branch = result.stdout.trim();
      if (!branch) throw new Error("empty branch");
      return branch;
    } catch (error) {
      throw new GitPreparationError("detached_head", "当前 Git HEAD 处于 detached 状态，无法安全准备开发分支", [errorMessage(error)]);
    }
  }

  private async selectRemote(repositoryRoot: string, currentBranch: string, signal?: AbortSignal): Promise<string> {
    const remotes = (await this.runGit(repositoryRoot, ["remote"], { signal })).stdout
      .split(/\r?\n/u)
      .map((remote) => remote.trim())
      .filter(Boolean);
    if (remotes.length === 0) throw new GitPreparationError("no_remote", "仓库没有配置 Git 远端");

    const tracking = (await this.runGit(repositoryRoot, ["config", "--get", `branch.${currentBranch}.remote`], { signal, allowExitCodes: [1] })).stdout.trim();
    if (tracking && tracking !== "." && remotes.includes(tracking)) return tracking;
    if (remotes.includes("origin")) return "origin";
    if (remotes.length === 1) return remotes[0]!;
    throw new GitPreparationError("ambiguous_remote", `无法从多个远端中唯一选择同步远端：${remotes.join(", ")}`);
  }

  private async remoteUrl(repositoryRoot: string, remoteName: string, signal?: AbortSignal): Promise<string> {
    return (await this.runGit(repositoryRoot, ["remote", "get-url", remoteName], { signal })).stdout.trim();
  }

  private async dirtyPaths(repositoryRoot: string, signal?: AbortSignal): Promise<string[]> {
    const result = await this.runGit(repositoryRoot, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], { signal });
    return result.stdout.split("\0").filter(Boolean).map((entry) => entry.slice(3).trim()).filter(Boolean);
  }

  private async remoteDefaultBranch(repositoryRoot: string, remoteName: string, signal?: AbortSignal): Promise<string> {
    const output = (await this.runGit(repositoryRoot, ["ls-remote", "--symref", remoteName, "HEAD"], { signal })).stdout;
    const branches = [...output.matchAll(/^ref: refs\/heads\/([^\t\r\n]+)\tHEAD$/gmu)].map((match) => match[1]!);
    if (branches.length !== 1 || !isSafeGitRef(branches[0]!)) {
      throw new GitPreparationError("default_branch_unknown", `无法确认远端 ${remoteName} 的默认分支`);
    }
    return branches[0]!;
  }

  private async refExists(repositoryRoot: string, ref: string, signal?: AbortSignal): Promise<boolean> {
    const result = await this.runGit(repositoryRoot, ["show-ref", "--verify", "--quiet", ref], { signal, allowExitCodes: [1] });
    return result.exitCode === 0;
  }

  private async revParse(repositoryRoot: string, ref: string, signal?: AbortSignal): Promise<string> {
    return (await this.runGit(repositoryRoot, ["rev-parse", ref], { signal })).stdout.trim();
  }

  private async runGit(cwd: string, args: string[], options: GitRunOptions = {}): Promise<GitOutput> {
    try {
      const result = await execGit("git", args, {
        cwd,
        encoding: "utf8",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        maxBuffer: MAX_OUTPUT_BYTES,
        timeout: COMMAND_TIMEOUT_MS,
        signal: options.signal,
      });
      return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
    } catch (error) {
      const exitCode = typeof error === "object" && error !== null && "code" in error && typeof error.code === "number"
        ? error.code
        : undefined;
      if (exitCode !== undefined && options.allowExitCodes?.includes(exitCode)) {
        const failure = error as { stdout?: string; stderr?: string };
        return { stdout: failure.stdout ?? "", stderr: failure.stderr ?? "", exitCode };
      }
      throw error;
    }
  }
}

function isSafeGitRef(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*[A-Za-z0-9]$/u.test(value)
    && !value.includes("..")
    && !value.includes("@{")
    && !value.split("/").some((part) => part === ".lock" || part.endsWith(".lock"));
}

function assertSafeGitRef(value: string): void {
  if (!isSafeGitRef(value)) {
    throw new GitPreparationError("branch_create_failed", `开发分支名称不是安全的 Git ref：${value}`);
  }
}

function isCommitSha(value: string): boolean {
  return /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(value);
}

function parseGitHubRemote(value: string): { owner: string; repository: string } | undefined {
  const normalized = value.trim();
  const ssh = normalized.match(/^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/iu);
  const https = normalized.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/iu);
  const match = ssh ?? https;
  if (!match) return undefined;
  const owner = match[1]?.trim();
  const repository = match[2]?.trim();
  return owner && repository ? { owner, repository } : undefined;
}

function normalizePrText(value: string, label: string, maxLength = 300): string {
  const normalized = value.replace(/[\u0000-\u001F\u007F-\u009F]/gu, " ").trim();
  if (!normalized) throw new GitDeliveryError("github_response_invalid", `${label}不能为空`);
  if (normalized.length > maxLength) throw new GitDeliveryError("github_response_invalid", `${label}不能超过 ${maxLength} 个字符`);
  return normalized;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
