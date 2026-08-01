import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  getAgentDir,
  type InlineExtension,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { AgentSessionServices } from "@earendil-works/pi-coding-agent";

import { createSakuraExtension } from "../workflow/extension.js";
import { TaskCoordinator } from "../workflow/coordinator.js";
import { SAKURA_SYSTEM_PROMPT } from "./system-prompt.js";

const ACTIVE_TOOLS = [
  "read",
  "grep",
  "find",
  "ls",
  "bash",
  "edit",
  "write",
  "inspect_project",
  "submit_requirements",
];

const SAKURA_EXTENSION_PATH = "<inline:sakura-workflow>";
const SAKURA_EXTENSION_TOOLS = new Set(["inspect_project", "submit_requirements"]);
const SAKURA_THEMES_PATH = fileURLToPath(new URL("../../themes", import.meta.url));

export async function createSakuraRuntime(workspace: string, coordinator: TaskCoordinator) {
  const workspacePath = await canonicalWorkspace(workspace);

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
      throw new Error(`Sakura cannot switch this runtime from ${workspacePath} to ${sessionWorkspacePath}`);
    }

    const settingsManager = SettingsManager.create(workspacePath, agentDir, { projectTrusted: false });
    const extension: InlineExtension = {
      name: "sakura-workflow",
      factory: createSakuraExtension(workspacePath, coordinator, {
        persistThemeSettings: async () => {
          await settingsManager.flush();
          const errors = settingsManager.drainErrors();
          if (errors.length > 0) {
            throw new Error(errors.map(({ error }) => error.message).join("; "));
          }
        },
      }),
    };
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
        additionalThemePaths: [SAKURA_THEMES_PATH],
        systemPromptOverride: () => SAKURA_SYSTEM_PROMPT,
        appendSystemPromptOverride: () => [],
        extensionFactories: [extension],
      },
    });
    assertSakuraWorkflowExtension(services);
    return {
      ...(await createAgentSessionFromServices({
        services,
        sessionManager,
        ...(sessionStartEvent ? { sessionStartEvent } : {}),
        tools: ACTIVE_TOOLS,
      })),
      services,
      diagnostics: services.diagnostics,
    };
  };

  return createAgentSessionRuntime(createRuntime, {
    cwd: workspacePath,
    agentDir: getAgentDir(),
    sessionManager: SessionManager.create(workspacePath),
  });
}

async function canonicalWorkspace(workspace: string): Promise<string> {
  const resolvedWorkspace = resolve(workspace);
  try {
    return await realpath(resolvedWorkspace);
  } catch {
    throw new Error(`Sakura workspace cannot be resolved: ${resolvedWorkspace}`);
  }
}

function assertSakuraWorkflowExtension(services: AgentSessionServices): void {
  const extensions = services.resourceLoader.getExtensions();
  if (extensions.errors.length > 0) {
    const details = extensions.errors.map(({ path, error }) => `${path}: ${error}`).join("; ");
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
