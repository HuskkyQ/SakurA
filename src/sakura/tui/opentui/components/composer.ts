import { BoxRenderable, TextareaRenderable, TextRenderable, type CliRenderer } from "@opentui/core";

import { SAKURA_TUI_THEME } from "../theme.js";

export interface SakuraComposer {
  readonly root: BoxRenderable;
  readonly textarea: TextareaRenderable;
  focus(): void;
  clear(): void;
  getText(): string;
  insertText(text: string): void;
  restoreText(text: string): void;
  setText(text: string): void;
  submit(): void;
  dispose(): void;
}

export interface SakuraComposerOptions {
  renderer: CliRenderer;
  onSubmit(text: string): void;
  onTextChanged?(text: string): void;
}

export function createComposer(options: SakuraComposerOptions): SakuraComposer {
  const root = new BoxRenderable(options.renderer, {
    width: "100%",
    minHeight: 6,
    flexShrink: 0,
    flexDirection: "column",
    border: true,
    borderColor: SAKURA_TUI_THEME.border,
    paddingX: 1,
    marginTop: 1,
  });
  const hint = new TextRenderable(options.renderer, {
    content: "Enter 提交 · Shift+Enter 换行 · Alt+Enter 排队 · Ctrl+O 工具详情",
    width: "100%",
    fg: SAKURA_TUI_THEME.muted,
    wrapMode: "word",
  });
  const notifyTextChanged = () => options.onTextChanged?.(textarea.plainText);
  const textarea = new TextareaRenderable(options.renderer, {
    width: "100%",
    minHeight: 3,
    maxHeight: 8,
    flexShrink: 0,
    placeholder: "输入消息或 /命令",
    placeholderColor: SAKURA_TUI_THEME.muted,
    textColor: SAKURA_TUI_THEME.text,
    focusedTextColor: SAKURA_TUI_THEME.text,
    backgroundColor: SAKURA_TUI_THEME.panel,
    focusedBackgroundColor: SAKURA_TUI_THEME.panel,
    wrapMode: "word",
    keyBindings: [
      { name: "return", action: "submit" },
      { name: "kpenter", action: "submit" },
      { name: "linefeed", action: "submit" },
      { name: "return", shift: true, action: "newline" },
      { name: "kpenter", shift: true, action: "newline" },
    ],
    onSubmit: () => submit(),
    onContentChange: notifyTextChanged,
  });
  root.add(hint);
  root.add(textarea);

  const submit = () => {
    const text = textarea.plainText.trim();
    if (!text) return;
    textarea.clear();
    notifyTextChanged();
    options.onSubmit(text);
  };

  return {
    root,
    textarea,
    focus: () => textarea.focus(),
    clear: () => {
      textarea.clear();
      notifyTextChanged();
    },
    getText: () => textarea.plainText,
    insertText: (text) => {
      textarea.insertText(text);
      notifyTextChanged();
      textarea.focus();
    },
    restoreText: (text) => {
      const current = textarea.plainText;
      textarea.setText([text, current].filter((value) => value.trim()).join("\n\n"));
      textarea.cursorOffset = textarea.plainText.length;
      notifyTextChanged();
      textarea.focus();
    },
    setText: (text) => {
      textarea.setText(text);
      textarea.cursorOffset = textarea.plainText.length;
      notifyTextChanged();
    },
    submit,
    dispose: () => root.destroyRecursively(),
  };
}
