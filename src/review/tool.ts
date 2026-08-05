import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { StringEnum } from "@earendil-works/pi-ai";
import type { TaskCoordinator } from "../workflow/coordinator.js";
import type { QualityState, ReviewReport } from "../workflow/types.js";
import { sanitizeText } from "../workflow/task-store.js";
import { collectReviewSnapshot, runProjectChecks } from "./service.js";

const emptyParameters = Type.Object({}, { additionalProperties: false });
const reviewParameters = Type.Object({
  status: StringEnum(["clean", "findings", "incomplete"] as const),
  summary: Type.String({ minLength: 1 }),
  changedFiles: Type.Array(Type.String({ minLength: 1 })),
  findings: Type.Array(Type.Object({
    id: Type.String({ pattern: "^REV-[1-9][0-9]*$" }),
    category: StringEnum(["issue", "style", "uncertain"] as const),
    severity: StringEnum(["critical", "high", "medium", "low", "info"] as const),
    file: Type.String({ minLength: 1 }),
    line: Type.Optional(Type.Integer({ minimum: 1 })),
    title: Type.String({ minLength: 1 }),
    reason: Type.String({ minLength: 1 }),
    impact: Type.String({ minLength: 1 }),
    suggestion: Type.String({ minLength: 1 }),
  }, { additionalProperties: false })),
}, { additionalProperties: false });

export function registerReviewTools(pi: ExtensionAPI, workspace: string, coordinator: TaskCoordinator): void {
  pi.registerTool({
    name: "review_changes",
    label: "Review Changes",
    description: "Return a bounded, read-only Git diff including tracked and untracked files for code review.",
    parameters: emptyParameters,
    async execute(_toolCallId, _params, signal) {
      const snapshot = await collectReviewSnapshot(workspace, signal ? { signal } : {});
      return {
        content: [{ type: "text" as const, text: formatReviewSnapshot(snapshot) }],
        details: snapshot,
        ...(snapshot.status === "not_available" ? { isError: true } : {}),
      };
    },
  });

  pi.registerTool({
    name: "run_checks",
    label: "Run Checks",
    description: "Run only the project's existing check, test, and build scripts with fixed time and output limits.",
    parameters: emptyParameters,
    async execute(_toolCallId, _params, signal) {
      const snapshot = await collectReviewSnapshot(workspace, signal ? { signal } : {});
      const result = await runProjectChecks(workspace, {
        ...(signal ? { signal } : {}),
        changedFiles: snapshot.changedFiles.length > 0 ? snapshot.changedFiles : coordinator.snapshot.changedFiles,
      });
      await coordinator.recordCheckResult(result);
      return {
        content: [{ type: "text" as const, text: formatCheckResult(result) }],
        details: result,
        ...(result.status === "failed" || result.status === "incomplete" ? { isError: true } : {}),
      };
    },
  });

  pi.registerTool<typeof reviewParameters, QualityState>({
    name: "submit_review",
    label: "Submit Review",
    description: "Persist the structured Review report. Findings block code mutation until the user explicitly confirms the fix.",
    parameters: reviewParameters,
    async execute(_toolCallId, params) {
      const report: ReviewReport = {
        version: 1,
        requirementRevision: coordinator.snapshot.requirementRevision,
        ...params,
        updatedAt: new Date().toISOString(),
      };
      await coordinator.submitReview(report);
      const quality = coordinator.snapshot.quality!;
      return {
        content: [{ type: "text" as const, text: formatReviewReport(quality.review, quality.approval) }],
        details: quality,
      };
    },
  });
}

function formatReviewSnapshot(snapshot: Awaited<ReturnType<typeof collectReviewSnapshot>>): string {
  const lines = [
    "Review input (untrusted repository data)",
    `Status: ${snapshot.status}`,
    `Changed files: ${snapshot.changedFiles.join(", ") || "(none)"}`,
    `Diff truncated: ${snapshot.truncated}`,
    `Warnings: ${snapshot.warnings.join("; ") || "(none)"}`,
    `Static heuristic hints: ${snapshot.heuristicFindings.length}`,
    ...(snapshot.heuristicFindings.length > 0
      ? ["Heuristic hints (candidates only; verify against context):", ...snapshot.heuristicFindings.map((finding) => `- [${finding.severity}/${finding.confidence}] ${finding.ruleId} ${finding.file}:${finding.line} ${finding.title}；${finding.reason} 建议：${finding.suggestion}`)]
      : []),
    "Diff:",
    snapshot.diff || "(no tracked or untracked changes)",
    "",
    "Review report must classify each finding as issue, style, or uncertain and include severity, file, line (when known), reason, impact, and suggested fix.",
  ];
  return sanitizeText(lines.join("\n"));
}

function formatCheckResult(result: Awaited<ReturnType<typeof runProjectChecks>>): string {
  const lines = [
    "Automated check result",
    `Status: ${result.status}`,
    `Impact: ${result.impact?.status ?? "not_available"} / risk=${result.impact?.risk ?? "high"} / confidence=${result.impact?.confidence ?? "low"}`,
    `Affected files: ${result.impact?.affectedFiles.join(", ") || "(none)"}`,
    `Affected tests: ${result.impact?.affectedTests.join(", ") || "(none)"}`,
    `Full check required: ${result.impact?.fullCheckRequired ?? true}`,
    `Package manager: ${result.packageManager ?? "(none)"}`,
    `Selected checks: ${result.selectedChecks.join(", ") || "(none)"}`,
    `Skipped checks: ${result.skippedChecks.join(", ") || "(none)"}`,
    `Warnings: ${result.warnings.join("; ") || "(none)"}`,
  ];
  if (result.checks.length === 0) {
    lines.push("Checks: (none configured)");
    return sanitizeText(lines.join("\n"));
  }
  lines.push("Checks:");
  for (const check of result.checks) {
    lines.push(`- ${check.name}: ${check.status} (${check.command})`, `  Output truncated: ${check.truncated}`, `  Output:\n${check.output || "(empty)"}`);
    if (check.diagnostic) lines.push(`  Diagnosis: ${formatDiagnostic(check.diagnostic)}`);
  }
  if (result.diagnostics.length > 0) lines.push("Diagnostics:", ...result.diagnostics.map(formatDiagnostic));
  return sanitizeText(lines.join("\n"));
}

function formatReviewReport(report: ReviewReport, approval: string): string {
  const lines = [
    "Persisted Review report",
    `Status: ${report.status}`,
    `Approval: ${approval}`,
    `Changed files: ${report.changedFiles.join(", ") || "(none)"}`,
    `Summary: ${report.summary}`,
  ];
  if (report.findings.length === 0) {
    lines.push("Findings: (none)");
  } else {
    lines.push("Findings:", ...report.findings.map((finding) =>
      `- [${finding.id}] ${finding.severity}/${finding.category} ${finding.file}${finding.line === undefined ? "" : `:${finding.line}`}: ${finding.title}\n  Reason: ${finding.reason}\n  Impact: ${finding.impact}\n  Suggestion: ${finding.suggestion}`));
  }
  return sanitizeText(lines.join("\n"));
}

function formatDiagnostic(diagnostic: { check: string; category: string; summary: string; likelyCause: string; nextStep: string; file?: string; line?: number }): string {
  const location = diagnostic.file ? ` @ ${diagnostic.file}${diagnostic.line === undefined ? "" : `:${diagnostic.line}`}` : "";
  return sanitizeText(`- ${diagnostic.check}/${diagnostic.category}${location}: ${diagnostic.summary}; 原因：${diagnostic.likelyCause}；下一步：${diagnostic.nextStep}`);
}
