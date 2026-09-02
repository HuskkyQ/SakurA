import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import type { TaskState } from "../types.js";
import { isTaskState, sanitizeTaskState } from "./schema.js";

interface LockOptions {
  realpath: boolean;
  stale: number;
  update: number;
  retries: {
    retries: number;
    factor: number;
    minTimeout: number;
    maxTimeout: number;
    randomize: boolean;
  };
}

interface ProperLockfile {
  lock(path: string, options: LockOptions): Promise<() => Promise<void>>;
  check(path: string, options: Pick<LockOptions, "realpath">): Promise<boolean>;
}

const require = createRequire(import.meta.url);
const properLockfile = require("proper-lockfile") as ProperLockfile;

export class TaskStateConflictError extends Error {
  readonly code = "TASK_STATE_CONFLICT";

  constructor() {
    super("Task state changed since it was loaded");
    this.name = "TaskStateConflictError";
  }
}

export class TaskStore {
  readonly root: string;

  constructor(root = join(homedir(), ".sakura", "tasks")) {
    this.root = resolve(root);
  }

  pathFor(workspace: string): string {
    const hash = createHash("sha256").update(resolve(workspace)).digest("hex");
    return join(this.root, `${hash}.json`);
  }

  async load(workspace: string): Promise<TaskState | undefined> {
    const resolvedWorkspace = resolve(workspace);
    let contents: string;
    try {
      contents = await readFile(this.pathFor(resolvedWorkspace), "utf8");
    } catch (error: unknown) {
      if (isErrnoException(error, "ENOENT")) return undefined;
      throw error;
    }

    const state: unknown = stripLegacyPreflightState(JSON.parse(contents));
    if (!isTaskState(state)) throw new Error("Invalid or unsupported task state");
    if (state.workspace !== resolvedWorkspace) throw new Error("Task state workspace mismatch");
    return state;
  }

  async save(state: TaskState, expectedState: TaskState | undefined): Promise<void> {
    const filePath = this.pathFor(state.workspace);
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    await chmod(this.root, 0o700).catch(() => undefined);

    const sanitizedState = sanitizeTaskState(state);
    if (!isTaskState(sanitizedState)) throw new Error("Invalid task state");
    let committed = false;
    const release = await properLockfile.lock(filePath, {
      realpath: false,
      stale: 10_000,
      update: 2_000,
      retries: { retries: 20, factor: 1.2, minTimeout: 5, maxTimeout: 50, randomize: true },
    });
    try {
      await lstat(`${filePath}.lock`);
      const currentState = await this.load(state.workspace);
      if (taskStateToken(currentState) !== taskStateToken(expectedState)) throw new TaskStateConflictError();

      const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporaryPath, `${JSON.stringify(sanitizedState, null, 2)}\n`, { mode: 0o600 });
        await rename(temporaryPath, filePath);
        committed = true;
        await chmod(filePath, 0o600).catch(() => undefined);
      } finally {
        await unlink(temporaryPath).catch(() => undefined);
      }
    } finally {
      try {
        await release();
      } catch (error) {
        let lockRemains: boolean;
        try {
          lockRemains = await properLockfile.check(filePath, { realpath: false });
        } catch {
          throw error;
        }
        if (lockRemains || !committed) throw error;
        let committedStateMatches = false;
        try {
          committedStateMatches = taskStateToken(await this.load(state.workspace)) === taskStateToken(sanitizedState);
        } catch {
          throw error;
        }
        if (!committedStateMatches) throw error;
      }
    }
  }
}

function taskStateToken(state: TaskState | undefined): string {
  if (!state) return "missing";
  return createHash("sha256").update(JSON.stringify(sanitizeTaskState(state))).digest("hex");
}

/** Drop the marker written by the removed task-preprocessing gate. */
function stripLegacyPreflightState(value: unknown): unknown {
  if (!isRecord(value) || !Object.prototype.hasOwnProperty.call(value, "preflight")) return value;
  const state = { ...value };
  delete state.preflight;
  return state;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isErrnoException(error: unknown, code: string): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
