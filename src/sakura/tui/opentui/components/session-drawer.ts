import { BoxRenderable, SelectRenderable, TextRenderable, type CliRenderer } from "@opentui/core";

import type { SessionTreeNodeSnapshot } from "../../protocol/schema.js";

export interface SakuraSessionDrawer {
  readonly root: BoxRenderable;
  readonly isOpen: boolean;
  update(nodes: readonly SessionTreeNodeSnapshot[]): void;
  open(): void;
  close(): void;
  dispose(): void;
}

export interface SakuraSessionDrawerOptions {
  renderer: CliRenderer;
  onSelect(id: string): void;
  onClose?(): void;
}

export function createSessionDrawer(options: SakuraSessionDrawerOptions): SakuraSessionDrawer {
  const root = new BoxRenderable(options.renderer, {
    position: "absolute",
    top: 1,
    left: 1,
    width: "52%",
    maxWidth: 72,
    height: "80%",
    flexDirection: "column",
    border: true,
    borderColor: "#b69ee8",
    backgroundColor: "#211b2e",
    padding: 1,
    zIndex: 80,
    visible: false,
    title: "会话树",
    bottomTitle: "Enter 跳转 · Esc 关闭",
  });
  const empty = new TextRenderable(options.renderer, { width: "100%", fg: "#9e91ae", content: "当前会话还没有可浏览的节点。" });
  let open = false;
  const closeDrawer = () => {
    open = false;
    root.visible = false;
  };
  const selector = new SelectRenderable(options.renderer, {
    width: "100%",
    height: "100%",
    options: [],
    showDescription: false,
    showSelectionIndicator: true,
    wrapSelection: true,
    textColor: "#cbb6e8",
    focusedTextColor: "#f2ebf7",
    selectedTextColor: "#211b2e",
    selectedBackgroundColor: "#d8c5ef",
    onKeyDown: (key) => {
      if (key.name !== "escape") return;
      key.preventDefault();
      closeDrawer();
      options.onClose?.();
    },
  });
  root.add(empty);
  root.add(selector);
  selector.on("itemSelected", (_index: number, option: { value?: unknown }) => {
    if (typeof option.value === "string") options.onSelect(option.value);
  });

  const update = (nodes: readonly SessionTreeNodeSnapshot[]) => {
    const selectedIndex = Math.max(nodes.findIndex((node) => node.selected), 0);
    selector.options = nodes.map((node) => ({
      name: `${"  ".repeat(Math.min(node.depth, 12))}${node.selected ? "● " : "○ "}${node.label}`,
      description: "",
      value: node.id,
    }));
    selector.selectedIndex = selectedIndex;
    empty.visible = nodes.length === 0;
    selector.visible = nodes.length > 0;
  };

  return {
    root,
    get isOpen() {
      return open;
    },
    update,
    open: () => {
      open = true;
      root.visible = true;
      if (selector.options.length > 0) selector.focus();
    },
    close: () => {
      closeDrawer();
    },
    dispose: () => root.destroyRecursively(),
  };
}
