import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { GitWorkspaceService } from "../sakura/features/git/service.js";
import type { SakuraModelRoutingController } from "./model-routing.js";
import type { SakuraProviderConfigController } from "../sakura/runtime/provider-config.js";
import type { SakuraUsageController } from "./usage.js";
import type { SakuraSessionHistoryController } from "../sakura/features/session/history.js";
import type { TaskCoordinator } from "../sakura/workflow/coordinator.js";
import type { LoopGuard, LoopGuardOptions } from "../sakura/workflow/loop-guard.js";
import type { TraceCheckpointPhase, TraceRun, TraceStore } from "../sakura/workflow/trace.js";
import type { MultiAgentCoordinator } from "../sakura/features/multi-agent/coordinator.js";
import type { MultiAgentConfigController } from "../sakura/features/multi-agent/config.js";
import type { SakuraFrontend } from "../sakura/tui/preference.js";

export interface SakuraModelController {
  setModel(model: Model<Api>): Promise<void>;
}

export interface SakuraTuiPreferenceController {
  write(frontend: SakuraFrontend): Promise<void>;
}

/**
 * Explicit dependencies required by the Pi adapter. Sakura workflow modules
 * do not need to know about ExtensionContext or InteractiveMode.
 */
export interface SakuraPiExtensionOptions {
  persistThemeSettings(): Promise<void>;
  persistModelSettings?: () => Promise<void>;
  modelController?: SakuraModelController;
  modelRouting?: SakuraModelRoutingController;
  usageController?: SakuraUsageController;
  providerConfig?: SakuraProviderConfigController;
  sessionHistory?: SakuraSessionHistoryController;
  sessionHistoryDirectory?: string;
  knowledgeStoreDir?: string;
  networkAgentDir?: string;
  loopLimits?: LoopGuardOptions;
  gitService?: GitWorkspaceService;
  traceStore?: TraceStore;
  multiAgent?: MultiAgentCoordinator;
  multiAgentConfig?: MultiAgentConfigController;
  applyStartupUiSettings?: () => void;
  startupSkillNames?: () => readonly string[];
  tuiPreference?: SakuraTuiPreferenceController;
}

export type SakuraExtensionOptions = SakuraPiExtensionOptions;

export type SakuraMutation = { kind: "file"; path: string } | { kind: "bash" };

export interface SakuraPiExtensionState {
  loopTimer: ReturnType<typeof setTimeout> | undefined;
  activeTrace: TraceRun | undefined;
  traceOutcome: "completed" | "failed" | "paused";
  traceOutcomeReason: string | undefined;
  attemptedFallbacks: Set<string>;
  routedPrompt: string | undefined;
  retryingWithFallback: boolean;
  coSubmittedMutationCallIds: Set<string>;
  inFlightMutations: Map<string, SakuraMutation>;
}

export interface SakuraPiExtensionContext {
  readonly workspacePath: string;
  readonly workspaceRealPath: Promise<string | undefined>;
  readonly coordinator: TaskCoordinator;
  readonly options: SakuraPiExtensionOptions;
  readonly gitService: GitWorkspaceService;
  readonly multiAgent: MultiAgentCoordinator | undefined;
  readonly loopGuard: LoopGuard;
  readonly loopLimits: LoopGuardOptions;
  readonly state: SakuraPiExtensionState;
  readonly pi: ExtensionAPI;
  recordTrace(operation: (run: TraceRun) => Promise<void>): Promise<void>;
  checkpointTrace(phase: TraceCheckpointPhase, reason?: string): Promise<void>;
  stopLoopGuard(): void;
}
