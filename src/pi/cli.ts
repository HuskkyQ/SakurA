import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { getAgentDir, InteractiveMode } from "@earendil-works/pi-coding-agent";

import { initializeSakuraAgentDir, initializeSakuraSkills, resolveSakuraAgentDir } from "../sakura/runtime/config.js";
import { updateSakuraPiPackages } from "./pi-update.js";
import { createSakuraRuntime } from "./runtime.js";
import { VERSION } from "../version.js";
import { TaskCoordinator } from "../sakura/workflow/coordinator.js";
import { sanitizeText } from "../sakura/workflow/state/index.js";

export interface CliIo {
  stdout: { write(chunk: string): void };
  stderr: { write(chunk: string): void };
}

export interface CliHooks {
  updatePi?: (io: CliIo) => Promise<number>;
}

export async function main(args: string[], io: CliIo = process, hooks: CliHooks = {}): Promise<number> {
  if (args.length === 1 && args[0] === "--version") {
    io.stdout.write(`${VERSION}\n`);
    return 0;
  }

  if (args.length === 1 && args[0] === "updatepi") {
    return hooks.updatePi === undefined ? updateSakuraPiPackages(io) : hooks.updatePi(io);
  }

  if (args.length > 0) {
    io.stderr.write(`Unknown option: ${sanitizeText(args[0] ?? "")}\n`);
    return 2;
  }

  const workspace = await realpath(process.cwd());
  const coordinator = await TaskCoordinator.load(workspace);
  const piAgentDir = getAgentDir();
  const sakuraAgentDir = resolveSakuraAgentDir();
  await initializeSakuraAgentDir(sakuraAgentDir, piAgentDir);
  await initializeSakuraSkills(sakuraAgentDir, [
    join(piAgentDir, "skills"),
    join(homedir(), ".agents", "skills"),
  ]);

  // Pi's InteractiveMode still reads a few UI paths through getAgentDir().
  // Override that lookup only for this Sakura process, then restore the caller's
  // environment before returning or throwing.
  const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = sakuraAgentDir;
  let runtime: Awaited<ReturnType<typeof createSakuraRuntime>> | undefined;
  try {
    runtime = await createSakuraRuntime(workspace, coordinator, sakuraAgentDir);
    const mode = new InteractiveMode(runtime, {
      migratedProviders: [],
      initialImages: [],
      initialMessages: [],
      ...(runtime.modelFallbackMessage ? { modelFallbackMessage: runtime.modelFallbackMessage } : {}),
    });
    await mode.run();
    return 0;
  } catch (error) {
    if (runtime) await runtime.dispose();
    throw error;
  } finally {
    if (previousPiAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
    }
  }
}
