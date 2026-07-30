import { resolve } from "node:path";

import {
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  getAgentDir,
  type InlineExtension,
  SessionManager,
} from "@earendil-works/pi-coding-agent";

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

export async function createSakuraRuntime(workspace: string, coordinator: TaskCoordinator) {
  const workspacePath = resolve(workspace);
  const extension: InlineExtension = {
    name: "sakura-workflow",
    factory: createSakuraExtension(workspacePath, coordinator),
  };

  const createRuntime: CreateAgentSessionRuntimeFactory = async ({
    cwd,
    agentDir,
    sessionManager,
    sessionStartEvent,
  }) => {
    // The coordinator and inline extension are workspace-bound. Refuse a session
    // switch to another cwd instead of silently applying their old policy there.
    if (resolve(cwd) !== workspacePath) {
      throw new Error(`Sakura cannot switch this runtime from ${workspacePath} to ${resolve(cwd)}`);
    }

    const services = await createAgentSessionServices({
      cwd: workspacePath,
      agentDir,
      resourceLoaderOptions: {
        systemPromptOverride: () => SAKURA_SYSTEM_PROMPT,
        appendSystemPromptOverride: () => [],
        extensionFactories: [extension],
      },
    });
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
