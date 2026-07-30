import type { WorkflowStage } from "./types.js";

export interface ToolDecision {
  allowed: boolean;
  reason?: string;
}

const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls", "inspect_project", "submit_requirements"]);
const FILE_MUTATION_TOOLS = new Set(["edit", "write"]);
const DANGEROUS_COMMAND = /\bsudo\b|\brm\s+(?:(?:-[^\s]*r[^\s]*)|--recursive)\b|\bgit\s+reset\s+--hard\b|\bgit\s+clean\b|\bgit\s+push\b[^\n;|&]*(?:--force|-f)\b/iu;
const GIT_READ_ONLY = new Set(["blame", "cat-file", "describe", "diff", "for-each-ref", "fsck", "grep", "log", "ls-files", "merge-base", "name-rev", "rev-parse", "shortlog", "show", "status", "symbolic-ref", "verify-commit"]);
const GIT_OPTIONS_WITH_VALUE = new Set(["-C", "-c", "--config-env", "--exec-path", "--git-dir", "--namespace", "--super-prefix", "--work-tree"]);
const GIT_OPTIONS_WITHOUT_VALUE = new Set(["--bare", "--literal-pathspecs", "--no-optional-locks", "--no-pager", "--no-replace-objects", "--paginate", "--version"]);

export function decideToolCall(
  stage: WorkflowStage,
  toolName: string,
  input: unknown,
): ToolDecision {
  if (READ_ONLY_TOOLS.has(toolName)) return { allowed: true };

  if (FILE_MUTATION_TOOLS.has(toolName)) {
    return stage === "implementing"
      ? { allowed: true }
      : { allowed: false, reason: "Requirements must be confirmed before editing files" };
  }

  if (toolName !== "bash") {
    return { allowed: false, reason: "Unknown tools are blocked by Sakura policy" };
  }

  const command = getCommand(input);
  if (DANGEROUS_COMMAND.test(command)) {
    return { allowed: false, reason: "Dangerous command is blocked by Sakura policy" };
  }
  if (!hasOnlyReadOnlyGitCalls(command)) {
    return { allowed: false, reason: "Git writes must use Sakura's managed Git workflow" };
  }
  return stage === "implementing"
    ? { allowed: true }
    : { allowed: false, reason: "Requirements must be confirmed before running project commands" };
}

function hasOnlyReadOnlyGitCalls(command: string): boolean {
  for (const match of command.matchAll(/\bgit\b([^\n;|&]*)/giu)) {
    const args = (match[1] ?? "").trim().split(/\s+/u).filter(Boolean);
    let index = 0;
    while (args[index]?.startsWith("-")) {
      const option = args[index]!;
      if (option === "--") {
        index += 1;
        break;
      }
      if (GIT_OPTIONS_WITH_VALUE.has(option)) {
        index += 2;
        continue;
      }
      if (option.startsWith("-C") || option.startsWith("-c") || [...GIT_OPTIONS_WITH_VALUE].some((name) => option.startsWith(`${name}=`))) {
        index += 1;
        continue;
      }
      if (GIT_OPTIONS_WITHOUT_VALUE.has(option)) {
        index += 1;
        continue;
      }
      return false;
    }
    const subcommand = args[index];
    if (subcommand && !GIT_READ_ONLY.has(subcommand.toLowerCase())) return false;
  }
  return true;
}

function getCommand(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const command = (input as Record<string, unknown>).command;
  return typeof command === "string" ? command : "";
}
