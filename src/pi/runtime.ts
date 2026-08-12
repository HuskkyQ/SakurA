import { mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  type InlineExtension,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { AgentSessionServices, SessionStats } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";

import { createSakuraExtension } from "./extension.js";
import type { SakuraModelController } from "./types.js";
import { TaskCoordinator } from "../sakura/workflow/coordinator.js";
import { sanitizeText } from "../sakura/workflow/state/index.js";
import { createSakuraModelRoutingController, loadSakuraRoutingConfig } from "./model-routing.js";
import { inspectSakuraProviderConfig, migrateSakuraProviderConfig } from "../sakura/runtime/provider-config.js";
import { indexSakuraSessionHistory, readSakuraSessionHistory } from "../sakura/features/session/history.js";
import { SAKURA_SYSTEM_PROMPT } from "../sakura/runtime/system-prompt.js";
import { resolveSakuraAgentDir } from "../sakura/runtime/config.js";
import { prepareSakuraSkillPaths } from "../sakura/runtime/skills.js";
import type { SakuraUsageController } from "./usage.js";
import { TraceStore } from "../sakura/workflow/trace.js";
import { createMultiAgentConfigController, loadMultiAgentConfig } from "../sakura/features/multi-agent/config.js";
import { MultiAgentCoordinator } from "../sakura/features/multi-agent/coordinator.js";
import { JsonlMultiAgentTraceStore } from "../sakura/features/multi-agent/trace.js";
import { PiSubagentRunner } from "./multi-agent-session.js";

const ACTIVE_TOOLS = [
  "read",
  "grep",
  "find",
  "ls",
  "bash",
  "edit",
  "write",
  "inspect_project",
  "inspect_symbols",
  "knowledge_index",
  "knowledge_search",
  "knowledge_status",
  "memory_search",
  "memory_status",
  "memory_save",
  "memory_delete",
  "user_memory_search",
  "user_memory_status",
  "user_memory_save",
  "user_memory_delete",
  "session_search",
  "session_read",
  "subagents",
  "submit_requirements",
  "suggest_plan",
  "submit_plan",
  "update_plan",
  "trace_requirements",
  "task_readiness",
  "web_search",
  "fetch_url",
  "prepare_git_workspace",
  "git_status",
  "git_commit_preview",
  "git_commit",
  "git_push",
  "git_create_pr",
  "git_merge_pr",
  "git_rollback",
  "review_changes",
  "run_checks",
  "submit_review",
];

const SAKURA_EXTENSION_PATH = "<inline:sakura-workflow>";
const SAKURA_EXTENSION_TOOLS = new Set(["fetch_url", "git_commit", "git_commit_preview", "git_create_pr", "git_merge_pr", "git_push", "git_rollback", "git_status", "inspect_project", "inspect_symbols", "knowledge_index", "knowledge_search", "knowledge_status", "memory_search", "memory_status", "memory_save", "memory_delete", "user_memory_search", "user_memory_status", "user_memory_save", "user_memory_delete", "session_search", "session_read", "subagents", "prepare_git_workspace", "review_changes", "run_checks", "suggest_plan", "submit_plan", "submit_requirements", "submit_review", "task_readiness", "trace_requirements", "update_plan", "web_search"]);
const SAKURA_THEMES_PATH = fileURLToPath(new URL("../../themes", import.meta.url));

export async function createSakuraRuntime(
  workspace: string,
  coordinator: TaskCoordinator,
  agentDir = resolveSakuraAgentDir(),
) {
  const workspacePath = await canonicalWorkspace(workspace);
  const sakuraAgentDir = resolve(agentDir);
  await mkdir(join(sakuraAgentDir, "skills"), { recursive: true, mode: 0o700 });
  await coordinator.markMultiAgentLeaseStale();
  const multiAgentConfig = createMultiAgentConfigController(sakuraAgentDir, await loadMultiAgentConfig(sakuraAgentDir));
  const multiAgent = new MultiAgentCoordinator({
    workspace: workspacePath,
    lease: coordinator,
    config: multiAgentConfig,
    runner: new PiSubagentRunner({ workspace: workspacePath, agentDir: sakuraAgentDir, knowledgeStoreDir: sakuraAgentDir }),
    traceStore: new JsonlMultiAgentTraceStore(sakuraAgentDir),
  });

  const createRuntime: CreateAgentSessionRuntimeFactory = async ({
    cwd,
    agentDir,
    sessionManager,
    sessionStartEvent,
  }) => {
    const sessionWorkspacePath = await canonicalWorkspace(cwd);
    // The coordinator and inline extension are workspace-bound. Refuse a session
    // switch to another cwd instead of silently applying their old policy there.
    if (sessionWorkspacePath !== workspacePath) {
      throw new Error("Sakura cannot switch this runtime to another workspace");
    }

    const settingsManager = SettingsManager.create(workspacePath, agentDir, { projectTrusted: false });
    const modelRouting = createSakuraModelRoutingController(agentDir, await loadSakuraRoutingConfig(agentDir));
    let currentSession: { setModel(model: Model<Api>): Promise<void>; getSessionStats(): SessionStats } | undefined;
    const flushSettings = async () => {
      await settingsManager.flush();
      const errors = settingsManager.drainErrors();
      if (errors.length > 0) {
        throw new Error(errors.map(({ error }) => error.message).join("; "));
      }
    };
    const modelController: SakuraModelController = {
      setModel: async (model) => {
        if (!currentSession) throw new Error("Sakura 模型运行时尚未准备完成");
        await currentSession.setModel(model);
        await flushSettings();
      },
    };
    const usageController: SakuraUsageController = {
      getSessionStats: () => {
        if (!currentSession) throw new Error("Sakura 会话运行时尚未准备完成");
        return currentSession.getSessionStats();
      },
    };
    const extension: InlineExtension = {
      name: "sakura-workflow",
      factory: createSakuraExtension(workspacePath, coordinator, {
        persistThemeSettings: flushSettings,
        persistModelSettings: flushSettings,
        modelController,
        modelRouting,
        providerConfig: {
          inspect: () => inspectSakuraProviderConfig(agentDir),
          migrate: (sourceAgentDir) => migrateSakuraProviderConfig(agentDir, sourceAgentDir),
        },
        sessionHistory: {
          search: (query, maxResults) => indexSakuraSessionHistory(workspacePath, sessionManager.getSessionDir(), {
            ...(query === undefined ? {} : { query }),
            ...(maxResults === undefined ? {} : { maxResults }),
          }),
          read: (sessionId, maxMessages) => readSakuraSessionHistory(workspacePath, sessionManager.getSessionDir(), sessionId, {
            ...(maxMessages === undefined ? {} : { maxMessages }),
          }),
        },
        sessionHistoryDirectory: sessionManager.getSessionDir(),
        usageController,
        knowledgeStoreDir: agentDir,
        networkAgentDir: agentDir,
        traceStore: new TraceStore(join(agentDir, "runs")),
        multiAgent,
        multiAgentConfig,
      }),
    };
    const skillSources = [join(agentDir, "skills"), join(homedir(), ".agents", "skills")];
    const skillIndex = await prepareSakuraSkillPaths(agentDir, skillSources, { checkForChanges: false });
    const services = await createAgentSessionServices({
      cwd: workspacePath,
      agentDir,
      settingsManager,
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        // Pi scans this small managed index instead of recursively walking the
        // full Sakura and shared skills trees on every startup.
        additionalSkillPaths: [skillIndex.skillIndexPath],
        skillsOverride: ({ skills, diagnostics }) => {
          const uniqueSkills = new Map<string, (typeof skills)[number]>();
          for (const skill of skills) uniqueSkills.set(skill.name, skill);
          const resolvedDiagnostics = diagnostics.filter(({ type, collision }) =>
            type !== "collision" || collision?.resourceType !== "skill",
          );
          return { skills: [...uniqueSkills.values()], diagnostics: resolvedDiagnostics };
        },
        additionalThemePaths: [SAKURA_THEMES_PATH],
        systemPromptOverride: () => SAKURA_SYSTEM_PROMPT,
        appendSystemPromptOverride: () => [],
        extensionFactories: [extension],
      },
    });
    assertSakuraWorkflowExtension(services);
    const sessionResult = await createAgentSessionFromServices({
      services,
      sessionManager,
      ...(sessionStartEvent ? { sessionStartEvent } : {}),
      tools: ACTIVE_TOOLS,
    });
    currentSession = sessionResult.session;
    const refreshSkillsAfterStartup = async () => {
      if (!sessionResult.session.isIdle) return;
      const refreshed = await prepareSakuraSkillPaths(agentDir, skillSources);
      if (refreshed.status === "refreshed") await sessionResult.session.reload();
    };
    const refreshTimer = setTimeout(() => {
      void refreshSkillsAfterStartup().catch(() => undefined);
    }, 1000);
    refreshTimer.unref?.();
    return {
      ...sessionResult,
      services,
      diagnostics: services.diagnostics,
    };
  };

  return createAgentSessionRuntime(createRuntime, {
    cwd: workspacePath,
    agentDir: sakuraAgentDir,
    sessionManager: SessionManager.create(workspacePath, getSakuraSessionDir(workspacePath, sakuraAgentDir)),
  });
}

function getSakuraSessionDir(workspace: string, agentDir: string): string {
  const safeWorkspace = `--${resolve(workspace).replace(/^[/\\]/u, "").replace(/[/\\:]/gu, "-")}--`;
  return join(agentDir, "sessions", safeWorkspace);
}

async function canonicalWorkspace(workspace: string): Promise<string> {
  const resolvedWorkspace = resolve(workspace);
  try {
    return await realpath(resolvedWorkspace);
  } catch {
    throw new Error("Sakura workspace cannot be resolved");
  }
}

function assertSakuraWorkflowExtension(services: AgentSessionServices): void {
  const extensions = services.resourceLoader.getExtensions();
  if (extensions.errors.length > 0) {
    const details = extensions.errors.map(({ path, error }) => `${sanitizeText(path)}: ${sanitizeText(String(error))}`).join("; ");
    throw new Error(`Sakura workflow extension failed to load: ${details}`);
  }
  const workflowExtension = extensions.extensions.find(({ path }) => path === SAKURA_EXTENSION_PATH);
  if (!workflowExtension) {
    throw new Error("Sakura workflow extension failed to load: inline extension is missing");
  }
  if (extensions.extensions.some(({ path }) => path !== SAKURA_EXTENSION_PATH)) {
    throw new Error("Sakura workflow extension failed to load: unexpected extension was loaded");
  }
  const registeredTools = new Set(workflowExtension.tools.keys());
  if (registeredTools.size !== SAKURA_EXTENSION_TOOLS.size || [...SAKURA_EXTENSION_TOOLS].some((name) => !registeredTools.has(name))) {
    throw new Error("Sakura workflow extension failed to load: required tools are missing or conflict");
  }
}
