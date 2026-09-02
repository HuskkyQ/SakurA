export const TASK_RAIL_BREAKPOINT = 100;
export type WorkbenchLayoutMode = "rail" | "compact";

export function getWorkbenchLayoutMode(width: number): WorkbenchLayoutMode {
  return width >= TASK_RAIL_BREAKPOINT ? "rail" : "compact";
}
