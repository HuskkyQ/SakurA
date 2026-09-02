import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

const SKILL_MANIFEST_VERSION = 1;
const SKILL_MANIFEST_FILE = "skills-index.json";

interface SkillManifestRoot {
  path: string;
  mtimeMs: number;
  size: number;
}

interface SkillManifestEntry {
  path: string;
  mtimeMs: number;
  size: number;
}

interface SkillManifest {
  version: typeof SKILL_MANIFEST_VERSION;
  roots: SkillManifestRoot[];
  entries: SkillManifestEntry[];
}

export type SakuraSkillIndexStatus = "cached" | "refreshed";

export interface SakuraSkillPathsResult {
  status: SakuraSkillIndexStatus;
  skillPaths: string[];
  skillIndexPath: string;
}

export interface PrepareSakuraSkillPathsOptions {
  /**
   * Check source files before returning. Runtime startup skips this check so
   * the cached display can appear first; the background refresh enables it.
   */
  checkForChanges?: boolean;
}

/**
 * Return explicit SKILL.md paths from a small persistent manifest.
 *
 * Pi's default loader recursively scans every directory passed to it. Sakura
 * instead gives Pi the known files directly. Startup can reuse this manifest
 * without walking or stat'ing the full shared skills tree; a deferred check
 * later validates the known files and rebuilds the index only when needed.
 */
export async function prepareSakuraSkillPaths(
  agentDir: string,
  sourceSkillDirs: readonly string[],
  options: PrepareSakuraSkillPathsOptions = {},
): Promise<SakuraSkillPathsResult> {
  const resolvedAgentDir = resolve(agentDir);
  const roots = uniquePaths(sourceSkillDirs);
  await mkdir(resolvedAgentDir, { recursive: true, mode: 0o700 });
  const skillIndexPath = join(resolvedAgentDir, ".skills-index");

  const manifestPath = join(resolvedAgentDir, SKILL_MANIFEST_FILE);
  const manifest = await readSkillManifest(manifestPath);
  if (manifest && options.checkForChanges === false && await hasSkillIndex(skillIndexPath, manifest.entries.length)) {
    return { status: "cached", skillPaths: manifest.entries.map(({ path }) => path), skillIndexPath };
  }
  if (manifest && await isManifestCurrent(manifest, roots)) {
    if (await hasSkillIndex(skillIndexPath, manifest.entries.length)) {
      return { status: "cached", skillPaths: manifest.entries.map(({ path }) => path), skillIndexPath };
    }
    await rebuildSkillIndex(skillIndexPath, manifest.entries.map(({ path }) => path));
    return { status: "refreshed", skillPaths: manifest.entries.map(({ path }) => path), skillIndexPath };
  }

  const entries = await discoverSkillFiles(roots);
  const nextManifest: SkillManifest = {
    version: SKILL_MANIFEST_VERSION,
    roots: await snapshotRoots(roots),
    entries: await snapshotEntries(entries),
  };
  await writeSkillManifest(manifestPath, nextManifest);
  await rebuildSkillIndex(skillIndexPath, nextManifest.entries.map(({ path }) => path));
  return { status: "refreshed", skillPaths: nextManifest.entries.map(({ path }) => path), skillIndexPath };
}

async function readSkillManifest(path: string): Promise<SkillManifest | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!isSkillManifest(parsed)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

async function isManifestCurrent(manifest: SkillManifest, roots: readonly string[]): Promise<boolean> {
  if (manifest.roots.length !== roots.length || manifest.roots.some((root, index) => root.path !== roots[index])) {
    return false;
  }

  const currentRoots = await snapshotRoots(roots);
  if (!currentRoots.every((current, index) => sameSnapshot(current, manifest.roots[index]))) return false;

  for (const entry of manifest.entries) {
    let current: SkillManifestEntry;
    try {
      current = await snapshotEntry(entry.path);
    } catch {
      return false;
    }
    if (!sameSnapshot(current, entry)) return false;
  }
  return true;
}

async function discoverSkillFiles(roots: readonly string[]): Promise<string[]> {
  const discovered: string[] = [];
  for (const root of roots) {
    const rootEntries: string[] = [];
    await discoverSkillFilesFromDirectory(root, rootEntries, true);
    discovered.push(...rootEntries.sort(comparePaths));
  }
  return [...new Set(discovered)];
}

async function discoverSkillFilesFromDirectory(
  directory: string,
  discovered: string[],
  isRoot: boolean,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error: unknown) {
    if (isErrnoException(error) && error.code === "ENOENT") return;
    throw error;
  }

  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (entry.isSymbolicLink() || entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      await discoverSkillFilesFromDirectory(path, discovered, false);
    } else if (entry.isFile() && (entry.name === "SKILL.md" || (isRoot && entry.name.endsWith(".md")))) {
      discovered.push(path);
    }
  }
}

async function snapshotRoots(roots: readonly string[]): Promise<SkillManifestRoot[]> {
  const snapshots: SkillManifestRoot[] = [];
  for (const path of roots) {
    try {
      const info = await stat(path);
      snapshots.push({ path, mtimeMs: info.mtimeMs, size: info.size });
    } catch (error: unknown) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        snapshots.push({ path, mtimeMs: -1, size: -1 });
        continue;
      }
      throw error;
    }
  }
  return snapshots;
}

async function snapshotEntries(paths: readonly string[]): Promise<SkillManifestEntry[]> {
  const entries: SkillManifestEntry[] = [];
  for (const path of paths) {
    try {
      entries.push(await snapshotEntry(path));
    } catch {
      // Files can disappear during a background sync. Omit them and let the
      // next refresh discover the stable set again.
    }
  }
  return entries;
}

async function snapshotEntry(path: string): Promise<SkillManifestEntry> {
  const info = await stat(path);
  return { path, mtimeMs: info.mtimeMs, size: info.size };
}

async function writeSkillManifest(path: string, manifest: SkillManifest): Promise<void> {
  const temporaryPath = `${path}.tmp-${process.pid}`;
  await writeFile(temporaryPath, `${JSON.stringify(manifest)}\n`, { mode: 0o600 });
  await chmod(temporaryPath, 0o600).catch(() => undefined);
  await rename(temporaryPath, path);
  await chmod(path, 0o600).catch(() => undefined);
}

async function hasSkillIndex(path: string, expectedEntries: number): Promise<boolean> {
  try {
    const entries = await readdir(path, { withFileTypes: true });
    return entries.length === expectedEntries && entries.every((entry) => entry.isSymbolicLink());
  } catch {
    return false;
  }
}

async function rebuildSkillIndex(path: string, skillPaths: readonly string[]): Promise<void> {
  await rm(path, { recursive: true, force: true });
  await mkdir(path, { recursive: true, mode: 0o700 });
  for (const [index, skillPath] of skillPaths.entries()) {
    const cacheName = createHash("sha256").update(skillPath).digest("hex").slice(0, 24);
    const skillDirectory = basename(skillPath) === "SKILL.md";
    const target = skillDirectory ? dirname(skillPath) : skillPath;
    // Keep source precedence deterministic when Pi iterates the index.
    const orderedName = `${index.toString().padStart(5, "0")}-${cacheName}`;
    const linkPath = join(path, skillDirectory ? orderedName : `${orderedName}.md`);
    await symlink(target, linkPath, skillDirectory ? "dir" : "file");
  }
  await chmod(path, 0o700).catch(() => undefined);
}

function isSkillManifest(value: unknown): value is SkillManifest {
  if (!isRecord(value) || value.version !== SKILL_MANIFEST_VERSION || !Array.isArray(value.roots) || !Array.isArray(value.entries)) {
    return false;
  }
  return value.roots.every(isSnapshot) && value.entries.every(isSnapshot);
}

function isSnapshot(value: unknown): value is SkillManifestRoot | SkillManifestEntry {
  return isRecord(value)
    && typeof value.path === "string"
    && typeof value.mtimeMs === "number"
    && typeof value.size === "number";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameSnapshot(left: SkillManifestRoot | SkillManifestEntry, right: SkillManifestRoot | SkillManifestEntry | undefined): boolean {
  return right !== undefined
    && left.path === right.path
    && left.mtimeMs === right.mtimeMs
    && left.size === right.size;
}

function uniquePaths(paths: readonly string[]): string[] {
  return [...new Set(paths.map((path) => resolve(path)))];
}

function comparePaths(left: string, right: string): number {
  return left.localeCompare(right);
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
