import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

import { TaskCoordinator } from "../sakura/workflow/coordinator.js";
import { createSakuraPiContext } from "./context.js";
import { registerSakuraCommands } from "./register-commands.js";
import { registerSakuraLifecycle } from "./lifecycle.js";
import { registerSakuraTools } from "./register-tools.js";
import type { SakuraPiExtensionOptions } from "./types.js";

/**
 * Pi composition root. All Sakura capabilities are registered through explicit
 * adapters so the workflow layer remains independent from Pi UI details.
 */
export function createSakuraExtension(
  workspace: string,
  coordinator: TaskCoordinator,
  options: SakuraPiExtensionOptions,
): ExtensionFactory {
  return (pi) => {
    const context = createSakuraPiContext(pi, workspace, coordinator, options);
    registerSakuraTools(pi, context);
    registerSakuraCommands(pi, context);
    registerSakuraLifecycle(pi, context);
  };
}

export type { SakuraModelController, SakuraPiExtensionOptions, SakuraExtensionOptions } from "./types.js";
