import { BoxRenderable, DiffRenderable, TextRenderable, type CliRenderer } from "@opentui/core";

import type { WorkspaceDiffSnapshot } from "../../protocol/schema.js";

export interface SakuraDiffOverlay {
  readonly root: BoxRenderable;
  readonly isOpen: boolean;
  readonly view: "unified" | "split";
  show(snapshot: WorkspaceDiffSnapshot): void;
  hide(): void;
  dispose(): void;
}

export function createDiffOverlay(options: { renderer: CliRenderer }): SakuraDiffOverlay {
  const root = new BoxRenderable(options.renderer, {
    position: "absolute",
    top: 1,
    left: 1,
    width: "98%",
    height: "90%",
    flexDirection: "column",
    border: true,
    borderColor: "#b69ee8",
    backgroundColor: "#211b2e",
    padding: 1,
    zIndex: 90,
    visible: false,
  });
  const header = new TextRenderable(options.renderer, { width: "100%", fg: "#f4e8ff" });
  const warning = new TextRenderable(options.renderer, { width: "100%", fg: "#f3d6a4", wrapMode: "word", visible: false });
  const diff = new DiffRenderable(options.renderer, {
    width: "100%",
    height: "100%",
    diff: "",
    view: preferredView(options.renderer),
    syncScroll: true,
    showLineNumbers: true,
    wrapMode: "none",
    fg: "#e7dff0",
    addedBg: "#173d31",
    removedBg: "#4a2734",
  });
  root.add(header);
  root.add(warning);
  root.add(diff);
  let open = false;
  const updateView = () => { diff.view = preferredView(options.renderer); };
  options.renderer.on("resize", updateView);

  return {
    root,
    get isOpen() {
      return open;
    },
    get view() {
      return diff.view;
    },
    show: (snapshot) => {
      open = true;
      root.visible = true;
      header.content = `只读 Diff · ${snapshot.changedFiles.length} 个文件 · Esc 关闭`;
      const warningText = [
        ...(snapshot.truncated ? ["Diff 已截断，仅展示安全范围内的内容。"] : []),
        ...snapshot.warnings,
      ].join("\n");
      warning.content = warningText;
      warning.visible = warningText.length > 0;
      diff.diff = snapshot.diff;
      updateView();
    },
    hide: () => {
      open = false;
      root.visible = false;
    },
    dispose: () => {
      options.renderer.off("resize", updateView);
      root.destroyRecursively();
    },
  };
}

function preferredView(renderer: CliRenderer): "unified" | "split" {
  return renderer.width < 100 ? "unified" : "split";
}
