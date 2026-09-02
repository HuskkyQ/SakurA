import {
  BoxRenderable,
  InputRenderable,
  SelectRenderable,
  TextareaRenderable,
  TextRenderable,
  type CliRenderer,
  type KeyEvent,
} from "@opentui/core";

import type { FrontendCommand, HostEvent, JsonValue } from "../../protocol/schema.js";

type UiRequest = Extract<HostEvent, { type: "ui_request" }>;
type UiResponse = Extract<FrontendCommand, { type: "ui_response" }>;

export interface SakuraDialogQueue {
  enqueue(request: UiRequest): void;
  cancel(requestId: string): void;
  handleKey(key: KeyEvent): boolean;
  get isOpen(): boolean;
  dispose(): void;
}

export interface SakuraDialogQueueOptions {
  renderer: CliRenderer;
  onResponse(response: UiResponse): void;
  onClose(): void;
}

export function createDialogQueue(options: SakuraDialogQueueOptions): SakuraDialogQueue {
  let active: UiRequest | undefined;
  let queued: UiRequest[] = [];
  let panel: BoxRenderable | undefined;

  const destroyPanel = () => {
    if (!panel) return;
    options.renderer.root.remove(panel);
    panel.destroyRecursively();
    panel = undefined;
  };
  const showNext = () => {
    if (active !== undefined) return;
    const next = queued.shift();
    if (next === undefined) {
      options.onClose();
      return;
    }
    active = next;
    panel = createDialogPanel(options.renderer, next, complete);
    options.renderer.root.add(panel);
  };
  const complete = (status: UiResponse["status"], value?: JsonValue) => {
    const request = active;
    if (!request) return;
    active = undefined;
    destroyPanel();
    options.onResponse({
      protocol: 1,
      type: "ui_response",
      requestId: request.requestId,
      status,
      ...(value === undefined ? {} : { value }),
    });
    showNext();
  };

  return {
    enqueue: (request) => {
      if (active?.requestId === request.requestId || queued.some((item) => item.requestId === request.requestId)) return;
      queued.push(request);
      showNext();
    },
    cancel: (requestId) => {
      if (active?.requestId === requestId) {
        active = undefined;
        destroyPanel();
        showNext();
        return;
      }
      queued = queued.filter((request) => request.requestId !== requestId);
    },
    handleKey: (key) => {
      if (!active || key.name !== "escape") return false;
      key.preventDefault();
      complete("cancelled");
      return true;
    },
    get isOpen() {
      return active !== undefined;
    },
    dispose: () => {
      queued = [];
      active = undefined;
      destroyPanel();
    },
  };
}

function createDialogPanel(
  renderer: CliRenderer,
  request: UiRequest,
  complete: (status: UiResponse["status"], value?: JsonValue) => void,
): BoxRenderable {
  const panel = new BoxRenderable(renderer, {
    width: "80%",
    maxWidth: 72,
    minWidth: 32,
    position: "absolute",
    top: 2,
    left: "10%",
    zIndex: 100,
    flexDirection: "column",
    border: true,
    borderColor: "#b69ee8",
    backgroundColor: "#211b2e",
    padding: 1,
  });
  panel.add(new TextRenderable(renderer, { content: request.title, width: "100%", fg: "#f4e8ff" }));

  if (request.kind === "select") {
    const values = readStringList(request.payload, "options");
    if (values.length === 0) {
      panel.add(new TextRenderable(renderer, { content: "没有可选项。", width: "100%", fg: "#ffb4ab" }));
      return panel;
    }
    const selector = createSelector(renderer, values.map((value) => ({ name: value, description: "", value })), (value) => complete("ok", value));
    panel.add(selector);
    selector.focus();
    return panel;
  }

  if (request.kind === "confirm") {
    const message = readString(request.payload, "message") ?? "确认继续吗？";
    panel.add(new TextRenderable(renderer, { content: message, width: "100%", wrapMode: "word", fg: "#cbb6e8" }));
    const selector = createSelector(renderer, [
      { name: "确认", description: "", value: true },
      { name: "取消", description: "", value: false },
    ], (value) => complete("ok", value === true));
    panel.add(selector);
    selector.focus();
    return panel;
  }

  if (request.kind === "input") {
    const input = new InputRenderable(renderer, {
      width: "100%",
      placeholder: readString(request.payload, "placeholder") ?? "输入内容",
      textColor: "#f2ebf7",
      focusedTextColor: "#f2ebf7",
      backgroundColor: "#1a1623",
      focusedBackgroundColor: "#1a1623",
    });
    input.on("enter", () => complete("ok", input.plainText));
    panel.add(input);
    panel.add(dialogHint(renderer, "Enter 确认 · Esc 取消"));
    input.focus();
    return panel;
  }

  const editor = new TextareaRenderable(renderer, {
    width: "100%",
    minHeight: 4,
    maxHeight: 10,
    initialValue: readString(request.payload, "prefill") ?? "",
    placeholder: "输入内容",
    textColor: "#f2ebf7",
    focusedTextColor: "#f2ebf7",
    backgroundColor: "#1a1623",
    focusedBackgroundColor: "#1a1623",
    wrapMode: "word",
    onSubmit: () => complete("ok", editor.plainText),
  });
  panel.add(editor);
  panel.add(dialogHint(renderer, "Alt+Enter 确认 · Esc 取消"));
  editor.focus();
  return panel;
}

function createSelector(
  renderer: CliRenderer,
  values: Array<{ name: string; description: string; value: JsonValue }>,
  onSelect: (value: JsonValue) => void,
): SelectRenderable {
  const selector = new SelectRenderable(renderer, {
    width: "100%",
    height: Math.min(Math.max(values.length, 1), 6),
    options: values,
    showDescription: false,
    showSelectionIndicator: true,
    wrapSelection: true,
    textColor: "#cbb6e8",
    focusedTextColor: "#f2ebf7",
    selectedTextColor: "#211b2e",
    selectedBackgroundColor: "#d8c5ef",
  });
  selector.on("itemSelected", (_index: number, option: { value?: JsonValue }) => onSelect(option.value ?? null));
  return selector;
}

function dialogHint(renderer: CliRenderer, content: string): TextRenderable {
  return new TextRenderable(renderer, { content, width: "100%", fg: "#9e91ae" });
}

function readString(value: JsonValue, key: string): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const candidate = value[key];
  return typeof candidate === "string" ? candidate : undefined;
}

function readStringList(value: JsonValue, key: string): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
  const candidate = value[key];
  return Array.isArray(candidate) ? candidate.filter((item): item is string => typeof item === "string") : [];
}
