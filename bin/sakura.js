#!/usr/bin/env node

import { main } from "../dist/main.js";
import { sanitizeText } from "../dist/sakura/workflow/task-store.js";

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${sanitizeText(message)}\n`);
  process.exitCode = 1;
}
