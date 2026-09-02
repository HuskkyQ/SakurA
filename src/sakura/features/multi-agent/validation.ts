import type {
  SubagentBatchRequest,
  SubagentGateContext,
  SubagentRole,
  ValidatedSubagentTask,
} from "./types.js";

const ROLES = new Set<SubagentRole>(["scout", "planner", "reviewer"]);

export function validateSubagentBatch(
  request: SubagentBatchRequest,
  gate: SubagentGateContext,
): ValidatedSubagentTask[] {
  if (!Array.isArray(request.tasks) || request.tasks.length < 1 || request.tasks.length > 6) {
    throw new Error("A subagent batch must contain one to six tasks");
  }

  const tasks = request.tasks.map((task) => ({
    ...task,
    id: task.id.trim(),
    task: task.task.trim(),
    dependsOn: [...(task.dependsOn ?? [])],
  }));
  const ids = new Set<string>();
  for (const task of tasks) {
    if (!task.id || !task.task || !ROLES.has(task.role)) {
      throw new Error("Subagent id, role, and task are required");
    }
    if (ids.has(task.id)) throw new Error(`Subagent task id must be unique: ${task.id}`);
    ids.add(task.id);
    if (gate.cancelled || gate.stage === "completed" || gate.stage === "blocked") {
      throw new Error("Inactive or blocked tasks cannot start subagents");
    }
    if (task.role === "planner" && gate.stage !== "implementing") {
      throw new Error("Planner requires confirmed requirements");
    }
    if (task.role === "reviewer" && (gate.stage !== "implementing" || !gate.hasDiff)) {
      throw new Error("Reviewer requires an immutable Diff snapshot");
    }
  }

  for (const task of tasks) {
    const dependencies = new Set<string>();
    for (const dependency of task.dependsOn) {
      if (!ids.has(dependency)) throw new Error(`Unknown dependency: ${dependency}`);
      if (dependency === task.id) throw new Error("Subagent dependency graph contains a cycle");
      if (dependencies.has(dependency)) throw new Error(`Duplicate dependency: ${dependency}`);
      dependencies.add(dependency);
    }
  }

  const remaining = new Map(tasks.map((task) => [task.id, task.dependsOn.length]));
  const ready = tasks.filter((task) => task.dependsOn.length === 0).map((task) => task.id);
  for (let index = 0; index < ready.length; index += 1) {
    const completed = ready[index]!;
    for (const task of tasks) {
      if (!task.dependsOn.includes(completed)) continue;
      const next = (remaining.get(task.id) ?? 0) - 1;
      remaining.set(task.id, next);
      if (next === 0) ready.push(task.id);
    }
  }
  if (ready.length !== tasks.length) throw new Error("Subagent dependency graph contains a cycle");
  return tasks;
}
