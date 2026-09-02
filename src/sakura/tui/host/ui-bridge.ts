import type { FrontendCommand, HostEvent, JsonValue } from "../protocol/schema.js";

type UiResponse = Extract<FrontendCommand, { type: "ui_response" }>;
type UiRequestKind = Extract<HostEvent, { type: "ui_request" }>["kind"];

export interface SakuraTuiUiSender {
  send(event: HostEvent): void;
}

export interface SakuraTuiDialogOptions {
  signal?: AbortSignal;
  timeout?: number;
}

export interface SakuraTuiExtensionUi {
  select(title: string, options: string[], dialogOptions?: SakuraTuiDialogOptions): Promise<string | undefined>;
  confirm(title: string, message: string, options?: SakuraTuiDialogOptions): Promise<boolean>;
  input(title: string, placeholder?: string, options?: SakuraTuiDialogOptions): Promise<string | undefined>;
  editor(title: string, prefill?: string): Promise<string | undefined>;
  notify(message: string, level?: "info" | "warning" | "error"): void;
}

export interface SakuraTuiExtensionUiBridge {
  readonly ui: SakuraTuiExtensionUi;
  resolve(response: UiResponse): boolean;
  cancelPending(): void;
}

interface PendingUiRequest {
  resolve(value: JsonValue | undefined): void;
  cancel(): void;
}

export function createExtensionUiBridge(sender: SakuraTuiUiSender): SakuraTuiExtensionUiBridge {
  let nextRequestId = 0;
  let editorText = "";
  let toolsExpanded = false;
  const pending = new Map<string, PendingUiRequest>();

  const request = (
    kind: UiRequestKind,
    title: string,
    payload: JsonValue,
    options: { signal?: AbortSignal; timeout?: number } | undefined,
  ): Promise<JsonValue | undefined> => new Promise((resolve) => {
    const requestId = `ui-${++nextRequestId}`;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let sent = false;
    const cancel = () => {
      const active = pending.get(requestId);
      if (!active) return;
      pending.delete(requestId);
      if (timeout !== undefined) clearTimeout(timeout);
      options?.signal?.removeEventListener("abort", cancel);
      if (sent) sender.send({ protocol: 1, type: "ui_cancelled", requestId });
      resolve(undefined);
    };
    pending.set(requestId, {
      resolve: (value) => {
        if (!pending.delete(requestId)) return;
        if (timeout !== undefined) clearTimeout(timeout);
        options?.signal?.removeEventListener("abort", cancel);
        resolve(value);
      },
      cancel,
    });
    if (options?.signal?.aborted) {
      cancel();
      return;
    }
    options?.signal?.addEventListener("abort", cancel, { once: true });
    if (options?.timeout !== undefined) {
      timeout = setTimeout(cancel, options.timeout);
      timeout.unref?.();
    }
    sender.send({ protocol: 1, type: "ui_request", requestId, kind, title, payload });
    sent = true;
  });

  const ui = {
    select: async (title: string, options: string[], dialogOptions?: { signal?: AbortSignal; timeout?: number }) => {
      const selected = await request("select", title, { options }, dialogOptions);
      return typeof selected === "string" && options.includes(selected) ? selected : undefined;
    },
    confirm: async (title: string, message: string, dialogOptions?: { signal?: AbortSignal; timeout?: number }) => (
      (await request("confirm", title, { message }, dialogOptions)) === true
    ),
    input: async (title: string, placeholder?: string, dialogOptions?: { signal?: AbortSignal; timeout?: number }) => {
      const value = await request("input", title, placeholder === undefined ? {} : { placeholder }, dialogOptions);
      return typeof value === "string" ? value : undefined;
    },
    editor: async (title: string, prefill?: string) => {
      const value = await request("editor", title, prefill === undefined ? {} : { prefill }, undefined);
      return typeof value === "string" ? value : undefined;
    },
    notify: (message: string, level: "info" | "warning" | "error" = "info") => {
      sender.send({ protocol: 1, type: "notification", level, message });
    },
    onTerminalInput: () => () => undefined,
    setStatus: (key: string, value: string | undefined) => {
      sender.send({ protocol: 1, type: "status_changed", key, ...(value === undefined ? {} : { text: value }) });
    },
    setWorkingMessage: (message?: string) => {
      sender.send({ protocol: 1, type: "working_changed", ...(message === undefined ? {} : { message }) });
    },
    setWorkingVisible: (visible: boolean) => {
      sender.send({ protocol: 1, type: "working_changed", visible });
    },
    setWorkingIndicator: (options?: { frames?: string[] }) => {
      sender.send({
        protocol: 1,
        type: "working_changed",
        ...(options?.frames === undefined ? {} : { indicator: options.frames.join("") }),
      });
    },
    setHiddenThinkingLabel: () => undefined,
    setWidget: () => undefined,
    setFooter: () => undefined,
    setHeader: () => undefined,
    setTitle: (title: string) => {
      sender.send({ protocol: 1, type: "terminal_title", title });
    },
    custom: async () => {
      sender.send({
        protocol: 1,
        type: "notification",
        level: "warning",
        message: "此 Pi 自定义组件仅支持 sakura --tui pi。",
      });
      return undefined;
    },
    pasteToEditor: (text: string) => { editorText += text; },
    setEditorText: (text: string) => { editorText = text; },
    getEditorText: () => editorText,
    addAutocompleteProvider: () => undefined,
    setEditorComponent: () => undefined,
    getEditorComponent: () => undefined,
    get theme() { throw new Error("Pi Theme is unavailable in Sakura TUI"); },
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "Pi themes require sakura --tui pi" }),
    getToolsExpanded: () => toolsExpanded,
    setToolsExpanded: (expanded: boolean) => { toolsExpanded = expanded; },
  } as SakuraTuiExtensionUi;

  return {
    ui,
    resolve: (response) => {
      const request = pending.get(response.requestId);
      if (!request) return false;
      request.resolve(response.status === "ok" ? response.value : undefined);
      return true;
    },
    cancelPending: () => {
      for (const request of [...pending.values()]) request.cancel();
    },
  };
}
