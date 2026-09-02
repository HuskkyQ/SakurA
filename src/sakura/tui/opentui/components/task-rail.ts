import { BoxRenderable, TextRenderable, type CliRenderer } from "@opentui/core";

import type { TaskSnapshot } from "../../protocol/schema.js";
import {
  projectTaskWorkbench,
  TASK_PHASES,
  type TaskPhaseId,
  type TaskPhaseStatus,
  type TaskPhaseView,
  type TaskWorkbenchModel,
} from "../task-phases.js";
import { SAKURA_TUI_THEME } from "../theme.js";

export interface SakuraTaskRail {
  readonly root: BoxRenderable;
  update(snapshot: TaskSnapshot | undefined): void;
  selectPhase(id: TaskPhaseId): void;
  moveSelection(delta: -1 | 1): void;
  toggleDetails(): void;
  setCompact(compact: boolean): void;
  dispose(): void;
}

export function createTaskRail(options: { renderer: CliRenderer }): SakuraTaskRail {
  const root = new BoxRenderable(options.renderer, {
    width: 26,
    flexDirection: "column",
    flexShrink: 0,
    minHeight: 0,
    paddingX: 1,
    paddingY: 1,
    backgroundColor: SAKURA_TUI_THEME.panel,
    visible: false,
  });
  const header = new TextRenderable(options.renderer, {
    content: "任务交付",
    width: "100%",
    fg: SAKURA_TUI_THEME.accent,
  });
  const compactSummary = new TextRenderable(options.renderer, {
    width: "100%",
    fg: SAKURA_TUI_THEME.accent,
    bg: SAKURA_TUI_THEME.panelStrong,
    paddingX: 1,
    wrapMode: "word",
    visible: false,
  });
  const rows = new BoxRenderable(options.renderer, {
    width: "100%",
    flexDirection: "column",
    flexShrink: 0,
    backgroundColor: SAKURA_TUI_THEME.panel,
  });
  const rowViews = new Map<TaskPhaseId, TextRenderable>();
  for (const phase of TASK_PHASES) {
    const row = new TextRenderable(options.renderer, {
      width: "100%",
      fg: SAKURA_TUI_THEME.muted,
      bg: SAKURA_TUI_THEME.panel,
      wrapMode: "word",
    });
    rowViews.set(phase.id, row);
    rows.add(row);
  }
  const details = new BoxRenderable(options.renderer, {
    width: "100%",
    flexDirection: "column",
    flexShrink: 0,
    marginTop: 1,
    padding: 1,
    backgroundColor: SAKURA_TUI_THEME.panelStrong,
    visible: false,
  });
  const detailTitle = new TextRenderable(options.renderer, {
    width: "100%",
    fg: SAKURA_TUI_THEME.accent,
  });
  const detailText = new TextRenderable(options.renderer, {
    width: "100%",
    fg: SAKURA_TUI_THEME.text,
    wrapMode: "word",
  });
  details.add(detailTitle);
  details.add(detailText);
  root.add(header);
  root.add(compactSummary);
  root.add(rows);
  root.add(details);

  let model: TaskWorkbenchModel = projectTaskWorkbench(undefined);
  let selectedPhase: TaskPhaseId | undefined;
  let selectionPinned = false;
  let detailsVisible = false;
  let compact = false;

  const phaseById = (id: TaskPhaseId): TaskPhaseView | undefined => model.phases.find((phase) => phase.id === id);

  const render = () => {
    root.visible = model.visible;
    if (!model.visible) {
      details.visible = false;
      compactSummary.visible = false;
      rows.visible = false;
      return;
    }

    const activePhase = selectedPhase === undefined ? model.selectedPhase : phaseById(selectedPhase) === undefined ? model.selectedPhase : selectedPhase;
    selectedPhase = activePhase;
    const selected = activePhase === undefined ? undefined : phaseById(activePhase);
    header.visible = !compact;
    compactSummary.visible = compact;
    rows.visible = !compact;
    root.width = compact ? "100%" : 26;
    root.height = "auto";
    if (selected !== undefined) {
      compactSummary.content = `阶段：${selected.label} · ${selected.summary}`;
      detailTitle.content = `${selected.label} · ${selected.summary}`;
      detailText.content = selected.details.join("\n");
    }
    details.visible = detailsVisible && selected !== undefined;

    for (const phase of model.phases) {
      const row = rowViews.get(phase.id);
      if (row === undefined) continue;
      const isSelected = phase.id === selectedPhase;
      row.content = `${isSelected ? "›" : " "} ${statusSymbol(phase.status)} ${phase.label} · ${phase.summary}`;
      row.fg = isSelected ? SAKURA_TUI_THEME.accent : statusColor(phase.status);
      row.bg = isSelected ? SAKURA_TUI_THEME.panelStrong : SAKURA_TUI_THEME.panel;
    }
  };

  return {
    root,
    update: (snapshot) => {
      model = projectTaskWorkbench(snapshot);
      if (!model.visible) {
        selectedPhase = undefined;
        selectionPinned = false;
        detailsVisible = false;
      } else if (!selectionPinned || selectedPhase === undefined || phaseById(selectedPhase) === undefined) {
        selectedPhase = model.selectedPhase;
      }
      render();
    },
    selectPhase: (id) => {
      if (!model.visible || phaseById(id) === undefined) return;
      selectedPhase = id;
      selectionPinned = true;
      render();
    },
    moveSelection: (delta) => {
      if (!model.visible || model.phases.length === 0) return;
      const currentIndex = model.phases.findIndex((phase) => phase.id === selectedPhase);
      const startIndex = currentIndex < 0 ? 0 : currentIndex;
      const nextIndex = (startIndex + delta + model.phases.length) % model.phases.length;
      selectedPhase = model.phases[nextIndex]?.id;
      selectionPinned = true;
      render();
    },
    toggleDetails: () => {
      if (!model.visible) return;
      detailsVisible = !detailsVisible;
      render();
    },
    setCompact: (nextCompact) => {
      if (compact === nextCompact) return;
      compact = nextCompact;
      render();
    },
    dispose: () => root.destroyRecursively(),
  };
}

function statusSymbol(status: TaskPhaseStatus): string {
  switch (status) {
    case "current":
      return "●";
    case "completed":
      return "✓";
    case "blocked":
      return "!";
    case "pending":
      return "○";
    case "unavailable":
      return "—";
  }
}

function statusColor(status: TaskPhaseStatus): string {
  switch (status) {
    case "current":
      return SAKURA_TUI_THEME.accent;
    case "completed":
      return SAKURA_TUI_THEME.complete;
    case "blocked":
      return SAKURA_TUI_THEME.waiting;
    case "pending":
    case "unavailable":
      return SAKURA_TUI_THEME.muted;
  }
}
