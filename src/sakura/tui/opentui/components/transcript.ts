import {
  BoxRenderable,
  MarkdownRenderable,
  ScrollBoxRenderable,
  SyntaxStyle,
  TextRenderable,
  type CliRenderer,
} from "@opentui/core";

import { createToolCard, type SakuraToolCard } from "./tool-card.js";
import type { SakuraTuiState } from "../state.js";
import { SAKURA_TUI_THEME } from "../theme.js";

export interface SakuraTranscript {
  readonly root: ScrollBoxRenderable;
  update(state: SakuraTuiState): void;
  dispose(): void;
}

export interface SakuraTranscriptOptions {
  renderer: CliRenderer;
  state: SakuraTuiState;
  onToggleTool(toolCallId: string): void;
}

export function createTranscript(options: SakuraTranscriptOptions): SakuraTranscript {
  let root: ScrollBoxRenderable;
  let scrollTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleScrollToBottom = () => {
    if (scrollTimer !== undefined) clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      scrollTimer = undefined;
      const contentBottom = root.getChildren().reduce(
        (bottom, child) => Math.max(bottom, child.y + child.height),
        root.content.y,
      ) - root.content.y;
      const maxScroll = Math.max(0, contentBottom - root.viewport.height);
      root.scrollTop = maxScroll;
      root.requestRender();
    }, 0);
    scrollTimer.unref?.();
  };

  root = new ScrollBoxRenderable(options.renderer, {
    width: "100%",
    // The transcript owns the flexible middle area. The composer and working
    // status remain anchored below it, while long conversations scroll here.
    height: "auto",
    flexGrow: 1,
    flexShrink: 1,
    minHeight: 0,
    overflow: "hidden",
    scrollY: true,
    wrapperOptions: {
      flexGrow: 1,
      flexShrink: 1,
    },
    viewportOptions: {
      flexGrow: 1,
      flexShrink: 1,
    },
    contentOptions: {
      flexDirection: "column",
      width: "100%",
      flexGrow: 0,
      minHeight: 0,
    },
  });
  const syntaxStyle = SyntaxStyle.fromStyles({
    "markup.heading": { fg: SAKURA_TUI_THEME.accent, bold: true },
    "markup.bold": { fg: SAKURA_TUI_THEME.text, bold: true },
    "markup.italic": { fg: SAKURA_TUI_THEME.muted, italic: true },
    "markup.code": { fg: SAKURA_TUI_THEME.text, bg: SAKURA_TUI_THEME.panelStrong },
    "markup.link": { fg: SAKURA_TUI_THEME.accent, underline: true },
  });
  interface MessageView {
    readonly root: BoxRenderable;
    readonly label: TextRenderable;
    readonly body: MarkdownRenderable;
  }

  const messageViews = new Map<string, MessageView>();
  const toolCards = new Map<string, SakuraToolCard>();
  let emptyState: TextRenderable | undefined;

  const removeChild = (child: BoxRenderable | TextRenderable | SakuraToolCard["root"]) => {
    root.remove(child);
    child.destroyRecursively();
  };

  const removeEmptyState = () => {
    if (!emptyState) return;
    removeChild(emptyState);
    emptyState = undefined;
  };

  const createMessageView = (message: SakuraTuiState["messages"][number]): MessageView => {
    const group = new BoxRenderable(options.renderer, {
      width: "100%",
      flexDirection: "column",
      flexShrink: 0,
      marginTop: 1,
    });
    const label = new TextRenderable(options.renderer, {
      width: "100%",
      fg: message.role === "user" ? SAKURA_TUI_THEME.accent : SAKURA_TUI_THEME.text,
    });
    const body = new MarkdownRenderable(options.renderer, {
      width: "100%",
      content: message.markdown,
      syntaxStyle,
      // Keep the incremental parser active: OpenTUI 0.5.1 can hide a finalized
      // MarkdownRenderable when it is nested in a ScrollBox.
      streaming: true,
      fg: SAKURA_TUI_THEME.text,
      conceal: false,
    });
    group.add(label);
    group.add(body);
    return { root: group, label, body };
  };

  const updateMessageView = (view: MessageView, message: SakuraTuiState["messages"][number]) => {
    view.label.content = messageRoleLabel(message.role);
    view.label.fg = message.role === "user" ? SAKURA_TUI_THEME.accent : SAKURA_TUI_THEME.text;
    view.body.content = message.markdown;
    view.body.streaming = true;
  };

  const clear = () => {
    for (const view of messageViews.values()) removeChild(view.root);
    for (const card of toolCards.values()) removeChild(card.root);
    messageViews.clear();
    toolCards.clear();
    removeEmptyState();
  };

  const render = (state: SakuraTuiState) => {
    if (state.messages.length === 0 && state.tools.length === 0) {
      clear();
      emptyState = new TextRenderable(options.renderer, {
        content: "输入需求后，Sakura 会在这里显示对话与工具执行过程。",
        width: "100%",
        wrapMode: "word",
        fg: SAKURA_TUI_THEME.muted,
      });
      root.add(emptyState);
      return;
    }

    removeEmptyState();
    const visibleMessages = state.messages.filter((message) =>
      message.role !== "assistant" || message.markdown.trim().length > 0,
    );
    const orderedChildren: Array<{
      order: number | undefined;
      kind: 0 | 1;
      index: number;
      child: BoxRenderable;
    }> = [];
    for (const [index, message] of visibleMessages.entries()) {
      const view = messageViews.get(message.id) ?? createMessageView(message);
      messageViews.set(message.id, view);
      updateMessageView(view, message);
      view.root.marginTop = 0;
      orderedChildren.push({ order: message.order, kind: 0, index, child: view.root });
    }

    for (const [index, tool] of state.tools.entries()) {
      const card = toolCards.get(tool.id) ?? createToolCard({
        renderer: options.renderer,
        tool,
        onToggle: options.onToggleTool,
      });
      toolCards.set(tool.id, card);
      card.update(tool);
      orderedChildren.push({ order: tool.order, kind: 1, index, child: card.root });
    }

    orderedChildren.sort((left, right) => {
      const leftOrder = left.order ?? Number.MAX_SAFE_INTEGER;
      const rightOrder = right.order ?? Number.MAX_SAFE_INTEGER;
      return leftOrder - rightOrder || left.kind - right.kind || left.index - right.index;
    });
    const children = orderedChildren.map(({ child }) => child);

    for (const [id, view] of messageViews) {
      if (!visibleMessages.some((message) => message.id === id)) {
        removeChild(view.root);
        messageViews.delete(id);
      }
    }
    for (const [id, card] of toolCards) {
      if (!state.tools.some((tool) => tool.id === id)) {
        removeChild(card.root);
        toolCards.delete(id);
      }
    }

    // Reorder stable child groups without destroying their Markdown renderables.
    for (const child of root.getChildren()) root.remove(child);
    for (const child of children) root.add(child);
    scheduleScrollToBottom();
    root.requestRender();
  };

  const destroyViews = () => {
    for (const view of messageViews.values()) view.root.destroyRecursively();
    for (const card of toolCards.values()) card.root.destroyRecursively();
    emptyState?.destroyRecursively();
    messageViews.clear();
    toolCards.clear();
    emptyState = undefined;
  };

  render(options.state);

  return {
    root,
    update: render,
    dispose: () => {
      if (scrollTimer !== undefined) clearTimeout(scrollTimer);
      destroyViews();
      syntaxStyle.destroy();
      root.destroyRecursively();
    }
  };
}

function messageRoleLabel(role: SakuraTuiState["messages"][number]["role"]): string {
  if (role === "user") return "你";
  return role === "assistant" ? "Sakura" : "系统";
}
