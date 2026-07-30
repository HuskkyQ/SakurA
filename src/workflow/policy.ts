import type { WorkflowStage } from "./types.js";

export interface ToolDecision {
  allowed: boolean;
  reason?: string;
}

const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls", "inspect_project", "submit_requirements"]);
const FILE_MUTATION_TOOLS = new Set(["edit", "write"]);
const DANGEROUS_COMMAND = /\bsudo\b|\brm\s+(?:(?:-[^\s]*r[^\s]*)|--recursive)\b|\bgit\s+reset\s+--hard\b|\bgit\s+clean\b|\bgit\s+push\b[^\n;|&]*(?:--force|-f)\b/iu;
const AMBIGUOUS_SHELL = /['"\\$`(){}\[\]*?<>]/u;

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
  if (!isSafeShellCommand(command)) {
    return { allowed: false, reason: "Git calls or ambiguous shell syntax are blocked by Sakura policy" };
  }
  return stage === "implementing"
    ? { allowed: true }
    : { allowed: false, reason: "Requirements must be confirmed before running project commands" };
}

function isSafeShellCommand(command: string): boolean {
  if (AMBIGUOUS_SHELL.test(command)) return false;
  if (command.replaceAll("&&", "").includes("&")) return false;
  return command.split(/(?:&&|\|\||;|\n|\|)/u).every((segment) => {
    const tokens = segment.trim().split(/\s+/u).filter(Boolean);
    return tokens.every((token) => {
      const basename = token.replace(/\\/gu, "/").split("/").at(-1)?.toLowerCase();
      return basename !== "git"
        && basename !== "git.exe"
        && !/^git-[a-z0-9][a-z0-9-]*(?:\.exe)?$/u.test(basename ?? "");
    });
  });
}

function getCommand(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const command = (input as Record<string, unknown>).command;
  return typeof command === "string" ? command : "";
}
