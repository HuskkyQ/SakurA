import { BoxRenderable, TextRenderable, type CliRenderer, type KeyEvent } from "@opentui/core";

import type { FrontendCommand, HostEvent } from "../protocol/schema.js";
import { createComposer } from "./components/composer.js";
import { createCommandPalette, type SakuraCommandPalette } from "./components/command-palette.js";
import { createDialogQueue } from "./components/dialogs.js";
import { createDiffOverlay } from "./components/diff-overlay.js";
import { createImageAttachmentStrip } from "./components/image-attachment.js";
import { createSessionDrawer } from "./components/session-drawer.js";
import { createStatusStrip } from "./components/status-strip.js";
import { createTaskRail } from "./components/task-rail.js";
import { createTranscript } from "./components/transcript.js";
import { getWorkbenchLayoutMode } from "./workbench-layout.js";
import { SAKURA_TUI_THEME } from "./theme.js";
import {
  initialTuiState,
  queuedText,
  reduceTuiEvent,
  toggleThinkingVisible,
  toggleToolExpanded,
  toggleToolsExpanded,
  type SakuraTuiState,
} from "./state.js";
import { createSakuraKeybindings, type SakuraKeybindings } from "./keybindings.js";

const WORKING_FRAMES = ["|", "/", "-", "\\"] as const;

export interface SakuraRuntimeClientPort {
  send(command: FrontendCommand): void;
  onEvent(listener: (event: HostEvent) => void): () => void;
}

export interface SakuraTuiAppOptions {
  renderer: CliRenderer;
  client: SakuraRuntimeClientPort;
  uiVersion: string;
  keybindings?: SakuraKeybindings;
}

export interface SakuraTuiApp {
  dispose(): void;
  requestExit(): void;
  waitForExit(): Promise<void>;
}

export function createSakuraTuiApp(options: SakuraTuiAppOptions): SakuraTuiApp {
  const root = new BoxRenderable(options.renderer, {
    width: "100%",
    height: "100%",
    flexDirection: "column",
    padding: 1,
    backgroundColor: SAKURA_TUI_THEME.background,
  });
  const title = new TextRenderable(options.renderer, {
    content: "Sakura TUI",
    fg: SAKURA_TUI_THEME.accent,
    width: "100%",
  });
  const status = new TextRenderable(options.renderer, {
    content: "正在连接 Sakura Runtime",
    fg: SAKURA_TUI_THEME.muted,
    width: "100%",
    wrapMode: "word",
  });
  const workingStatus = new TextRenderable(options.renderer, {
    content: "",
    width: "100%",
    fg: SAKURA_TUI_THEME.waiting,
    bg: SAKURA_TUI_THEME.panel,
    paddingX: 1,
    wrapMode: "word",
    marginTop: 1,
    flexShrink: 0,
    visible: false,
  });
  const detail = new TextRenderable(options.renderer, {
    content: "OpenTUI 前端已启动，正在等待 Node Runtime Host。",
    fg: SAKURA_TUI_THEME.muted,
    width: "100%",
    wrapMode: "word",
  });
  let state = initialTuiState();
  let workingFrame = 0;
  let workingAnimationTimer: ReturnType<typeof setInterval> | undefined;
  const isWorking = () => state.working.visible || state.isStreaming;
  const updateWorkingStatus = () => {
    if (!isWorking()) {
      workingStatus.visible = false;
      workingStatus.content = "";
      return;
    }
    const message = state.working.message === undefined ? "…" : `：${state.working.message}`;
    workingStatus.visible = true;
    workingStatus.content = `${WORKING_FRAMES[workingFrame]} 正在处理请求${message}`;
  };
  const stopWorkingAnimation = () => {
    if (workingAnimationTimer === undefined) return;
    clearInterval(workingAnimationTimer);
    workingAnimationTimer = undefined;
  };
  const startWorkingAnimation = () => {
    if (workingAnimationTimer !== undefined) return;
    workingAnimationTimer = setInterval(() => {
      if (!isWorking()) {
        stopWorkingAnimation();
        updateWorkingStatus();
        return;
      }
      workingFrame = (workingFrame + 1) % WORKING_FRAMES.length;
      updateWorkingStatus();
      options.renderer.requestRender();
    }, 120);
    workingAnimationTimer.unref?.();
  };
  const keybindings = options.keybindings ?? createSakuraKeybindings();
  let inputSequence = 0;
  let lastCtrlCAt = 0;
  const nextRequestId = () => `input-${++inputSequence}`;
  const sendPrompt = (text: string) => {
    const trimmed = text.trimStart();
    if (trimmed.startsWith("/") || trimmed.startsWith("!")) {
      options.client.send({ protocol: 1, type: "command", requestId: nextRequestId(), text });
      return;
    }
    state = {
      ...state,
      isStreaming: true,
      working: { ...state.working, visible: true, indicator: state.working.indicator ?? "处理中" },
    };
    render();
    options.client.send({
      protocol: 1,
      type: "prompt",
      requestId: nextRequestId(),
      text,
      ...(state.attachments.length === 0 ? {} : { images: [...state.attachments] }),
    });
  };
  const sendFollowUp = () => {
    const text = composer.getText().trim();
    if (!text) return;
    composer.clear();
    options.client.send({ protocol: 1, type: "follow_up", requestId: nextRequestId(), text });
  };
  const sendShortcut = (action: Extract<FrontendCommand, { type: "shortcut" }> ["action"]) => {
    options.client.send({ protocol: 1, type: "shortcut", requestId: nextRequestId(), action });
  };
  const transcript = createTranscript({
    renderer: options.renderer,
    state,
    onToggleTool: (toolCallId) => {
      state = toggleToolExpanded(state, toolCallId);
      render();
    },
  });
  const statusStrip = createStatusStrip(options.renderer, state);
  const taskRail = createTaskRail({ renderer: options.renderer });
  const workspace = new BoxRenderable(options.renderer, {
    width: "100%",
    flexGrow: 1,
    flexShrink: 1,
    minHeight: 0,
    flexDirection: "row",
  });
  workspace.add(taskRail.root);
  workspace.add(transcript.root);
  const imageAttachmentStrip = createImageAttachmentStrip({ renderer: options.renderer });
  const diffOverlay = createDiffOverlay({ renderer: options.renderer });
  const sessionDrawer = createSessionDrawer({
    renderer: options.renderer,
    onSelect: (id) => {
      options.client.send({ protocol: 1, type: "command", requestId: nextRequestId(), text: `/tree ${id}` });
      sessionDrawer.close();
      composer.focus();
    },
    onClose: () => composer.focus(),
  });
  let commandPalette: SakuraCommandPalette | undefined;
  const composer = createComposer({
    renderer: options.renderer,
    onSubmit: sendPrompt,
    onTextChanged: (text) => commandPalette?.update(text),
  });
  commandPalette = createCommandPalette({
    renderer: options.renderer,
    onSelect: (command) => {
      composer.setText(`${command} `);
      commandPalette?.hide();
      composer.focus();
    },
  });
  const dialogs = createDialogQueue({
    renderer: options.renderer,
    onResponse: (response) => options.client.send(response),
    onClose: () => composer.focus(),
  });

  root.add(title);
  root.add(status);
  root.add(detail);
  root.add(statusStrip.root);
  root.add(commandPalette.root);
  root.add(workspace);
  root.add(workingStatus);
  root.add(imageAttachmentStrip.root);
  root.add(composer.root);
  options.renderer.root.add(root);
  options.renderer.root.add(sessionDrawer.root);
  options.renderer.root.add(diffOverlay.root);
  composer.focus();

  let resolveExit: (() => void) | undefined;
  let exitRequested = false;
  const exitPromise = new Promise<void>((resolve) => { resolveExit = resolve; });
  const requestExit = () => {
    if (exitRequested) return;
    exitRequested = true;
    resolveExit?.();
  };
  const render = () => {
    transcript.update(state);
    statusStrip.update(state);
    taskRail.update(state.task);
    imageAttachmentStrip.update(state.attachments);
    sessionDrawer.update(state.sessionTree);
    if (state.notice !== undefined) {
      detail.content = state.notice.message;
      detail.fg = state.notice.level === "error" ? SAKURA_TUI_THEME.error : state.notice.level === "warning" ? SAKURA_TUI_THEME.waiting : SAKURA_TUI_THEME.muted;
    }
    if (isWorking()) startWorkingAnimation();
    else stopWorkingAnimation();
    updateWorkingStatus();
  };
  const onKeypress = (key: KeyEvent) => {
    if (dialogs.handleKey(key)) return;
    if (dialogs.isOpen) return;
    if (diffOverlay.isOpen && key.name === "escape") {
      key.preventDefault();
      diffOverlay.hide();
      composer.focus();
      return;
    }
    if (sessionDrawer.isOpen && key.name === "escape") {
      key.preventDefault();
      sessionDrawer.close();
      composer.focus();
      return;
    }
    if (commandPalette?.handleKey(key)) return;
    if (keybindings.matches(key, "app.clear")) {
      key.preventDefault();
      const now = Date.now();
      if (composer.getText().trim()) {
        composer.clear();
        lastCtrlCAt = now;
        return;
      }
      if (now - lastCtrlCAt <= 500) {
        requestExit();
      } else {
        lastCtrlCAt = now;
        detail.content = "再次按 Ctrl+C 退出 Sakura。";
      }
      return;
    }
    if (keybindings.matches(key, "app.exit") && !composer.getText().trim()) {
      key.preventDefault();
      requestExit();
      return;
    }
    if (keybindings.matches(key, "app.tools.expand")) {
      key.preventDefault();
      state = toggleToolsExpanded(state);
      render();
      return;
    }
    if (keybindings.matches(key, "app.thinking.toggle")) {
      key.preventDefault();
      state = toggleThinkingVisible(state);
      detail.content = state.thinkingVisible ? "思考内容显示已开启。" : "思考内容显示已关闭。";
      return;
    }
    if (key.ctrl && key.name === "up") {
      key.preventDefault();
      taskRail.moveSelection(-1);
      return;
    }
    if (key.ctrl && key.name === "down") {
      key.preventDefault();
      taskRail.moveSelection(1);
      return;
    }
    if (key.ctrl && key.name === "k") {
      key.preventDefault();
      taskRail.toggleDetails();
      return;
    }
    if (keybindings.matches(key, "app.thinking.cycle")) {
      key.preventDefault();
      sendShortcut("cycle_thinking");
      return;
    }
    if (keybindings.matches(key, "app.model.cycleForward")) {
      key.preventDefault();
      sendShortcut("cycle_model_forward");
      return;
    }
    if (keybindings.matches(key, "app.model.cycleBackward")) {
      key.preventDefault();
      sendShortcut("cycle_model_backward");
      return;
    }
    if (keybindings.matches(key, "app.model.select")) {
      key.preventDefault();
      sendShortcut("open_model_selector");
      return;
    }
    if (keybindings.matches(key, "app.message.copy")) {
      key.preventDefault();
      sendShortcut("copy_last_message");
      return;
    }
    if (keybindings.matches(key, "app.clipboard.pasteImage")) {
      key.preventDefault();
      options.client.send({ protocol: 1, type: "clipboard_paste", requestId: nextRequestId() });
      return;
    }
    if (key.ctrl && key.shift && key.name === "v") {
      key.preventDefault();
      if (state.attachments.length > 0) {
        state = { ...state, attachments: [] };
        detail.content = "已清除待发送图片附件。";
        render();
      }
      return;
    }
    if (keybindings.matches(key, "app.session.tree")) {
      key.preventDefault();
      if (sessionDrawer.isOpen) {
        sessionDrawer.close();
        composer.focus();
      } else {
        sessionDrawer.open();
      }
      return;
    }
    if (key.ctrl && key.shift && key.name === "d") {
      key.preventDefault();
      options.client.send({ protocol: 1, type: "show_diff", requestId: nextRequestId() });
      return;
    }
    if (keybindings.matches(key, "app.message.followUp")) {
      key.preventDefault();
      sendFollowUp();
      return;
    }
    if (keybindings.matches(key, "app.message.dequeue")) {
      key.preventDefault();
      const restored = queuedText(state);
      if (!restored) {
        detail.content = "没有可恢复的排队消息。";
        return;
      }
      composer.restoreText(restored);
      options.client.send({ protocol: 1, type: "dequeue", requestId: nextRequestId() });
      return;
    }
    if (keybindings.matches(key, "app.interrupt") && state.isStreaming) {
      key.preventDefault();
      options.client.send({ protocol: 1, type: "abort", requestId: nextRequestId() });
    }
  };
  const unsubscribe = options.client.onEvent((event) => {
    if (event.type === "ui_request") {
      dialogs.enqueue(event);
      return;
    }
    if (event.type === "ui_cancelled") {
      dialogs.cancel(event.requestId);
      return;
    }
    if (event.type === "workspace_diff") {
      diffOverlay.show(event.snapshot);
      return;
    }
    if (event.type === "clipboard_pasted") {
      state = reduceTuiEvent(state, event);
      if (event.text !== undefined) composer.insertText(event.text);
      render();
      return;
    }
    if (event.type === "keybindings_reloaded") {
      keybindings.reload();
      detail.content = "已重新加载 Sakura 快捷键。";
      return;
    }
    state = reduceTuiEvent(state, event);
    if (event.type === "runtime_ready") {
      status.content = "Sakura 已就绪";
      detail.content = event.session.title === undefined
        ? `会话：${event.session.id}`
        : `会话：${event.session.title}（${event.session.id}）`;
    } else if (event.type === "diagnostic") {
      status.content = "Sakura Runtime 错误";
    }
    render();
  });
  const updateWorkbenchLayout = () => {
    const compact = getWorkbenchLayoutMode(options.renderer.width) === "compact";
    workspace.flexDirection = compact ? "column" : "row";
    taskRail.setCompact(compact);
    options.renderer.requestRender();
  };
  options.renderer.on("resize", updateWorkbenchLayout);
  updateWorkbenchLayout();
  options.renderer.keyInput.on("keypress", onKeypress);
  options.client.send({
    protocol: 1,
    type: "frontend_ready",
    uiVersion: options.uiVersion,
    terminalCapabilities: {},
  });

  return {
    requestExit,
    waitForExit: () => exitPromise,
    dispose: () => {
      unsubscribe();
      options.renderer.off("resize", updateWorkbenchLayout);
      options.renderer.keyInput.off("keypress", onKeypress);
      stopWorkingAnimation();
      requestExit();
      dialogs.dispose();
      root.remove(composer.root);
      composer.dispose();
      root.remove(commandPalette.root);
      commandPalette.dispose();
      workspace.remove(transcript.root);
      transcript.dispose();
      root.remove(statusStrip.root);
      statusStrip.dispose();
      workspace.remove(taskRail.root);
      taskRail.dispose();
      root.remove(workspace);
      workspace.destroyRecursively();
      root.remove(imageAttachmentStrip.root);
      imageAttachmentStrip.dispose();
      options.renderer.root.remove(sessionDrawer.root);
      sessionDrawer.dispose();
      options.renderer.root.remove(diffOverlay.root);
      diffOverlay.dispose();
      options.renderer.root.remove(root);
      root.destroyRecursively();
    },
  };
}
