import { BoxRenderable, TextRenderable, type CliRenderer, type KeyEvent } from "@opentui/core";

import { piBuiltinSlashSuggestions } from "../../host/pi-command-registry.js";

export interface SakuraCommandSuggestion {
  command: string;
  description: string;
}

// This is intentionally Sakura-owned command assistance only. Pi built-in
// commands will be supplied by the Node Host command registry in P2.
export const SAKURA_COMMAND_SUGGESTIONS: readonly SakuraCommandSuggestion[] = [
  { command: "/sakura-status", description: "查看 Sakura 当前任务状态" },
  { command: "/sakura-trace", description: "查看或恢复任务 Trace" },
  { command: "/sakura-resume", description: "继续 Sakura 任务" },
  { command: "/sakura-cancel", description: "取消 Sakura 当前任务" },
  { command: "/sakura-usage", description: "查看本次会话用量" },
  { command: "/sakura-model", description: "选择 Sakura 模型" },
  { command: "/sakura-routing", description: "查看模型路由" },
  { command: "/sakura-config", description: "查看 Sakura 配置" },
  { command: "/sakura-history", description: "搜索 Sakura 会话历史" },
  { command: "/tui", description: "选择下次启动的终端前端" },
  { command: "/theme", description: "查看 Pi TUI 主题说明" },
];

const COMMAND_SUGGESTIONS: readonly SakuraCommandSuggestion[] = [
  ...SAKURA_COMMAND_SUGGESTIONS,
  ...piBuiltinSlashSuggestions(),
];

export interface SakuraCommandPalette {
  readonly root: BoxRenderable;
  readonly isOpen: boolean;
  update(text: string): void;
  handleKey(key: KeyEvent): boolean;
  hide(): void;
  dispose(): void;
}

export interface SakuraCommandPaletteOptions {
  renderer: CliRenderer;
  onSelect(command: string): void;
}

export function createCommandPalette(options: SakuraCommandPaletteOptions): SakuraCommandPalette {
  const root = new BoxRenderable(options.renderer, {
    width: "100%",
    flexDirection: "column",
    border: true,
    borderColor: "#514669",
    paddingX: 1,
    marginTop: 1,
    visible: false,
  });
  const content = new TextRenderable(options.renderer, { width: "100%", wrapMode: "word", fg: "#cbb6e8" });
  root.add(content);
  let suggestions: SakuraCommandSuggestion[] = [];
  let selected = 0;
  let query = "";
  let dismissedQuery: string | undefined;

  const render = () => {
    root.visible = suggestions.length > 0 && dismissedQuery !== query;
    if (!root.visible) return;
    content.content = [
      "Sakura 命令补全（Tab 选择）",
      ...suggestions.slice(0, 5).map((suggestion, index) => `${index === selected ? "▶" : " "} ${suggestion.command} · ${suggestion.description}`),
    ].join("\n");
  };
  const update = (text: string) => {
    const nextQuery = text.trim();
    if (nextQuery !== query) dismissedQuery = undefined;
    query = nextQuery;
    if (!query.startsWith("/")) {
      suggestions = [];
      selected = 0;
      render();
      return;
    }
    suggestions = COMMAND_SUGGESTIONS.filter((suggestion) => suggestion.command.startsWith(query));
    selected = Math.min(selected, Math.max(suggestions.length - 1, 0));
    render();
  };
  const selectCurrent = () => {
    const suggestion = suggestions[selected];
    if (!suggestion) return;
    options.onSelect(suggestion.command);
  };

  return {
    root,
    get isOpen() {
      return root.visible;
    },
    update,
    handleKey: (key) => {
      if (!root.visible) return false;
      if (key.name === "tab") {
        key.preventDefault();
        selectCurrent();
        return true;
      }
      if (key.name === "up") {
        key.preventDefault();
        selected = (selected - 1 + suggestions.length) % suggestions.length;
        render();
        return true;
      }
      if (key.name === "down") {
        key.preventDefault();
        selected = (selected + 1) % suggestions.length;
        render();
        return true;
      }
      if (key.name === "escape") {
        key.preventDefault();
        dismissedQuery = query;
        render();
        return true;
      }
      return false;
    },
    hide: () => {
      dismissedQuery = query;
      render();
    },
    dispose: () => root.destroyRecursively(),
  };
}
