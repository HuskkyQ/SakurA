import type { WorkflowStage } from "./types.js";

export interface ToolDecision {
  allowed: boolean;
  reason?: string;
}

const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls", "inspect_project", "submit_requirements"]);
const FILE_MUTATION_TOOLS = new Set(["edit", "write"]);
const GIT_WRITE = /\bgit\s+(?:add|branch\s+(?:-[dD]|--delete)|checkout|clean|commit|merge|pull|push|rebase|reset|restore|stash|switch|tag|cherry-pick|revert|remote|update-ref|worktree)\b/iu;
const DANGEROUS_COMMAND = /\bsudo\b|\brm\s+(?:(?:-[^\s]*r[^\s]*)|--recursive)\b|\bgit\s+reset\s+--hard\b|\bgit\s+clean\b|\bgit\s+push\b[^\n;|&]*(?:--force|-f)\b/iu;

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
  if (GIT_WRITE.test(command)) {
    return { allowed: false, reason: "Git writes must use Sakura's managed Git workflow" };
  }
  return stage === "implementing"
    ? { allowed: true }
    : { allowed: false, reason: "Requirements must be confirmed before running project commands" };
}

function getCommand(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const command = (input as Record<string, unknown>).command;
  return typeof command === "string" ? command : "";
}
