import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  SessionManager,
  copyToClipboard,
  type AgentSessionRuntime,
  type ExtensionUIContext,
  type SessionTreeNode,
} from "@earendil-works/pi-coding-agent";

import { TaskCoordinator } from "../sakura/workflow/coordinator.js";
import { sanitizeText } from "../sakura/workflow/state/index.js";
import { collectReviewSnapshot } from "../sakura/features/review/service.js";
import { resolveSakuraAgentDir } from "../sakura/runtime/config.js";
import {
  createSakuraTuiHost,
  type SakuraTuiHostTransport,
  type SakuraTuiRuntimePort,
  type SakuraTuiSessionActions,
} from "../sakura/tui/host/host.js";
import type { SakuraTuiExtensionUi } from "../sakura/tui/host/ui-bridge.js";
import { createSessionEventMapper } from "../sakura/tui/host/session-events.js";
import { readTaskSnapshot } from "../sakura/tui/host/task-snapshot.js";
import { createSakuraKeybindings, SAKURA_KEYBINDING_ACTIONS } from "../sakura/tui/opentui/keybindings.js";
import { JsonlDecoder, encodeFrame } from "../sakura/tui/protocol/jsonl.js";
import { isFrontendCommand, type FrontendCommand, type HostEvent, type ProtocolMessage } from "../sakura/tui/protocol/schema.js";
import { VERSION } from "../version.js";
import { parseSakuraCliArgs } from "./cli.js";
import { listSakuraModelOptions, selectSakuraModel } from "./model-config.js";
import { createSakuraRuntime, createSakuraSessionManager, type SakuraSessionSelection } from "./runtime.js";
import { formatSakuraUsage } from "./usage.js";
import {
  captureSakuraTuiClipboardAttachment,
  loadSakuraTuiPromptImages,
  removeSakuraTuiAttachmentDirectory,
  type SakuraTuiAttachmentRoots,
} from "./tui-attachments.js";

const execFileAsync = promisify(execFile);

export function parseSakuraTuiHostArgs(args: string[]): SakuraSessionSelection | undefined {
  const selection = parseSakuraCliArgs(args);
  return selection?.frontend === undefined ? selection?.session : undefined;
}

export async function main(args = process.argv.slice(2)): Promise<number> {
  const transport = new StdioHostTransport(process.stdin, process.stdout, process.stderr);
  const selection = parseSakuraTuiHostArgs(args);
  if (!selection) {
    transport.send({ protocol: 1, type: "diagnostic", level: "error", message: "Sakura TUI Host 参数无效。" });
    return 2;
  }

  try {
    const workspace = await realpath(process.cwd());
    const agentDir = resolveSakuraAgentDir();
    const coordinator = await TaskCoordinator.load(workspace);
    const host = createSakuraTuiHost({
      transport,
      hostVersion: VERSION,
      createRuntime: async () => createPiRuntimePort(workspace, agentDir, selection, coordinator),
      getTaskSnapshot: () => readTaskSnapshot(coordinator),
    });
    await host.start();
    return 0;
  } catch {
    transport.send({
      protocol: 1,
      type: "diagnostic",
      level: "error",
      message: "Sakura Runtime Host 启动失败。请检查 Sakura 配置后重试。",
    });
    return 1;
  }
}

async function createPiRuntimePort(
  workspace: string,
  agentDir: string,
  selection: SakuraSessionSelection,
  coordinator: TaskCoordinator,
): Promise<SakuraTuiRuntimePort> {
  const sessionManager = await createSakuraSessionManager(workspace, agentDir, selection);
  const runtime = await createSakuraRuntime(workspace, coordinator, agentDir, sessionManager);
  return adaptPiRuntime(runtime, { workspace, attachmentDir: join(agentDir, "tui-attachments", randomUUID()) }, agentDir);
}

function adaptPiRuntime(
  runtime: AgentSessionRuntime,
  attachments: SakuraTuiAttachmentRoots,
  agentDir: string,
): SakuraTuiRuntimePort {
  return {
    get session() {
      const sessionManager = runtime.session.sessionManager;
      const title = sessionManager.getSessionName();
      return {
        id: sessionManager.getSessionId(),
        ...(title === undefined ? {} : { title }),
      };
    },
    get model() {
      const model = runtime.session.model;
      return model === undefined ? undefined : {
        provider: model.provider,
        id: model.id,
        ...(model.name === undefined ? {} : { name: model.name }),
      };
    },
    dispose: async () => {
      try {
        await runtime.dispose();
      } finally {
        await removeSakuraTuiAttachmentDirectory(attachments.attachmentDir);
      }
    },
    prompt: async (text, imageAttachments) => {
      const session = runtime.session;
      const images = imageAttachments === undefined || imageAttachments.length === 0
        ? undefined
        : await loadSakuraTuiPromptImages(imageAttachments, attachments);
      if (session.isStreaming) {
        await session.prompt(text, { streamingBehavior: "steer", ...(images === undefined ? {} : { images }) });
        return;
      }
      await session.prompt(text, images === undefined ? undefined : { images });
    },
    followUp: async (text) => {
      const session = runtime.session;
      if (session.isStreaming) {
        await session.prompt(text, { streamingBehavior: "followUp" });
        return;
      }
      await session.prompt(text);
    },
    abort: () => runtime.session.abort(),
    dequeue: async () => { runtime.session.clearQueue(); },
    pasteClipboard: () => captureSakuraTuiClipboardAttachment(attachments),
    getBuiltinCommandPort: () => ({
      newSession: async () => { await runtime.newSession(); },
      fork: async (entryId) => { await runtime.fork(entryId); },
      cloneCurrent: async () => {
        const leafId = runtime.session.sessionManager.getLeafId();
        if (leafId === null) throw new Error("当前会话没有可克隆的消息。");
        await runtime.fork(leafId, { position: "at" });
      },
      compact: async (instructions) => { await runtime.session.compact(instructions); },
      reload: async () => { await runtime.session.reload(); },
      getSessionName: () => runtime.session.sessionManager.getSessionName(),
      setSessionName: (name) => { runtime.session.setSessionName(name); },
      executeBash: async (command, options) => {
        await runtime.session.executeBash(command, undefined, options);
      },
      exportSession: async (outputPath) => {
        if (outputPath?.endsWith(".jsonl")) runtime.session.exportToJsonl(outputPath);
        else await runtime.session.exportToHtml(outputPath);
      },
      importSession: async (inputPath) => { await runtime.importFromJsonl(inputPath); },
      navigateTree: async (entryId) => { await runtime.session.navigateTree(entryId); },
      listForkTargets: async () => runtime.session.getUserMessagesForForking().map(({ entryId, text }) => ({
        value: entryId,
        label: truncateForCommandChoice(text),
      })),
      listTreeTargets: async () => flattenSessionTree(runtime.session.sessionManager.getTree()),
      getSessionTree: () => serializeSessionTree(
        runtime.session.sessionManager.getTree(),
        runtime.session.sessionManager.getLeafId(),
      ),
      getWorkspaceDiff: async () => {
        const snapshot = await collectReviewSnapshot(runtime.session.sessionManager.getCwd());
        return {
          status: snapshot.status,
          changedFiles: snapshot.changedFiles.map(sanitizeText),
          diff: sanitizeText(snapshot.diff),
          truncated: snapshot.truncated,
          warnings: snapshot.warnings.map(sanitizeText),
        };
      },
      listResumableSessions: async () => {
        const sessionManager = runtime.session.sessionManager;
        const sessions = await SessionManager.list(sessionManager.getCwd(), sessionManager.getSessionDir());
        return sessions.map((session) => ({
          value: session.id,
          label: session.name?.trim() || session.id,
        }));
      },
      listModels: async () => listSakuraModelOptions(runtime.session.modelRuntime.getAvailableSnapshot())
        .map((model) => ({ value: model.value, label: model.label })),
      listSettings: async () => listSakuraTuiSettings(runtime),
      setSetting: async (id, value) => { await setSakuraTuiSetting(runtime, id, value); },
      listScopedModels: async () => listSakuraModelOptions(runtime.session.modelRuntime.getAvailableSnapshot())
        .map((model) => ({ value: model.value, label: model.label })),
      getScopedModelValues: async () => runtime.session.scopedModels
        .map(({ model }) => `${model.provider}/${model.id}`),
      setScopedModelValues: async (values) => { await setSakuraTuiScopedModels(runtime, values); },
      resumeSession: async (id) => {
        const sessionManager = runtime.session.sessionManager;
        const sessions = await SessionManager.list(sessionManager.getCwd(), sessionManager.getSessionDir());
        const matches = sessions.filter((session) => session.id === id || session.id.startsWith(id));
        if (matches.length === 0) throw new Error("未找到匹配的 Sakura 会话。");
        if (matches.length > 1) throw new Error("会话 ID 不唯一，请提供更完整的 ID。");
        await runtime.switchSession(matches[0]!.path);
      },
      selectModel: async (reference) => {
        if (!reference) throw new Error("需要指定 Sakura 模型。");
        await selectSakuraModel(runtime.session, runtime.session.modelRuntime.getAvailableSnapshot(), reference);
        await runtime.session.settingsManager.flush();
        const errors = runtime.session.settingsManager.drainErrors();
        if (errors.length > 0) throw new Error(errors.map(({ error }) => error.message).join("; "));
      },
      listThinkingLevels: () => runtime.session.getAvailableThinkingLevels(),
      setThinkingLevel: (level) => {
        const selected = runtime.session.getAvailableThinkingLevels().find((candidate) => candidate === level);
        if (selected === undefined) throw new Error("当前模型不支持该思考级别。");
        runtime.session.setThinkingLevel(selected);
      },
      cycleThinkingLevel: () => runtime.session.cycleThinkingLevel(),
      cycleModel: async (direction) => {
        const result = await runtime.session.cycleModel(direction);
        return result === undefined ? undefined : {
          value: `${result.model.provider}/${result.model.id}`,
          label: result.model.name?.trim() || `${result.model.provider}/${result.model.id}`,
        };
      },
      copyLastMessage: async () => {
        const text = runtime.session.getLastAssistantText();
        if (!text) return false;
        await copyToClipboard(text);
        return true;
      },
      showSessionInfo: async () => formatPiSessionInfo(runtime),
      showChangelog: async () => readPiChangelog(),
      showHotkeys: () => formatSakuraTuiHotkeys(agentDir),
      writeDebugLog: async () => writeSakuraTuiDebugLog(runtime, agentDir),
      showArminSaysHi: () => "Armin says hi! 👋",
      showDementedElves: () => "Demented Elves 已收到你的问候。",
      shareSession: async () => shareSakuraSession(runtime),
      listLogoutProviders: async () => (await runtime.session.modelRuntime.listCredentials()).map((credential) => ({
        value: credential.providerId,
        label: `${credential.providerId} · ${credential.type}`,
      })),
      logoutProvider: async (providerId) => {
        await runtime.session.modelRuntime.logout(providerId, { signal: AbortSignal.timeout(15_000) });
      },
    }),
    setBeforeSessionInvalidate: (callback) => runtime.setBeforeSessionInvalidate(callback),
    setRebindSession: (callback) => runtime.setRebindSession(callback),
    bindSession: async (ui: SakuraTuiExtensionUi, actions: SakuraTuiSessionActions) => {
      const session = runtime.session;
      await session.bindExtensions({
        uiContext: ui as ExtensionUIContext,
        mode: "tui",
        commandContextActions: {
          waitForIdle: () => session.waitForIdle(),
          newSession: (options) => runtime.newSession(options),
          fork: (entryId, options) => runtime.fork(entryId, options),
          navigateTree: (targetId, options) => session.navigateTree(targetId, options),
          switchSession: (sessionPath, options) => runtime.switchSession(sessionPath, options),
          reload: () => session.reload(),
        },
        abortHandler: () => { void session.abort(); },
        shutdownHandler: actions.shutdown,
        onError: () => actions.reportError("Sakura 扩展运行失败。"),
      });
    },
    subscribeEvents: (listener) => {
      const mapper = createSessionEventMapper();
      return runtime.session.subscribe((event) => {
        for (const mappedEvent of mapper.onPiEvent(event)) listener(mappedEvent);
      });
    },
  };
}

const piRequire = createRequire(import.meta.url);

function formatPiSessionInfo(runtime: AgentSessionRuntime): string {
  const session = runtime.session;
  const name = session.sessionManager.getSessionName();
  const lines = [
    "## Pi 会话信息",
    `会话 ID：${session.sessionManager.getSessionId()}`,
    ...(name === undefined ? [] : [`名称：${name}`]),
    "",
    formatSakuraUsage(session.getSessionStats(), session.model),
  ];
  return sanitizeText(lines.join("\n")).slice(0, 12_000);
}

function listSakuraTuiSettings(runtime: AgentSessionRuntime) {
  const session = runtime.session;
  const onOff = [
    { value: "enabled", label: "开启" },
    { value: "disabled", label: "关闭" },
  ];
  return [
    {
      id: "auto-compaction",
      label: "自动压缩上下文",
      value: session.autoCompactionEnabled ? "开启" : "关闭",
      options: onOff,
    },
    {
      id: "auto-retry",
      label: "自动重试",
      value: session.autoRetryEnabled ? "开启" : "关闭",
      options: onOff,
    },
    {
      id: "steering-mode",
      label: "插队消息模式",
      value: session.settingsManager.getSteeringMode() === "all" ? "全部保留" : "逐条处理",
      options: [
        { value: "all", label: "全部保留" },
        { value: "one-at-a-time", label: "逐条处理" },
      ],
    },
    {
      id: "follow-up-mode",
      label: "后续消息模式",
      value: session.settingsManager.getFollowUpMode() === "all" ? "全部保留" : "逐条处理",
      options: [
        { value: "all", label: "全部保留" },
        { value: "one-at-a-time", label: "逐条处理" },
      ],
    },
    {
      id: "thinking-level",
      label: "思考级别",
      value: session.thinkingLevel,
      options: session.getAvailableThinkingLevels().map((level) => ({ value: level, label: level })),
    },
    {
      id: "hide-thinking",
      label: "思考内容显示",
      value: session.settingsManager.getHideThinkingBlock() ? "隐藏" : "显示",
      options: [
        { value: "visible", label: "显示" },
        { value: "hidden", label: "隐藏" },
      ],
    },
  ];
}

async function setSakuraTuiSetting(runtime: AgentSessionRuntime, id: string, value: string): Promise<void> {
  const session = runtime.session;
  switch (id) {
    case "auto-compaction":
      session.setAutoCompactionEnabled(value === "enabled");
      break;
    case "auto-retry":
      session.setAutoRetryEnabled(value === "enabled");
      break;
    case "steering-mode":
      if (value !== "all" && value !== "one-at-a-time") throw new Error("无效的插队消息模式。");
      session.setSteeringMode(value);
      break;
    case "follow-up-mode":
      if (value !== "all" && value !== "one-at-a-time") throw new Error("无效的后续消息模式。");
      session.setFollowUpMode(value);
      break;
    case "thinking-level": {
      const level = session.getAvailableThinkingLevels().find((candidate) => candidate === value);
      if (level === undefined) throw new Error("当前模型不支持该思考级别。");
      session.setThinkingLevel(level);
      break;
    }
    case "hide-thinking":
      if (value !== "visible" && value !== "hidden") throw new Error("无效的思考内容显示设置。");
      session.settingsManager.setHideThinkingBlock(value === "hidden");
      break;
    default:
      throw new Error("不支持的 Sakura TUI 设置。");
  }
  await flushSakuraTuiSettings(runtime);
}

async function setSakuraTuiScopedModels(runtime: AgentSessionRuntime, values: readonly string[]): Promise<void> {
  const session = runtime.session;
  const available = [...session.modelRuntime.getAvailableSnapshot()];
  const byReference = new Map(available.map((model) => [`${model.provider}/${model.id}`, model]));
  const selected = [...new Set(values)];
  const missing = selected.find((value) => !byReference.has(value));
  if (missing !== undefined) throw new Error("所选模型已不在 Sakura 当前可用目录中。");
  const allModelsSelected = selected.length === available.length && available.every((model) => selected.includes(`${model.provider}/${model.id}`));
  if (selected.length === 0 || allModelsSelected) {
    session.setScopedModels([]);
    session.settingsManager.setEnabledModels(undefined);
  } else {
    session.setScopedModels(selected.map((value) => ({ model: byReference.get(value)! })));
    session.settingsManager.setEnabledModels(selected);
  }
  await flushSakuraTuiSettings(runtime);
}

async function flushSakuraTuiSettings(runtime: AgentSessionRuntime): Promise<void> {
  await runtime.session.settingsManager.flush();
  const errors = runtime.session.settingsManager.drainErrors();
  if (errors.length > 0) throw new Error("Sakura 设置保存失败。");
}

async function readPiChangelog(): Promise<string> {
  try {
    const packageJsonPath = piRequire.resolve("@earendil-works/pi-coding-agent/package.json");
    const markdown = await readFile(join(dirname(packageJsonPath), "CHANGELOG.md"), "utf8");
    return sanitizeText(`## Pi 更新日志\n\n${markdown}`).slice(0, 12_000);
  } catch {
    return "未能读取当前安装的 Pi 更新日志。";
  }
}

function formatSakuraTuiHotkeys(agentDir: string): string {
  const keybindings = createSakuraKeybindings({ agentDir });
  const labels: Record<(typeof SAKURA_KEYBINDING_ACTIONS)[number], string> = {
    "app.interrupt": "取消当前执行",
    "app.clear": "清空输入 / 连按退出",
    "app.exit": "退出 Sakura",
    "app.thinking.cycle": "切换思考级别",
    "app.model.cycleForward": "下一个模型",
    "app.model.cycleBackward": "上一个模型",
    "app.model.select": "打开模型选择器",
    "app.tools.expand": "展开或折叠工具详情",
    "app.thinking.toggle": "显示或隐藏思考内容",
    "app.message.copy": "复制最后一条助手回复",
    "app.message.followUp": "排队后续消息",
    "app.message.dequeue": "恢复排队消息",
    "app.clipboard.pasteImage": "粘贴图片或文本",
    "app.session.tree": "打开会话树",
  };
  const rows = SAKURA_KEYBINDING_ACTIONS.map((action) => {
    const keys = keybindings.getKeys(action);
    return `- ${keys.length === 0 ? "未绑定" : keys.join(" / ")}：${labels[action]}`;
  });
  return `## Sakura TUI 快捷键\n\n${rows.join("\n")}`;
}

async function writeSakuraTuiDebugLog(runtime: AgentSessionRuntime, agentDir: string): Promise<string> {
  const createdAt = new Date().toISOString();
  const session = runtime.session;
  const stats = session.getSessionStats();
  const fileName = `sakura-tui-${createdAt.replace(/[:.]/gu, "-")}.json`;
  const directory = join(agentDir, "debug");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, fileName), `${JSON.stringify({
    version: VERSION,
    createdAt,
    session: {
      id: session.sessionManager.getSessionId(),
      name: session.sessionManager.getSessionName(),
    },
    model: session.model === undefined ? undefined : {
      provider: session.model.provider,
      id: session.model.id,
    },
    usage: {
      messages: stats.totalMessages,
      userMessages: stats.userMessages,
      assistantMessages: stats.assistantMessages,
      toolCalls: stats.toolCalls,
      tokens: stats.tokens,
      cost: stats.cost,
    },
  }, null, 2)}\n`, { mode: 0o600 });
  return `已写入 Sakura TUI 调试摘要：debug/${fileName}`;
}

async function shareSakuraSession(runtime: AgentSessionRuntime): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "sakura-session-share-"));
  const sessionPath = join(directory, "session.html");
  try {
    await runtime.session.exportToHtml(sessionPath);
    const result = await execFileAsync("gh", ["gist", "create", "--public=false", sessionPath], {
      timeout: 30_000,
      maxBuffer: 20_000,
    });
    const gistUrl = result.stdout.trim();
    const parsed = new URL(gistUrl);
    if (parsed.protocol !== "https:" || parsed.hostname !== "gist.github.com" || parsed.pathname.split("/").filter(Boolean).length < 2) {
      throw new Error("GitHub CLI 未返回有效的 Gist 地址。");
    }
    return `已创建私密 Gist：${sanitizeText(gistUrl)}`;
  } catch {
    throw new Error("无法创建 GitHub 私密 Gist。请确认已安装并登录 gh。");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function truncateForCommandChoice(text: string, maxLength = 72): string {
  const normalized = text.replace(/\s+/gu, " ").trim();
  if (normalized.length <= maxLength) return normalized || "（空消息）";
  return `${normalized.slice(0, maxLength - 1)}…`;
}

function flattenSessionTree(nodes: readonly SessionTreeNode[]): Array<{ value: string; label: string }> {
  const choices: Array<{ value: string; label: string }> = [];
  const visit = (node: SessionTreeNode, depth: number) => {
    const prefix = depth === 0 ? "" : `${"· ".repeat(depth)}`;
    choices.push({ value: node.entry.id, label: `${prefix}${node.entry.type} · ${node.entry.id}` });
    for (const child of node.children) visit(child, depth + 1);
  };
  for (const node of nodes) visit(node, 0);
  return choices;
}

function serializeSessionTree(
  nodes: readonly SessionTreeNode[],
  selectedEntryId: string | null,
): Array<{ id: string; type: string; depth: number; label: string; selected: boolean }> {
  const snapshots: Array<{ id: string; type: string; depth: number; label: string; selected: boolean }> = [];
  const visit = (node: SessionTreeNode, depth: number) => {
    const label = node.label?.trim() || `${node.entry.type} · ${node.entry.id.slice(0, 8)}`;
    snapshots.push({
      id: node.entry.id,
      type: node.entry.type,
      depth,
      label: sanitizeText(label).slice(0, 500) || node.entry.type,
      selected: node.entry.id === selectedEntryId,
    });
    for (const child of node.children) visit(child, depth + 1);
  };
  for (const node of nodes) visit(node, 0);
  return snapshots;
}

class StdioHostTransport implements SakuraTuiHostTransport {
  #decoder = new JsonlDecoder();

  constructor(
    private readonly input: NodeJS.ReadStream,
    private readonly output: NodeJS.WriteStream,
    private readonly diagnostics: NodeJS.WriteStream,
  ) {}

  send(event: HostEvent): void {
    this.output.write(encodeFrame(event));
  }

  onCommand(handler: (command: FrontendCommand) => void | Promise<void>): () => void {
    let active = true;
    const dispatch = (command: FrontendCommand) => {
      if (!active) return;
      void Promise.resolve(handler(command)).catch(() => {
        this.diagnostics.write("Sakura Runtime Host 无法处理前端命令。\n");
      });
    };
    const onData = (chunk: Buffer | string) => {
      let messages: ProtocolMessage[];
      try {
        messages = this.#decoder.push(String(chunk));
      } catch {
        this.diagnostics.write("Sakura Runtime Host 收到无效协议帧。\n");
        return;
      }
      for (const message of messages) {
        if (!isFrontendCommand(message)) {
          this.diagnostics.write("Sakura Runtime Host 收到方向错误的协议帧。\n");
          continue;
        }
        dispatch(message);
      }
    };
    const onEnd = () => dispatch({ protocol: 1, type: "shutdown", requestId: "stdin-end" });
    const onError = () => this.diagnostics.write("Sakura Runtime Host 输入流发生错误。\n");
    this.input.on("data", onData);
    this.input.once("end", onEnd);
    this.input.once("error", onError);
    return () => {
      if (!active) return;
      active = false;
      this.input.off("data", onData);
      this.input.off("end", onEnd);
      this.input.off("error", onError);
    };
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && fileURLToPath(import.meta.url) === resolve(entry);
}

if (isMainModule()) {
  void main().then((exitCode) => {
    process.exitCode = exitCode;
  }).catch(() => {
    process.stderr.write("Sakura Runtime Host 启动失败。\n");
    process.exitCode = 1;
  });
}
