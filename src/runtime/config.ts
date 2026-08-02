import { access, chmod, copyFile, mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const SAKURA_AGENT_DIR_ENV = "SAKURA_AGENT_DIR";

// Sakura inherits Pi's model/auth settings once, but keeps resources and
// conversations separate so Pi extensions and sessions cannot leak across apps.
export const SAKURA_CONFIG_FILES = [
  "settings.json",
  "models.json",
  "models-store.json",
  "auth.json",
  "keybindings.json",
] as const;

const INITIALIZATION_MARKER = ".sakura-config-initialized";
const SKILLS_INITIALIZATION_MARKER = ".sakura-skills-initialized";

export interface SakuraAgentDirInitialization {
  agentDir: string;
  sourceAgentDir: string;
  copiedFiles: string[];
}

export function resolveSakuraAgentDir(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string {
  const configured = env[SAKURA_AGENT_DIR_ENV]?.trim();
  if (!configured) return resolve(home, ".sakura", "agent");
  if (configured === "~") return resolve(home);
  if (configured.startsWith("~/")) return resolve(home, configured.slice(2));
  return resolve(configured);
}

export async function initializeSakuraAgentDir(
  agentDir: string,
  sourceAgentDir: string,
): Promise<SakuraAgentDirInitialization> {
  const resolvedAgentDir = resolve(agentDir);
  const resolvedSourceAgentDir = resolve(sourceAgentDir);
  if (resolvedAgentDir === resolvedSourceAgentDir) {
    return { agentDir: resolvedAgentDir, sourceAgentDir: resolvedSourceAgentDir, copiedFiles: [] };
  }

  await mkdir(resolvedAgentDir, { recursive: true, mode: 0o700 });
  await chmod(resolvedAgentDir, 0o700).catch(() => undefined);
  const marker = join(resolvedAgentDir, INITIALIZATION_MARKER);
  try {
    await access(marker);
    return { agentDir: resolvedAgentDir, sourceAgentDir: resolvedSourceAgentDir, copiedFiles: [] };
  } catch (error: unknown) {
    if (!isErrnoException(error) || error.code !== "ENOENT") throw error;
  }

  const copiedFiles: string[] = [];
  for (const fileName of SAKURA_CONFIG_FILES) {
    const source = join(resolvedSourceAgentDir, fileName);
    const destination = join(resolvedAgentDir, fileName);
    try {
      await copyFile(source, destination, constants.COPYFILE_EXCL);
      await chmod(destination, 0o600).catch(() => undefined);
      copiedFiles.push(fileName);
    } catch (error: unknown) {
      const code = isErrnoException(error) ? error.code : undefined;
      if (code === "ENOENT" || code === "EEXIST") continue;
      throw error;
    }
  }

  try {
    await writeFile(marker, "Sakura configuration initialized from Pi.\n", { mode: 0o600, flag: "wx" });
  } catch (error: unknown) {
    if (!isErrnoException(error) || error.code !== "EEXIST") throw error;
  }

  return { agentDir: resolvedAgentDir, sourceAgentDir: resolvedSourceAgentDir, copiedFiles };
}

export interface SakuraSkillsInitialization {
  agentDir: string;
  copiedSkills: string[];
}

export async function initializeSakuraSkills(
  agentDir: string,
  sourceSkillDirs: string[],
): Promise<SakuraSkillsInitialization> {
  const resolvedAgentDir = resolve(agentDir);
  await mkdir(resolvedAgentDir, { recursive: true, mode: 0o700 });
  const marker = join(resolvedAgentDir, SKILLS_INITIALIZATION_MARKER);
  try {
    await access(marker);
    return { agentDir: resolvedAgentDir, copiedSkills: [] };
  } catch (error: unknown) {
    if (!isErrnoException(error) || error.code !== "ENOENT") throw error;
  }

  const targetSkillsDir = join(resolvedAgentDir, "skills");
  await mkdir(targetSkillsDir, { recursive: true, mode: 0o700 });
  const copiedSkills = new Set<string>();
  for (const sourceSkillDir of sourceSkillDirs) {
    const sourceRoot = resolve(sourceSkillDir);
    let entries;
    try {
      entries = await readdir(sourceRoot, { withFileTypes: true });
    } catch (error: unknown) {
      if (isErrnoException(error) && error.code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const source = join(sourceRoot, entry.name);
      const destination = join(targetSkillsDir, entry.name);
      const copied = entry.isDirectory()
        ? await copySkillTree(source, destination)
        : entry.isFile() && entry.name.endsWith(".md")
          ? await copySkillFile(source, destination)
          : false;
      if (copied) copiedSkills.add(entry.isDirectory() ? entry.name : entry.name.replace(/\.md$/u, ""));
    }
  }

  try {
    await writeFile(marker, "Sakura skills initialized from Pi.\n", { mode: 0o600, flag: "wx" });
  } catch (error: unknown) {
    if (!isErrnoException(error) || error.code !== "EEXIST") throw error;
  }

  return { agentDir: resolvedAgentDir, copiedSkills: [...copiedSkills] };
}

async function copySkillTree(source: string, destination: string): Promise<boolean> {
  await mkdir(destination, { recursive: true, mode: 0o700 });
  let copied = false;
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const sourceEntry = join(source, entry.name);
    const destinationEntry = join(destination, entry.name);
    if (entry.isDirectory()) {
      copied = (await copySkillTree(sourceEntry, destinationEntry)) || copied;
    } else if (entry.isFile()) {
      copied = (await copySkillFile(sourceEntry, destinationEntry)) || copied;
    }
  }
  return copied;
}

async function copySkillFile(source: string, destination: string): Promise<boolean> {
  try {
    await copyFile(source, destination, constants.COPYFILE_EXCL);
    const sourceMode = (await stat(source)).mode & 0o777;
    await chmod(destination, sourceMode).catch(() => undefined);
    return true;
  } catch (error: unknown) {
    if (isErrnoException(error) && error.code === "EEXIST") return false;
    throw error;
  }
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
