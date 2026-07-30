import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import type { TaskState } from "./types.js";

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
      if (isErrnoException(error, "ENOENT")) {
        return undefined;
      }
      throw error;
    }

    const state: unknown = JSON.parse(contents);
    if (!isTaskState(state)) {
      throw new Error("Unsupported task state version");
    }
    if (state.workspace !== resolvedWorkspace) {
      throw new Error("Task state workspace mismatch");
    }

    return state;
  }

  async save(state: TaskState): Promise<void> {
    const filePath = this.pathFor(state.workspace);
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    await chmod(this.root, 0o700).catch(() => undefined);

    const temporaryPath = `${filePath}.${process.pid}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    await rename(temporaryPath, filePath);
    await chmod(filePath, 0o600).catch(() => undefined);
  }
}

function isErrnoException(error: unknown, code: string): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function isTaskState(value: unknown): value is TaskState {
  return typeof value === "object" && value !== null && "version" in value && value.version === 1 && "workspace" in value && typeof value.workspace === "string";
}
