import type {
  FrontendCommand,
  HostEvent,
  ImageAttachment,
  ModelSnapshot,
  SessionSnapshot,
  SessionTreeNodeSnapshot,
  TaskSnapshot,
  WorkspaceDiffSnapshot,
} from "../protocol/schema.js";
import {
  executeBuiltinCommand,
  executeTuiShortcut,
  parseBuiltinCommand,
  PI_COMMAND_REGISTRY,
  type SakuraTuiBuiltinCommandPort,
} from "./command-controller.js";
import {
  createExtensionUiBridge,
  type SakuraTuiExtensionUi,
  type SakuraTuiExtensionUiBridge,
} from "./ui-bridge.js";

export interface SakuraTuiHostTransport {
  send(event: HostEvent): void;
  onCommand(handler: (command: FrontendCommand) => void | Promise<void>): () => void;
}

export interface SakuraTuiRuntimePort {
  readonly session: SessionSnapshot;
  readonly model?: ModelSnapshot | undefined;
  dispose(): Promise<void>;
  prompt(text: string, images?: readonly ImageAttachment[]): Promise<void>;
  followUp(text: string): Promise<void>;
  abort(): Promise<void>;
  dequeue(): Promise<void>;
  getSessionTree?(): readonly SessionTreeNodeSnapshot[];
  getWorkspaceDiff?(): Promise<WorkspaceDiffSnapshot>;
  pasteClipboard?(): Promise<{ attachment?: ImageAttachment; text?: string }>;
  getBuiltinCommandPort?(): Omit<SakuraTuiBuiltinCommandPort, "notify" | "shutdown">;
  setBeforeSessionInvalidate(callback: (() => void) | undefined): void;
  setRebindSession(callback: ((session: unknown) => Promise<void>) | undefined): void;
  bindSession(ui: SakuraTuiExtensionUi, actions: SakuraTuiSessionActions): Promise<void>;
  subscribeEvents(listener: (event: HostEvent) => void): () => void;
}

export interface SakuraTuiSessionActions {
  shutdown(): void;
  reportError(message: string): void;
}

export interface SakuraTuiHostOptions {
  transport: SakuraTuiHostTransport;
  createRuntime(): Promise<SakuraTuiRuntimePort>;
  hostVersion: string;
  capabilities?: string[];
  getTaskSnapshot?(): TaskSnapshot;
}

export class SakuraTuiHost {
  readonly ui: SakuraTuiExtensionUi;
  #runtime: SakuraTuiRuntimePort | undefined;
  #unsubscribe: (() => void) | undefined;
  #unsubscribeSessionEvents: (() => void) | undefined;
  #initializing: Promise<void> | undefined;
  #started = false;
  #shutdown: Promise<void> | undefined;
  #lastTaskSnapshot: string | undefined;
  #lastSessionTree: string | undefined;
  readonly #bridge: SakuraTuiExtensionUiBridge;

  constructor(readonly options: SakuraTuiHostOptions) {
    this.#bridge = createExtensionUiBridge(options.transport);
    this.ui = this.#bridge.ui;
  }

  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    this.options.transport.send({
      protocol: 1,
      type: "host_hello",
      hostVersion: this.options.hostVersion,
      capabilities: this.options.capabilities ?? ["conversation", "extension-ui", "builtin-commands", "shutdown"],
    });
    this.#unsubscribe = this.options.transport.onCommand((command) => this.handle(command));
  }

  async shutdown(_reason: string, requestId = "host-shutdown"): Promise<void> {
    if (this.#shutdown) return this.#shutdown;
    this.#shutdown = (async () => {
      this.#unsubscribe?.();
      this.#unsubscribe = undefined;
      this.#unsubscribeSessionEvents?.();
      this.#unsubscribeSessionEvents = undefined;
      this.#bridge.cancelPending();
      const runtime = this.#runtime;
      this.#runtime = undefined;
      if (runtime) await runtime.dispose();
      this.options.transport.send({ protocol: 1, type: "shutdown_complete", requestId });
    })();
    return this.#shutdown;
  }

  private async handle(command: FrontendCommand): Promise<void> {
    if (this.#shutdown) return;
    if (command.type === "frontend_ready") {
      this.#initializing ??= this.initializeRuntime();
      await this.#initializing;
      return;
    }
    if (command.type === "ui_response") {
      if (!this.#bridge.resolve(command)) this.diagnostic("收到未知或已过期的 UI 响应。");
      return;
    }
    if (command.type === "shutdown") {
      await this.shutdown("frontend", command.requestId);
      return;
    }
    const runtime = await this.waitForRuntime();
    if (!runtime) {
      this.diagnostic("Sakura Runtime 尚未就绪，请稍后重试。");
      return;
    }
    try {
      if (command.type === "prompt") {
        await runtime.prompt(command.text, command.images);
        if (command.images !== undefined && command.images.length > 0) {
          this.options.transport.send({ protocol: 1, type: "image_attachments_cleared", requestId: command.requestId });
        }
      }
      else if (command.type === "command") {
        const previousModel = runtime.model;
        await this.handleBuiltinCommand(runtime, command);
        this.emitModelChanged(runtime, previousModel);
      }
      else if (command.type === "shortcut") {
        const previousModel = runtime.model;
        await this.handleShortcut(runtime, command);
        this.emitModelChanged(runtime, previousModel);
      }
      else if (command.type === "show_diff") await this.handleWorkspaceDiff(runtime);
      else if (command.type === "clipboard_paste") await this.handleClipboardPaste(runtime, command.requestId);
      else if (command.type === "follow_up") await runtime.followUp(command.text);
      else if (command.type === "abort") await runtime.abort();
      else if (command.type === "dequeue") await runtime.dequeue();
    } catch {
      this.diagnostic("Sakura Runtime 无法完成当前对话操作。");
    } finally {
      this.publishTaskSnapshot();
      this.publishSessionTree(runtime);
    }
  }

  private async initializeRuntime(): Promise<void> {
    if (this.#runtime) {
      this.diagnostic("Sakura Runtime 已经就绪。");
      return;
    }
    try {
      const runtime = await this.options.createRuntime();
      if (this.#shutdown) {
        await runtime.dispose();
        return;
      }
      const sessionActions: SakuraTuiSessionActions = {
        shutdown: () => { void this.shutdown("extension"); },
        reportError: (message) => this.diagnostic(message),
      };
      const bindSession = async () => {
        this.#unsubscribeSessionEvents?.();
        this.#unsubscribeSessionEvents = undefined;
        this.#bridge.cancelPending();
        await runtime.bindSession(this.ui, sessionActions);
        this.#unsubscribeSessionEvents = runtime.subscribeEvents((event) => {
          this.options.transport.send(event);
          this.publishTaskSnapshot();
          this.publishSessionTree(runtime);
        });
      };
      runtime.setBeforeSessionInvalidate(() => this.#bridge.cancelPending());
      runtime.setRebindSession(async () => {
        await bindSession();
        if (this.#shutdown) return;
        this.sendRuntimeReady(runtime);
        this.publishTaskSnapshot();
        this.publishSessionTree(runtime);
      });
      await bindSession();
      if (this.#shutdown) {
        await runtime.dispose();
        return;
      }
      this.#runtime = runtime;
      this.sendRuntimeReady(runtime);
      this.publishTaskSnapshot();
      this.publishSessionTree(runtime);
    } catch {
      this.diagnostic("Sakura Runtime 启动失败。请检查配置后重试。");
    }
  }

  private async waitForRuntime(): Promise<SakuraTuiRuntimePort | undefined> {
    if (!this.#runtime && this.#initializing) await this.#initializing;
    return this.#runtime;
  }

  private async handleBuiltinCommand(runtime: SakuraTuiRuntimePort, command: Extract<FrontendCommand, { type: "command" }>): Promise<void> {
    const parsed = parseBuiltinCommand(command.text);
    if (parsed === undefined || PI_COMMAND_REGISTRY[parsed.name as keyof typeof PI_COMMAND_REGISTRY] === undefined) {
      await runtime.prompt(command.text);
      return;
    }
    const commandPort = runtime.getBuiltinCommandPort?.();
    if (commandPort === undefined) {
      this.diagnostic("Sakura Runtime 未提供 Pi 内建命令控制器。");
      return;
    }
    await executeBuiltinCommand({
      name: parsed.name,
      args: parsed.args,
      port: {
        ...commandPort,
        select: (title, options) => this.ui.select(title, options),
        confirm: (title, message) => this.ui.confirm(title, message),
        notify: (level, message) => this.ui.notify(message, level),
        shutdown: () => this.shutdown("builtin-command", command.requestId),
        reloadFrontendKeybindings: () => this.options.transport.send({ protocol: 1, type: "keybindings_reloaded" }),
      },
    });
  }

  private async handleShortcut(runtime: SakuraTuiRuntimePort, command: Extract<FrontendCommand, { type: "shortcut" }>): Promise<void> {
    const commandPort = runtime.getBuiltinCommandPort?.();
    if (commandPort === undefined) {
      this.diagnostic("Sakura Runtime 未提供 Pi 内建命令控制器。");
      return;
    }
    await executeTuiShortcut({
      action: command.action,
      port: {
        ...commandPort,
        select: (title, options) => this.ui.select(title, options),
        confirm: (title, message) => this.ui.confirm(title, message),
        notify: (level, message) => this.ui.notify(message, level),
        shutdown: () => this.shutdown("shortcut", command.requestId),
        reloadFrontendKeybindings: () => this.options.transport.send({ protocol: 1, type: "keybindings_reloaded" }),
      },
    });
  }

  private sendRuntimeReady(runtime: SakuraTuiRuntimePort): void {
    this.options.transport.send({
      protocol: 1,
      type: "runtime_ready",
      session: runtime.session,
      ...(runtime.model === undefined ? {} : { model: runtime.model }),
    });
  }

  private publishTaskSnapshot(): void {
    const getTaskSnapshot = this.options.getTaskSnapshot;
    if (getTaskSnapshot === undefined) return;
    try {
      const task = getTaskSnapshot();
      const serialized = JSON.stringify(task);
      if (serialized === this.#lastTaskSnapshot) return;
      this.#lastTaskSnapshot = serialized;
      this.options.transport.send({ protocol: 1, type: "task_snapshot", task });
    } catch {
      this.diagnostic("Sakura 任务状态暂时不可用。");
    }
  }

  private publishSessionTree(runtime: SakuraTuiRuntimePort): void {
    const getSessionTree = runtime.getSessionTree;
    if (getSessionTree === undefined) return;
    try {
      const nodes = [...getSessionTree()];
      const serialized = JSON.stringify(nodes);
      if (serialized === this.#lastSessionTree) return;
      this.#lastSessionTree = serialized;
      this.options.transport.send({ protocol: 1, type: "session_tree", nodes });
    } catch {
      this.diagnostic("Sakura 会话树暂时不可用。");
    }
  }

  private async handleWorkspaceDiff(runtime: SakuraTuiRuntimePort): Promise<void> {
    const getWorkspaceDiff = runtime.getWorkspaceDiff;
    if (getWorkspaceDiff === undefined) {
      this.ui.notify("当前 Sakura Runtime 不支持 Diff 预览。", "warning");
      return;
    }
    this.options.transport.send({ protocol: 1, type: "workspace_diff", snapshot: await getWorkspaceDiff() });
  }

  private async handleClipboardPaste(runtime: SakuraTuiRuntimePort, requestId: string): Promise<void> {
    const pasteClipboard = runtime.pasteClipboard;
    if (pasteClipboard === undefined) {
      this.ui.notify("当前 Sakura Runtime 不支持剪贴板图片。", "warning");
      return;
    }
    const result = await pasteClipboard();
    if (result.attachment !== undefined || result.text !== undefined) {
      this.options.transport.send({ protocol: 1, type: "clipboard_pasted", requestId, ...result });
    }
    if (result.attachment === undefined) {
      this.ui.notify(
        result.text === undefined ? "剪贴板中没有可用的图片或文本。" : "未检测到图片，已粘贴剪贴板文本。",
        result.text === undefined ? "warning" : "info",
      );
    }
  }

  private emitModelChanged(runtime: SakuraTuiRuntimePort, previous: ModelSnapshot | undefined): void {
    const next = runtime.model;
    if (next === undefined || modelsAreEqual(previous, next)) return;
    this.options.transport.send({ protocol: 1, type: "model_changed", model: next });
  }

  private diagnostic(message: string): void {
    this.options.transport.send({ protocol: 1, type: "diagnostic", level: "error", message });
  }
}

function modelsAreEqual(left: ModelSnapshot | undefined, right: ModelSnapshot): boolean {
  return left?.provider === right.provider && left.id === right.id;
}

export function createSakuraTuiHost(options: SakuraTuiHostOptions): SakuraTuiHost {
  return new SakuraTuiHost(options);
}
