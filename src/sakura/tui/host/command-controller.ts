import {
  PI_BUILTIN_COMMANDS,
  PI_COMMAND_REGISTRY,
  unresolvedPiBuiltinCommands,
  type PiBuiltinCommand,
} from "./pi-command-registry.js";
import type { SakuraTuiShortcutAction } from "../protocol/schema.js";

export { PI_BUILTIN_COMMANDS, PI_COMMAND_REGISTRY, unresolvedPiBuiltinCommands } from "./pi-command-registry.js";

export interface SakuraTuiCommandChoice {
  value: string;
  label: string;
}

export interface SakuraTuiSettingOption extends SakuraTuiCommandChoice {}

export interface SakuraTuiSetting {
  id: string;
  label: string;
  value: string;
  options: readonly SakuraTuiSettingOption[];
}

export interface SakuraTuiBuiltinCommandPort {
  newSession?(): Promise<void>;
  fork?(entryId: string): Promise<void>;
  cloneCurrent?(): Promise<void>;
  compact?(instructions?: string): Promise<void>;
  reload?(): Promise<void>;
  reloadFrontendKeybindings?(): void;
  getSessionName?(): string | undefined;
  setSessionName?(name: string): void;
  executeBash?(command: string, options: { excludeFromContext: boolean }): Promise<void>;
  exportSession?(path?: string): Promise<void>;
  importSession?(path: string): Promise<void>;
  navigateTree?(entryId: string): Promise<void>;
  resumeSession?(id: string): Promise<void>;
  selectModel?(reference?: string): Promise<void>;
  listThinkingLevels?(): readonly string[];
  setThinkingLevel?(level: string): void;
  cycleThinkingLevel?(): string | undefined;
  cycleModel?(direction: "forward" | "backward"): Promise<SakuraTuiCommandChoice | undefined>;
  copyLastMessage?(): Promise<boolean>;
  showSessionInfo?(): Promise<string>;
  showChangelog?(): Promise<string>;
  showHotkeys?(): string;
  writeDebugLog?(): Promise<string>;
  showArminSaysHi?(): string;
  showDementedElves?(): string;
  listSettings?(): Promise<readonly SakuraTuiSetting[]>;
  setSetting?(id: string, value: string): Promise<void>;
  listScopedModels?(): Promise<readonly SakuraTuiCommandChoice[]>;
  getScopedModelValues?(): Promise<readonly string[]>;
  setScopedModelValues?(values: readonly string[]): Promise<void>;
  getProjectTrust?(): Promise<boolean | null>;
  setProjectTrust?(trusted: boolean): Promise<void>;
  shareSession?(): Promise<string>;
  listLogoutProviders?(): Promise<readonly SakuraTuiCommandChoice[]>;
  logoutProvider?(providerId: string): Promise<void>;
  listForkTargets?(): Promise<readonly SakuraTuiCommandChoice[]>;
  listTreeTargets?(): Promise<readonly SakuraTuiCommandChoice[]>;
  listResumableSessions?(): Promise<readonly SakuraTuiCommandChoice[]>;
  listModels?(): Promise<readonly SakuraTuiCommandChoice[]>;
  select?(title: string, options: string[]): Promise<string | undefined>;
  confirm?(title: string, message: string): Promise<boolean>;
  notify(level: "info" | "warning" | "error", message: string): void;
  shutdown(): Promise<void>;
}

export interface SakuraBuiltinCommandInput {
  name: string;
  args: string;
  port: SakuraTuiBuiltinCommandPort;
}

export interface ParsedBuiltinCommand {
  name: string;
  args: string;
}

export interface SakuraTuiShortcutInput {
  action: SakuraTuiShortcutAction;
  port: SakuraTuiBuiltinCommandPort;
}

export function parseBuiltinCommand(text: string): ParsedBuiltinCommand | undefined {
  const normalized = text.trim();
  if (normalized.startsWith("!!")) return { name: "!!", args: normalized.slice(2).trim() };
  if (normalized.startsWith("!")) return { name: "!", args: normalized.slice(1).trim() };
  if (!normalized.startsWith("/")) return undefined;
  const [name, ...rest] = normalized.slice(1).split(/\s+/u);
  return name === undefined || name.length === 0 ? undefined : { name, args: rest.join(" ").trim() };
}

export async function executeBuiltinCommand(input: SakuraBuiltinCommandInput): Promise<boolean> {
  const name = input.name as PiBuiltinCommand;
  if (PI_COMMAND_REGISTRY[name] === undefined) return false;
  const args = input.args.trim();

  switch (name) {
    case "settings":
      return configureSettings(input.port);
    case "scoped-models":
      return configureScopedModels(input.port);
    case "new":
      return run(input.port, "newSession", () => input.port.newSession?.());
    case "fork":
      return runWithSelection(input.port, args, "选择要分叉的消息", "listForkTargets", "forkSession", (entryId) => input.port.fork?.(entryId));
    case "clone":
      return run(input.port, "cloneSession", () => input.port.cloneCurrent?.());
    case "compact":
      return run(input.port, "compactSession", () => input.port.compact?.(args || undefined));
    case "reload": {
      const reloaded = await run(input.port, "reloadSession", () => input.port.reload?.());
      if (reloaded) {
        input.port.reloadFrontendKeybindings?.();
        input.port.notify("info", "已重新加载 Sakura 资源与快捷键。");
      }
      return reloaded;
    }
    case "name":
      if (!args) {
        if (input.port.getSessionName === undefined) return unavailable(input.port, "getSessionName");
        const currentName = input.port.getSessionName();
        input.port.notify("info", currentName === undefined ? "当前会话尚未命名。" : `当前会话名称：${currentName}`);
        return true;
      }
      if (!input.port.setSessionName) return unavailable(input.port, "setSessionName");
      input.port.setSessionName(args);
      input.port.notify("info", "已更新会话名称。");
      return true;
    case "!":
    case "!!":
      if (!args) return missingArgument(input.port, `${name} <命令>`);
      return run(input.port, "executeBash", () => input.port.executeBash?.(args, { excludeFromContext: name === "!!" }));
    case "export":
      return run(input.port, "exportSession", () => input.port.exportSession?.(args || undefined));
    case "import":
      if (!args) return missingArgument(input.port, "/import <会话文件>");
      if (input.port.confirm === undefined) return unavailable(input.port, "confirmImport");
      if (!await input.port.confirm("导入 Sakura 会话", "导入会替换当前会话，是否继续？")) return true;
      return run(input.port, "importSession", () => input.port.importSession?.(args));
    case "tree":
      return runWithSelection(input.port, args, "选择会话树节点", "listTreeTargets", "navigateTree", (entryId) => input.port.navigateTree?.(entryId));
    case "resume":
      return runWithSelection(input.port, args, "恢复 Sakura 会话", "listResumableSessions", "resumeSession", (id) => input.port.resumeSession?.(id));
    case "model": {
      const reference = args || await selectValue(input.port, "选择模型", "listModels");
      if (!reference) return true;
      return run(input.port, "selectModel", () => input.port.selectModel?.(reference));
    }
    case "thinking": {
      if (input.port.listThinkingLevels === undefined || input.port.setThinkingLevel === undefined) {
        return unavailable(input.port, "setThinkingLevel");
      }
      const levels = input.port.listThinkingLevels();
      const normalized = args.toLocaleLowerCase();
      const selected = args
        ? levels.find((level) => level.toLocaleLowerCase() === normalized)
        : input.port.select === undefined
          ? undefined
          : await input.port.select("选择思考级别", [...levels]);
      if (selected === undefined) {
        if (args) {
          input.port.notify("warning", `未知思考级别：${args}。可选：${levels.join("、")}`);
        }
        return true;
      }
      if (!levels.includes(selected)) {
        input.port.notify("warning", "未选择有效的思考级别。");
        return true;
      }
      input.port.setThinkingLevel(selected);
      input.port.notify("info", `思考级别：${selected}`);
      return true;
    }
    case "copy":
      return copyLastMessage(input.port);
    case "session":
      return reportResult(input.port, "showSessionInfo", () => input.port.showSessionInfo?.());
    case "changelog":
      return reportResult(input.port, "showChangelog", () => input.port.showChangelog?.());
    case "hotkeys":
      return reportResult(input.port, "showHotkeys", () => input.port.showHotkeys?.());
    case "debug":
      return reportResult(input.port, "writeDebugLog", () => input.port.writeDebugLog?.());
    case "arminsayshi":
      return reportResult(input.port, "showArminSaysHi", () => input.port.showArminSaysHi?.());
    case "dementedelves":
      return reportResult(input.port, "showDementedElves", () => input.port.showDementedElves?.());
    case "trust":
      return configureProjectTrust(input.port);
    case "share":
      return shareSession(input.port);
    case "login":
      input.port.notify("warning", "为避免 API Key 在 Sakura TUI 中明文显示，/login 请使用 sakura --tui pi。登录配置仍只写入 Sakura 自己的目录。");
      return true;
    case "logout":
      return logoutProvider(input.port, args);
    case "quit":
      await input.port.shutdown();
      return true;
    default:
      input.port.notify("warning", `/${name} 需要 Sakura TUI 的后续交互面板；当前可使用 sakura --tui pi。`);
      return true;
  }
}

export async function executeTuiShortcut(input: SakuraTuiShortcutInput): Promise<boolean> {
  switch (input.action) {
    case "open_model_selector":
      return executeBuiltinCommand({ name: "model", args: "", port: input.port });
    case "cycle_thinking": {
      if (input.port.cycleThinkingLevel === undefined) return unavailable(input.port, "cycleThinkingLevel");
      const level = input.port.cycleThinkingLevel();
      input.port.notify(level === undefined ? "warning" : "info", level === undefined
        ? "当前模型不支持思考级别切换。"
        : `思考级别：${level}`);
      return true;
    }
    case "cycle_model_forward":
      return cycleModel(input.port, "forward");
    case "cycle_model_backward":
      return cycleModel(input.port, "backward");
    case "copy_last_message":
      return copyLastMessage(input.port);
  }
}

async function runWithSelection(
  port: SakuraTuiBuiltinCommandPort,
  args: string,
  title: string,
  listOperation: "listForkTargets" | "listTreeTargets" | "listResumableSessions",
  operation: string,
  action: (value: string) => Promise<void> | undefined,
): Promise<boolean> {
  const value = args || await selectValue(port, title, listOperation);
  if (!value) return true;
  return run(port, operation, () => action(value));
}

async function cycleModel(port: SakuraTuiBuiltinCommandPort, direction: "forward" | "backward"): Promise<boolean> {
  if (port.cycleModel === undefined) return unavailable(port, "cycleModel");
  const model = await port.cycleModel(direction);
  port.notify("info", model === undefined
    ? "没有可切换的模型。"
    : `已切换模型：${model.label}`);
  return true;
}

async function copyLastMessage(port: SakuraTuiBuiltinCommandPort): Promise<boolean> {
  if (port.copyLastMessage === undefined) return unavailable(port, "copyLastMessage");
  const copied = await port.copyLastMessage();
  port.notify(copied ? "info" : "warning", copied ? "已复制最后一条助手回复。" : "没有可复制的助手回复。");
  return true;
}

async function reportResult(
  port: SakuraTuiBuiltinCommandPort,
  operation: string,
  action: () => string | Promise<string> | undefined,
): Promise<boolean> {
  const result = action();
  if (result === undefined) return unavailable(port, operation);
  const message = await result;
  port.notify("info", message);
  return true;
}

async function configureSettings(port: SakuraTuiBuiltinCommandPort): Promise<boolean> {
  if (port.listSettings === undefined || port.setSetting === undefined || port.select === undefined) {
    return unavailable(port, "settings");
  }
  const settings = await port.listSettings();
  if (settings.length === 0) {
    port.notify("info", "当前没有可在 Sakura TUI 中修改的设置。\n主题设置请使用 sakura --tui pi。");
    return true;
  }
  const setting = await selectChoice(
    port,
    "Sakura TUI 设置",
    settings.map((entry) => ({ value: entry.id, label: `${entry.label} · 当前：${entry.value}` })),
  );
  if (setting === undefined) return true;
  const selectedSetting = settings.find((entry) => entry.id === setting);
  if (selectedSetting === undefined) return true;
  const value = await selectChoice(port, selectedSetting.label, selectedSetting.options);
  if (value === undefined) return true;
  const option = selectedSetting.options.find((entry) => entry.value === value);
  if (option === undefined) return true;
  await port.setSetting(selectedSetting.id, option.value);
  port.notify("info", `已更新 ${selectedSetting.label}：${option.label}`);
  return true;
}

async function configureScopedModels(port: SakuraTuiBuiltinCommandPort): Promise<boolean> {
  if (
    port.listScopedModels === undefined
    || port.getScopedModelValues === undefined
    || port.setScopedModelValues === undefined
    || port.select === undefined
  ) {
    return unavailable(port, "scopedModels");
  }
  const models = await port.listScopedModels();
  if (models.length === 0) {
    port.notify("info", "当前没有可用于模型范围的模型。请先配置 Sakura Provider。");
    return true;
  }
  const selected = new Set(await port.getScopedModelValues());
  for (;;) {
    const choices: SakuraTuiCommandChoice[] = [
      { value: "__done__", label: "完成" },
      { value: "__all__", label: "恢复全部模型" },
      ...models.map((model) => ({
        value: model.value,
        label: `${selected.has(model.value) ? "✓" : "○"} ${model.label}`,
      })),
    ];
    const value = await selectChoice(port, "管理模型范围", choices);
    if (value === undefined || value === "__done__") return true;
    if (value === "__all__") {
      selected.clear();
      await port.setScopedModelValues([]);
      port.notify("info", "已恢复使用全部可用模型。");
      continue;
    }
    if (selected.has(value)) selected.delete(value);
    else selected.add(value);
    await port.setScopedModelValues([...selected]);
    port.notify("info", `已更新模型范围：${selected.size === 0 ? "全部可用模型" : `${selected.size} 个模型`}`);
  }
}

async function configureProjectTrust(port: SakuraTuiBuiltinCommandPort): Promise<boolean> {
  if (port.getProjectTrust === undefined || port.setProjectTrust === undefined || port.select === undefined || port.confirm === undefined) {
    port.notify("warning", "Sakura 当前默认不加载项目本地资源，因此 /trust 不会改变当前安全策略。");
    return true;
  }
  const current = await port.getProjectTrust();
  const currentLabel = current === true ? "当前已保存为可信" : current === false ? "当前已保存为不可信" : "当前未保存决定";
  const choice = await port.select("项目可信设置", [
    `信任当前项目（${currentLabel}）`,
    `不信任当前项目（${currentLabel}）`,
  ]);
  if (choice === undefined) return true;
  const trusted = choice.startsWith("信任当前项目");
  const confirmed = await port.confirm(
    "保存项目可信设置",
    trusted
      ? "信任后，Sakura 下次启动可以加载该项目的本地资源。是否保存？"
      : "不信任后，Sakura 下次启动将忽略该项目的本地资源。是否保存？",
  );
  if (!confirmed) return true;
  await port.setProjectTrust(trusted);
  port.notify("info", `已保存项目为${trusted ? "可信" : "不可信"}；重启 Sakura 后生效。`);
  return true;
}

async function shareSession(port: SakuraTuiBuiltinCommandPort): Promise<boolean> {
  if (port.shareSession === undefined || port.confirm === undefined) return unavailable(port, "shareSession");
  const confirmed = await port.confirm(
    "分享当前会话",
    "将通过本机 GitHub CLI 创建私密 Gist，并把当前会话内容上传到 GitHub。是否继续？",
  );
  if (!confirmed) return true;
  return reportResult(port, "shareSession", () => port.shareSession?.());
}

async function logoutProvider(port: SakuraTuiBuiltinCommandPort, args: string): Promise<boolean> {
  if (port.listLogoutProviders === undefined || port.logoutProvider === undefined || port.confirm === undefined) {
    return unavailable(port, "logoutProvider");
  }
  const providers = await port.listLogoutProviders();
  if (providers.length === 0) {
    port.notify("info", "没有可移除的 Sakura 已保存认证。环境变量和 models.json 配置不会被修改。");
    return true;
  }
  const providerId = args || await selectChoice(port, "选择要退出的 Provider", providers);
  if (!providerId) return true;
  const confirmed = await port.confirm(
    "移除 Provider 认证",
    `将删除 Sakura 为 ${providerId} 保存的认证信息；环境变量和 models.json 配置不会被修改。是否继续？`,
  );
  if (!confirmed) return true;
  await port.logoutProvider(providerId);
  port.notify("info", `已移除 ${providerId} 的 Sakura 已保存认证。`);
  return true;
}

async function selectChoice(
  port: SakuraTuiBuiltinCommandPort,
  title: string,
  choices: readonly SakuraTuiCommandChoice[],
): Promise<string | undefined> {
  if (port.select === undefined) return undefined;
  const values = new Map<string, string>();
  for (const [index, choice] of choices.entries()) {
    const base = choice.label.trim() || choice.value;
    let label = base;
    if (values.has(label)) label = `${base} · ${choice.value}`;
    if (values.has(label)) label = `${label} · ${index + 1}`;
    values.set(label, choice.value);
  }
  const selected = await port.select(title, [...values.keys()]);
  return selected === undefined ? undefined : values.get(selected);
}

async function selectValue(
  port: SakuraTuiBuiltinCommandPort,
  title: string,
  listOperation: "listForkTargets" | "listTreeTargets" | "listResumableSessions" | "listModels",
): Promise<string | undefined> {
  const list = port[listOperation];
  if (list === undefined || port.select === undefined) {
    unavailable(port, listOperation);
    return undefined;
  }
  const choices = await list();
  if (choices.length === 0) {
    port.notify("info", "没有可选择的项目。");
    return undefined;
  }
  const values = new Map<string, string>();
  for (const [index, choice] of choices.entries()) {
    const base = choice.label.trim() || choice.value;
    let option = base;
    if (values.has(option)) option = `${base} · ${choice.value}`;
    if (values.has(option)) option = `${option} · ${index + 1}`;
    values.set(option, choice.value);
  }
  const selected = await port.select(title, [...values.keys()]);
  return selected === undefined ? undefined : values.get(selected);
}

async function run(
  port: SakuraTuiBuiltinCommandPort,
  operation: string,
  action: () => Promise<void> | undefined,
): Promise<boolean> {
  const result = action();
  if (result === undefined) return unavailable(port, operation);
  await result;
  return true;
}

function missingArgument(port: SakuraTuiBuiltinCommandPort, usage: string): true {
  port.notify("warning", `用法：${usage}`);
  return true;
}

function unavailable(port: SakuraTuiBuiltinCommandPort, operation: string): true {
  port.notify("warning", `${operation} 暂未由 Sakura TUI 提供，请使用 sakura --tui pi。`);
  return true;
}
