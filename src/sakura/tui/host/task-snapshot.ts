import type { TaskSnapshot } from "../protocol/schema.js";

export interface SakuraTaskSnapshotSource {
  readonly snapshot: {
    stage: string;
    changedFiles: readonly string[];
    plan?: { items: readonly { title: string; status: string }[] };
    quality?: { review: { status: string } };
  };
}

/**
 * Projects existing workflow state for display. This intentionally never
 * changes coordinator state, requests confirmation, or scans the worktree.
 */
export function readTaskSnapshot(coordinator: SakuraTaskSnapshotSource): TaskSnapshot {
  const state = coordinator.snapshot;
  const activeStep = state.plan?.items.find((item) => item.status === "in_progress")?.title;
  return {
    stage: state.stage,
    ...(activeStep === undefined ? {} : { activeStep }),
    review: state.quality?.review.status ?? "not_started",
    changedFileCount: state.changedFiles.length,
  };
}
