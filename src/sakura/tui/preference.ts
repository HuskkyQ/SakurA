import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type SakuraFrontend = "pi" | "sakura";

const TUI_FILE = "tui.json";
const DEFAULT_FRONTEND: SakuraFrontend = "sakura";

export async function readSakuraFrontendPreference(agentDir: string): Promise<SakuraFrontend> {
  try {
    const value: unknown = JSON.parse(await readFile(join(agentDir, TUI_FILE), "utf8"));
    return isFrontendPreference(value) ? value.frontend : DEFAULT_FRONTEND;
  } catch (error: unknown) {
    if (isErrno(error, "ENOENT") || error instanceof SyntaxError) return DEFAULT_FRONTEND;
    throw error;
  }
}

export async function writeSakuraFrontendPreference(agentDir: string, frontend: SakuraFrontend): Promise<void> {
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  const target = join(agentDir, TUI_FILE);
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ version: 1, frontend }, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, target);
  await chmod(target, 0o600).catch(() => undefined);
}

function isFrontendPreference(value: unknown): value is { version: 1; frontend: SakuraFrontend } {
  if (value === null || typeof value !== "object") return false;
  const preference = value as Record<string, unknown>;
  return preference.version === 1 && (preference.frontend === "pi" || preference.frontend === "sakura");
}

function isErrno(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}
