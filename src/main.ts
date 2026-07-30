import { VERSION } from "./version.js";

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

  io.stderr.write("Interactive runtime is not initialized yet.\n");
  return 1;
}
