import { BoxRenderable, TextRenderable, type CliRenderer } from "@opentui/core";

import type { SakuraToolCardState } from "../state.js";
import { SAKURA_TUI_THEME } from "../theme.js";

export interface SakuraToolCard {
  readonly root: BoxRenderable;
  update(tool: SakuraToolCardState): void;
  toggle(): void;
  dispose(): void;
}

export interface SakuraToolCardOptions {
  renderer: CliRenderer;
  tool: SakuraToolCardState;
  onToggle?(toolCallId: string): void;
}

export function createToolCard(options: SakuraToolCardOptions): SakuraToolCard {
  let tool = options.tool;
  const root = new BoxRenderable(options.renderer, {
    width: "100%",
    flexDirection: "column",
    border: true,
    borderColor: SAKURA_TUI_THEME.border,
    backgroundColor: SAKURA_TUI_THEME.panel,
    paddingX: 1,
    marginTop: 1,
    onMouseUp: () => options.onToggle?.(tool.id),
  });
  const title = new TextRenderable(options.renderer, { width: "100%", fg: SAKURA_TUI_THEME.accent });
  const status = new TextRenderable(options.renderer, { width: "100%", fg: SAKURA_TUI_THEME.muted });
  root.add(title);
  root.add(status);
  let detail: TextRenderable | undefined;

  const render = () => {
    title.content = `工具：${tool.name}`;
    status.content = tool.expanded
      ? `${toolStatusLabel(tool.status)} · 点击卡片或 Ctrl+O 收起`
      : `${toolStatusLabel(tool.status)} · Ctrl+O 查看详情`;
    if (detail) {
      root.remove(detail);
      detail.destroyRecursively();
      detail = undefined;
    }
    if (tool.expanded) {
      detail = new TextRenderable(options.renderer, {
        width: "100%",
        wrapMode: "word",
        fg: tool.status === "error" ? SAKURA_TUI_THEME.error : SAKURA_TUI_THEME.text,
        content: `参数：\n${formatJson(tool.args)}${tool.result === undefined ? "" : `\n结果：\n${formatJson(tool.result)}`}`,
      });
      root.add(detail);
    }
  };

  render();

  return {
    root,
    update: (next) => {
      tool = next;
      render();
    },
    toggle: () => options.onToggle?.(tool.id),
    dispose: () => {
      if (detail) {
        root.remove(detail);
        detail.destroyRecursively();
        detail = undefined;
      }
      root.destroyRecursively();
    },
  };
}

function toolStatusLabel(status: SakuraToolCardState["status"]): string {
  if (status === "running") return "执行中";
  return status === "error" ? "失败" : "已完成";
}

function formatJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "null";
  } catch {
    return "[无法显示]";
  }
}
