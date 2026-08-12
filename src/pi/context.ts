import { realpath } from "node:fs/promises";
import { resolve } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { GitService, type GitWorkspaceService } from "../sakura/features/git/service.js";
import { TaskCoordinator } from "../sakura/workflow/coordinator.js";
import { getLoopGuardOptions, LoopGuard } from "../sakura/workflow/loop-guard.js";
import { createTaskCheckpoint, type TraceCheckpointPhase } from "../sakura/workflow/trace.js";
import type { TraceRun } from "../sakura/workflow/trace.js";
import type { SakuraPiExtensionContext, SakuraPiExtensionOptions } from "./types.js";

export function createSakuraPiContext(
  pi: ExtensionAPI,
  workspace: string,
  coordinator: TaskCoordinator,
  options: SakuraPiExtensionOptions,
): SakuraPiExtensionContext {
  const workspacePath = resolve(workspace);
  const loopLimits = options.loopLimits ?? getLoopGuardOptions();
  const state = {
    loopTimer: undefined as ReturnType<typeof setTimeout> | undefined,
    activeTrace: undefined as TraceRun | undefined,
    traceOutcomeReason: undefined as string | undefined,
    routedPrompt: undefined as string | undefined,
    attemptedFallbacks: new Set<string>(),
    retryingWithFallback: false,
    coSubmittedMutationCallIds: new Set<string>(),
    inFlightMutations: new Map<string, { kind: "file"; path: string } | { kind: "bash" }>(),
    traceOutcome: "completed" as const,
  };
  const context: SakuraPiExtensionContext = {
    pi,
    workspacePath,
    workspaceRealPath: realpath(workspacePath).catch(() => undefined),
    coordinator,
    options,
    gitService: options.gitService ?? new GitService(workspacePath),
    multiAgent: options.multiAgent,
    loopGuard: new LoopGuard(loopLimits),
    loopLimits,
    state,
    recordTrace: async (operation: (run: TraceRun) => Promise<void>) => {
      const run = context.state.activeTrace;
      if (!run) return;
      try {
        await operation(run);
      } catch {
        // Trace persistence is diagnostic; it must not change the workflow gate.
      }
    },
    checkpointTrace: async (phase: TraceCheckpointPhase, reason?: string) => {
      const run = context.state.activeTrace;
      if (!run) return;
      await context.recordTrace((activeRun) => activeRun.checkpoint(
        createTaskCheckpoint(context.coordinator.snapshot, phase, reason),
      ));
    },
    stopLoopGuard: () => {
      if (context.state.loopTimer !== undefined) clearTimeout(context.state.loopTimer);
      context.state.loopTimer = undefined;
      context.loopGuard.stop();
    },
  };
  return context;
}
