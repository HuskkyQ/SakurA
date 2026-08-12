import type { GitDeliveryStatus, GitPreparationStatus, ReviewApprovalStatus, WorkflowStage } from "./types.js";

export interface ToolDecision {
  allowed: boolean;
  reason?: string;
}

const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls", "inspect_project", "inspect_symbols", "knowledge_index", "knowledge_search", "knowledge_status", "memory_search", "memory_status", "user_memory_search", "user_memory_status", "session_search", "session_read", "subagents", "submit_requirements", "web_search", "fetch_url", "review_changes", "trace_requirements", "task_readiness", "git_status", "git_commit_preview"]);
const MEMORY_WRITE_TOOLS = new Set(["memory_save", "memory_delete", "user_memory_save", "user_memory_delete"]);
const CHECK_TOOLS = new Set(["run_checks"]);
const REVIEW_TOOLS = new Set(["submit_review"]);
const PLAN_TOOLS = new Set(["suggest_plan", "submit_plan", "update_plan"]);
const GIT_PREPARATION_TOOLS = new Set(["prepare_git_workspace"]);
const GIT_DELIVERY_TOOLS = new Set(["git_commit", "git_push", "git_create_pr", "git_merge_pr", "git_rollback"]);
const FILE_MUTATION_TOOLS = new Set(["edit", "write"]);
const SAKURA_MUTATION_TOOLS = new Set([
  "edit", "write", "bash", "knowledge_index",
  "memory_save", "memory_delete", "user_memory_save", "user_memory_delete",
  "submit_requirements", "suggest_plan", "submit_plan", "update_plan",
  "run_checks", "submit_review", "prepare_git_workspace",
  "git_commit", "git_push", "git_create_pr", "git_merge_pr", "git_rollback",
]);
const DANGEROUS_COMMAND = /\bsudo\b|\brm\s+(?:(?:-[^\s]*r[^\s]*)|--recursive)\b/iu;
const AMBIGUOUS_SHELL = /['"\\$`(){}\[\]*?<>]/u;
const ENV_OPTIONS_WITH_VALUE = new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]);
const PACKAGE_OPTIONS_WITH_VALUE = new Set(["-p", "--package", "-c", "--call", "-C", "--dir", "--cwd", "--node-options", "--userconfig"]);
const XARGS_OPTIONS_WITH_VALUE = new Set(["-a", "--arg-file", "-d", "--delimiter", "-E", "--eof", "-I", "--replace", "-L", "--max-lines", "-n", "--max-args", "-P", "--max-procs", "-s", "--max-chars"]);
const NICE_OPTIONS_WITH_VALUE = new Set(["-n", "--adjustment"]);
const TIME_OPTIONS_WITH_VALUE = new Set(["-f", "--format", "-o", "--output"]);
const EXEC_OPTIONS_WITH_VALUE = new Set(["-a"]);
const XCRUN_OPTIONS_WITH_VALUE = new Set(["-sdk", "--sdk", "-toolchain", "--toolchain"]);
const NO_OPTIONS_WITH_VALUE = new Set<string>();

export function decideToolCall(
  stage: WorkflowStage,
  toolName: string,
  input: unknown,
  planSubmitted = false,
  reviewApproval: ReviewApprovalStatus = "not_required",
  gitStatus: GitPreparationStatus = "not_prepared",
  gitDeliveryStatus: GitDeliveryStatus = "ready",
  gitDeliveryInFlight = false,
): ToolDecision {
  if (READ_ONLY_TOOLS.has(toolName)) return { allowed: true };

  if (MEMORY_WRITE_TOOLS.has(toolName)) {
    return isExplicitMemoryConfirmation(input)
      ? { allowed: true }
      : { allowed: false, reason: "保存或删除项目记忆需要用户明确确认" };
  }

  if (PLAN_TOOLS.has(toolName)) {
    return stage === "implementing" && reviewApproval !== "required"
      ? { allowed: true }
      : { allowed: false, reason: reviewApproval === "required" ? "Review findings require user approval before changing the task plan" : "Task plans require confirmed requirements" };
  }

  if (REVIEW_TOOLS.has(toolName)) {
    return stage === "implementing" && planSubmitted
      ? { allowed: true }
      : { allowed: false, reason: "Review reports require confirmed requirements and a task plan" };
  }

  if (GIT_PREPARATION_TOOLS.has(toolName)) {
    if (stage !== "implementing") {
      return { allowed: false, reason: "Requirements must be confirmed before preparing the Git workspace" };
    }
    if (!planSubmitted) {
      return { allowed: false, reason: "A task plan must be submitted before preparing the Git workspace" };
    }
    return reviewApproval === "required"
      ? { allowed: false, reason: "Review findings require user approval before preparing the Git workspace" }
      : { allowed: true };
  }

  if (GIT_DELIVERY_TOOLS.has(toolName)) {
    if (stage !== "implementing") return { allowed: false, reason: "Git 交付需要已确认需求" };
    if (!planSubmitted) return { allowed: false, reason: "Git 交付需要已提交任务计划" };
    if (reviewApproval === "required") return { allowed: false, reason: "Review 问题未确认前不能执行 Git 交付" };
    if (gitStatus !== "prepared") return { allowed: false, reason: "Git 工作区必须先准备到 Sakura 开发分支" };
    if (gitDeliveryInFlight) return { allowed: false, reason: "已有 Git 交付操作正在进行，当前工具调用被阻止" };
    const expectedStatus: Record<string, GitDeliveryStatus> = {
      git_commit: "ready",
      git_push: "committed",
      git_create_pr: "pushed",
      git_merge_pr: "pr_open",
      git_rollback: "merged",
    };
    return gitDeliveryStatus === expectedStatus[toolName]
      ? { allowed: true }
      : { allowed: false, reason: `当前 Git 交付状态为 ${gitDeliveryStatus}，不能执行 ${toolName}` };
  }

  if (CHECK_TOOLS.has(toolName)) {
    if (stage !== "implementing") {
      return { allowed: false, reason: "Requirements must be confirmed before running automated checks" };
    }
    return planSubmitted
      ? { allowed: true }
      : { allowed: false, reason: "A task plan must be submitted before running automated checks" };
  }

  if (FILE_MUTATION_TOOLS.has(toolName)) {
    if (stage !== "implementing") {
      return { allowed: false, reason: "Requirements must be confirmed before editing files" };
    }
    if (reviewApproval === "required") {
      return { allowed: false, reason: "Review findings require user confirmation before editing files" };
    }
    if (gitStatus !== "prepared") {
      return { allowed: false, reason: "Git workspace must be prepared on a Sakura development branch before editing files" };
    }
    return planSubmitted
      ? { allowed: true }
      : { allowed: false, reason: "A task plan must be submitted before editing files" };
  }

  if (toolName !== "bash") {
    return { allowed: false, reason: "Unknown tools are blocked by Sakura policy" };
  }

  const command = getCommand(input);
  if (DANGEROUS_COMMAND.test(command)) {
    return { allowed: false, reason: "Dangerous command is blocked by Sakura policy" };
  }
  if (!isSafeShellCommand(command)) {
    return { allowed: false, reason: "Git calls or ambiguous shell syntax are blocked by Sakura policy" };
  }
  if (stage !== "implementing") {
    return { allowed: false, reason: "Requirements must be confirmed before running project commands" };
  }
  if (reviewApproval === "required") {
    return { allowed: false, reason: "Review findings require user confirmation before running project commands" };
  }
  if (gitStatus !== "prepared") {
    return { allowed: false, reason: "Git workspace must be prepared on a Sakura development branch before running project commands" };
  }
  return planSubmitted
    ? { allowed: true }
    : { allowed: false, reason: "A task plan must be submitted before running project commands" };
}

export function isSakuraMutationTool(toolName: string): boolean {
  return SAKURA_MUTATION_TOOLS.has(toolName);
}

function isExplicitMemoryConfirmation(input: unknown): boolean {
  return isRecord(input) && input.confirmed === true;
}

function isSafeShellCommand(command: string): boolean {
  if (AMBIGUOUS_SHELL.test(command)) return false;
  if (command.replaceAll("&&", "").includes("&")) return false;
  return command.split(/(?:&&|\|\||;|\n|\|)/u).every((segment) => {
    const tokens = segment.trim().split(/\s+/u).filter(Boolean);
    return !executesGit(tokens, skipAssignments(tokens, 0));
  });
}

function executesGit(tokens: string[], index: number): boolean {
  if (index >= tokens.length) return false;
  const command = basename(tokens[index]!);
  if (isGitExecutable(command)) return true;

  if (command === "env") {
    if (tokens.slice(index + 1).some(isEnvSplitStringOption)) return true;
    return executesGit(tokens, findWrappedCommand(tokens, index + 1, ENV_OPTIONS_WITH_VALUE, true));
  }
  if (command === "command") {
    if (isCommandQuery(tokens, index + 1)) return false;
    return executesGit(tokens, findWrappedCommand(tokens, index + 1, NO_OPTIONS_WITH_VALUE, false));
  }
  if (command === "nice") {
    return executesGit(tokens, findWrappedCommand(tokens, index + 1, NICE_OPTIONS_WITH_VALUE, false));
  }
  if (command === "nohup") {
    return executesGit(tokens, findWrappedCommand(tokens, index + 1, NO_OPTIONS_WITH_VALUE, false));
  }
  if (command === "time") {
    return executesGit(tokens, findWrappedCommand(tokens, index + 1, TIME_OPTIONS_WITH_VALUE, false));
  }
  if (command === "exec") {
    return executesGit(tokens, findWrappedCommand(tokens, index + 1, EXEC_OPTIONS_WITH_VALUE, false));
  }
  if (command === "xcrun") {
    return executesGit(tokens, findWrappedCommand(tokens, index + 1, XCRUN_OPTIONS_WITH_VALUE, false));
  }
  if (command === "npx" || command === "bunx") {
    return executesGit(tokens, findWrappedCommand(tokens, index + 1, PACKAGE_OPTIONS_WITH_VALUE, false));
  }
  if (command === "xargs") {
    return executesGit(tokens, findWrappedCommand(tokens, index + 1, XARGS_OPTIONS_WITH_VALUE, false));
  }
  if (command === "pnpm" || command === "npm" || command === "yarn") {
    const subcommandIndex = findWrappedCommand(tokens, index + 1, PACKAGE_OPTIONS_WITH_VALUE, false);
    const subcommand = tokens[subcommandIndex]?.toLowerCase();
    if (subcommand === "exec" || subcommand === "dlx") {
      return executesGit(tokens, findWrappedCommand(tokens, subcommandIndex + 1, PACKAGE_OPTIONS_WITH_VALUE, false));
    }
  }
  return false;
}

function isEnvSplitStringOption(token: string): boolean {
  return token.startsWith("-S")
    || token === "--split-string"
    || token.startsWith("--split-string=");
}

function isCommandQuery(tokens: string[], start: number): boolean {
  for (let index = start; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--" || !token.startsWith("-")) return false;
    if (/^-[pVv]*[Vv][pVv]*$/u.test(token)) return true;
  }
  return false;
}

function findWrappedCommand(
  tokens: string[],
  start: number,
  optionsWithValue: ReadonlySet<string>,
  allowAssignments: boolean,
): number {
  let index = start;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token === "--") return index + 1;
    if (allowAssignments && isAssignment(token)) {
      index += 1;
      continue;
    }
    if (!token.startsWith("-")) return index;
    const option = token.split("=", 1)[0]!;
    index += optionsWithValue.has(option) && !token.includes("=") ? 2 : 1;
  }
  return index;
}

function skipAssignments(tokens: string[], start: number): number {
  let index = start;
  while (index < tokens.length && isAssignment(tokens[index]!)) index += 1;
  return index;
}

function isAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/u.test(token);
}

function basename(token: string): string {
  return token.replace(/\\/gu, "/").split("/").at(-1)?.toLowerCase() ?? "";
}

function isGitExecutable(value: string): boolean {
  return value === "git"
    || value === "git.exe"
    || /^git-[a-z0-9][a-z0-9-]*(?:\.exe)?$/u.test(value);
}

function getCommand(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const command = (input as Record<string, unknown>).command;
  return typeof command === "string" ? command : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
