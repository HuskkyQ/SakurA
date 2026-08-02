import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";

const execGit = promisify(execFile);
const MAX_OUTPUT_BYTES = 128 * 1024;
const COMMAND_TIMEOUT_MS = 60_000;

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

export interface GitWorkspaceService {
  prepare(developmentBranch: string, signal?: AbortSignal): Promise<GitPreparationResult>;
  verify(snapshot: GitPreparationSnapshot, signal?: AbortSignal): Promise<void>;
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

export class GitService implements GitWorkspaceService {
  constructor(private readonly workspace: string) {}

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

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
