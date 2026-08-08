import { Type, type Static } from "typebox";

import type { SakuraToolRegistry } from "../../core/ports/index.js";
import type { TaskCoordinator } from "../../workflow/coordinator.js";
import type { QualityState, ReviewReport } from "../../workflow/types.js";
import { sanitizeText } from "../../workflow/state/index.js";
import { collectReviewSnapshot, runProjectChecks } from "./service.js";

const emptyParameters = Type.Object({}, { additionalProperties: false });
const reviewParameters = Type.Object({
  status: Type.Union([Type.Literal("clean"), Type.Literal("findings"), Type.Literal("incomplete")]),
  summary: Type.String({ minLength: 1 }),
  changedFiles: Type.Array(Type.String({ minLength: 1 })),
  findings: Type.Array(Type.Object({
    id: Type.String({ pattern: "^REV-[1-9][0-9]*$" }),
    category: Type.Union([Type.Literal("issue"), Type.Literal("style"), Type.Literal("uncertain")]),
    severity: Type.Union([Type.Literal("critical"), Type.Literal("high"), Type.Literal("medium"), Type.Literal("low"), Type.Literal("info")]),
    file: Type.String({ minLength: 1 }),
    line: Type.Optional(Type.Integer({ minimum: 1 })),
    title: Type.String({ minLength: 1 }),
    reason: Type.String({ minLength: 1 }),
    impact: Type.String({ minLength: 1 }),
    suggestion: Type.String({ minLength: 1 }),
    requirementIds: Type.Optional(Type.Array(Type.String({ pattern: "^(BUG|FEATURE|NFR)-[1-9][0-9]*$" }))),
    confidence: Type.Optional(Type.Union([Type.Literal("high"), Type.Literal("medium"), Type.Literal("low")])),
    evidence: Type.Optional(Type.String({ minLength: 1 })),
  }, { additionalProperties: false })),
  coverage: Type.Optional(Type.Array(Type.Object({
    requirementId: Type.String({ pattern: "^(BUG|FEATURE|NFR)-[1-9][0-9]*$" }),
    status: Type.Union([Type.Literal("verified"), Type.Literal("not_verified"), Type.Literal("not_applicable")]),
    evidence: Type.String({ minLength: 1 }),
  }, { additionalProperties: false }))),
}, { additionalProperties: false });

export function registerReviewTools(registry: SakuraToolRegistry, workspace: string, coordinator: TaskCoordinator): void {
  registry.registerTool({
    name: "review_changes",
    label: "Review Changes",
    description: "Return a bounded, read-only Git diff including tracked and untracked files for code review.",
    parameters: emptyParameters,
    async execute({ context }) {
      const snapshot = await collectReviewSnapshot(workspace, context.signal ? { signal: context.signal } : {});
      return {
        content: [{ type: "text" as const, text: formatReviewSnapshot(snapshot) }],
        details: snapshot,
        ...(snapshot.status === "not_available" ? { isError: true } : {}),
      };
    },
  });

  registry.registerTool({
    name: "run_checks",
    label: "Run Checks",
    description: "Run only the project's existing check, test, and build scripts with fixed time and output limits.",
    parameters: emptyParameters,
    async execute({ context }) {
      const snapshot = await collectReviewSnapshot(workspace, context.signal ? { signal: context.signal } : {});
      const result = await runProjectChecks(workspace, {
        ...(context.signal ? { signal: context.signal } : {}),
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

  registry.registerTool<Static<typeof reviewParameters>, QualityState>({
    name: "submit_review",
    label: "Submit Review",
    description: "Persist the structured Review report. Findings block code mutation until the user explicitly confirms the fix.",
    parameters: reviewParameters,
    async execute({ params }) {
      const currentSnapshot = await collectReviewSnapshot(workspace);
      const quality = coordinator.snapshot.quality;
      const impact = quality?.impact;
      const checks = quality?.checks;
      const report: ReviewReport = {
        version: 1,
        requirementRevision: coordinator.snapshot.requirementRevision,
        ...params,
        evidence: {
          requirementIds: [...(coordinator.snapshot.confirmedRequirementIds.length > 0
            ? coordinator.snapshot.confirmedRequirementIds
            : coordinator.snapshot.requirements?.items.map((item) => item.id) ?? [])],
          affectedFiles: [...new Set([
            ...params.changedFiles,
            ...(impact?.affectedFiles ?? []),
          ])],
          affectedTests: [...(impact?.affectedTests ?? [])],
          selectedChecks: [...(checks?.selectedChecks ?? [])],
          checkStatus: checks?.status ?? "not_run",
        },
        diffFingerprint: currentSnapshot.fingerprint,
        coverage: params.coverage ?? [],
        updatedAt: new Date().toISOString(),
      };
      await coordinator.submitReview(report);
      const persistedQuality = coordinator.snapshot.quality!;
      return {
        content: [{ type: "text" as const, text: formatReviewReport(persistedQuality.review, persistedQuality.approval) }],
        details: persistedQuality,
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
    "Review report must classify each finding as issue, style, or uncertain and include severity, file, line (when known), reason, impact, suggested fix, requirement IDs, confidence, and evidence; also provide coverage for every confirmed requirement.",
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
    `Semantic Review: ${result.semantic?.status ?? "not_available"} / confidence=${result.semantic?.confidence ?? "low"}`,
    `Package manager: ${result.packageManager ?? "(none)"}`,
    `Selected checks: ${result.selectedChecks.join(", ") || "(none)"}`,
    `Skipped checks: ${result.skippedChecks.join(", ") || "(none)"}`,
    `Test gaps: ${result.testGaps.length}`,
    `Warnings: ${result.warnings.join("; ") || "(none)"}`,
  ];
  if (result.testGaps.length > 0) {
    lines.push("Advisory test gaps:", ...result.testGaps.map((gap) => `- ${gap.file}: ${gap.reason} 建议：${gap.suggestedTests.join(", ")}`));
  }
  if (result.semantic) {
    if (result.semantic.warnings.length > 0) lines.push("Semantic Review warnings:", ...result.semantic.warnings.map((warning) => `- ${warning}`));
    if (result.semantic.changes.length > 0) {
      lines.push("Semantic changes:", ...result.semantic.changes.map((change) => [
        `- [${change.kind}/${change.confidence}] ${change.file}:${change.line} ${change.name}: ${change.summary}`,
        `  ${change.evidence}`,
        `  Affected files: ${change.affectedFiles.join(", ") || "(none)"}`,
        `  Affected tests: ${change.affectedTests.join(", ") || "(none)"}`,
      ].join("\n")));
    }
  }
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
  if (report.evidence) {
    lines.push(
      `Evidence requirements: ${report.evidence.requirementIds.join(", ") || "(none)"}`,
      `Evidence affected files: ${report.evidence.affectedFiles.join(", ") || "(none)"}`,
      `Evidence affected tests: ${report.evidence.affectedTests.join(", ") || "(none)"}`,
      `Evidence checks: ${report.evidence.selectedChecks.join(", ") || "(none)"} (${report.evidence.checkStatus})`,
    );
  }
  if (report.coverage) {
    lines.push(
      `Requirement coverage: ${report.coverage.map((entry) => `${entry.requirementId}=${entry.status}`).join(", ") || "(none)"}`,
      `Uncovered requirements: ${report.uncoveredRequirementIds?.join(", ") || "(none)"}`,
    );
  }
  if (report.findings.length === 0) {
    lines.push("Findings: (none)");
  } else {
    lines.push("Findings:", ...report.findings.map((finding) =>
      `- [${finding.id}] ${finding.severity}/${finding.category} ${finding.file}${finding.line === undefined ? "" : `:${finding.line}`}: ${finding.title}\n  Requirements: ${finding.requirementIds?.join(", ") || "未关联"}\n  Confidence: ${finding.confidence ?? "未提供"}\n  Reason: ${finding.reason}\n  Impact: ${finding.impact}\n  Suggestion: ${finding.suggestion}${finding.evidence === undefined ? "" : `\n  Evidence: ${finding.evidence}`}`));
  }
  return sanitizeText(lines.join("\n"));
}

function formatDiagnostic(diagnostic: { check: string; category: string; summary: string; likelyCause: string; nextStep: string; file?: string; line?: number }): string {
  const location = diagnostic.file ? ` @ ${diagnostic.file}${diagnostic.line === undefined ? "" : `:${diagnostic.line}`}` : "";
  return sanitizeText(`- ${diagnostic.check}/${diagnostic.category}${location}: ${diagnostic.summary}; 原因：${diagnostic.likelyCause}；下一步：${diagnostic.nextStep}`);
}
