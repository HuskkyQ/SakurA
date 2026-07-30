import { realpath } from "node:fs/promises";

import { InteractiveMode } from "@earendil-works/pi-coding-agent";

import { createSakuraRuntime } from "./runtime/create-runtime.js";
import { VERSION } from "./version.js";
import { TaskCoordinator } from "./workflow/coordinator.js";

export interface CliIo {
  stdout: { write(chunk: string): void };
  stderr: { write(chunk: string): void };
}

export async function main(args: string[], io: CliIo = process): Promise<number> {
  if (args.length === 1 && args[0] === "--version") {
    io.stdout.write(`${VERSION}\n`);
    return 0;
  }

  if (args.length > 0) {
    io.stderr.write(`Unknown option: ${args[0]}\n`);
    return 2;
  }

  const workspace = await realpath(process.cwd());
  const coordinator = await TaskCoordinator.load(workspace);
  const runtime = await createSakuraRuntime(workspace, coordinator);
  try {
    const mode = new InteractiveMode(runtime, {
      migratedProviders: [],
      initialImages: [],
      initialMessages: [],
      ...(runtime.modelFallbackMessage ? { modelFallbackMessage: runtime.modelFallbackMessage } : {}),
    });
    await mode.run();
    return 0;
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}
