export type SakuraPiCommandOwner = "session" | "runtime" | "host-ui";

export interface SakuraPiCommandDefinition {
  owner: SakuraPiCommandOwner;
  handler: string;
  description: string;
}

export interface SakuraPiSlashCommandSuggestion {
  command: string;
  description: string;
}

// Inventory for the pinned Pi version. This module is metadata only: it must
// not import Pi so the Sakura Host stays replaceable and testable in isolation.
export const PI_BUILTIN_COMMANDS = [
  "settings",
  "scoped-models",
  "model",
  "thinking",
  "export",
  "import",
  "share",
  "copy",
  "name",
  "session",
  "changelog",
  "hotkeys",
  "fork",
  "clone",
  "tree",
  "trust",
  "login",
  "logout",
  "new",
  "compact",
  "reload",
  "debug",
  "arminsayshi",
  "dementedelves",
  "resume",
  "quit",
  "!",
  "!!",
] as const;

export type PiBuiltinCommand = (typeof PI_BUILTIN_COMMANDS)[number];

export const PI_COMMAND_REGISTRY: Readonly<Record<PiBuiltinCommand, SakuraPiCommandDefinition>> = {
  settings: { owner: "host-ui", handler: "showSettings", description: "打开设置" },
  "scoped-models": { owner: "host-ui", handler: "showScopedModels", description: "管理范围模型" },
  model: { owner: "session", handler: "selectModel", description: "选择模型" },
  thinking: { owner: "session", handler: "setThinkingLevel", description: "设置思考级别" },
  export: { owner: "session", handler: "exportSession", description: "导出会话" },
  import: { owner: "runtime", handler: "importSession", description: "导入会话" },
  share: { owner: "host-ui", handler: "shareSession", description: "分享会话" },
  copy: { owner: "host-ui", handler: "copyLastMessage", description: "复制最后消息" },
  name: { owner: "session", handler: "setSessionName", description: "命名会话" },
  session: { owner: "host-ui", handler: "showSessionInfo", description: "查看会话信息" },
  changelog: { owner: "host-ui", handler: "showChangelog", description: "查看更新日志" },
  hotkeys: { owner: "host-ui", handler: "showHotkeys", description: "查看快捷键" },
  fork: { owner: "runtime", handler: "forkSession", description: "从消息分叉会话" },
  clone: { owner: "runtime", handler: "cloneSession", description: "克隆当前分支" },
  tree: { owner: "session", handler: "navigateTree", description: "浏览会话树" },
  trust: { owner: "host-ui", handler: "setProjectTrust", description: "设置项目可信状态" },
  login: { owner: "host-ui", handler: "loginProvider", description: "登录模型提供商" },
  logout: { owner: "host-ui", handler: "logoutProvider", description: "退出模型提供商" },
  new: { owner: "runtime", handler: "newSession", description: "创建新会话" },
  compact: { owner: "session", handler: "compactSession", description: "压缩上下文" },
  reload: { owner: "session", handler: "reloadSession", description: "重载资源" },
  debug: { owner: "host-ui", handler: "showDebug", description: "显示调试信息" },
  arminsayshi: { owner: "host-ui", handler: "showArminSaysHi", description: "显示彩蛋" },
  dementedelves: { owner: "host-ui", handler: "showDementedElves", description: "显示彩蛋" },
  resume: { owner: "runtime", handler: "resumeSession", description: "恢复会话" },
  quit: { owner: "host-ui", handler: "shutdown", description: "退出 Sakura" },
  "!": { owner: "session", handler: "executeBash", description: "执行 Bash" },
  "!!": { owner: "session", handler: "executeBashExcluded", description: "执行不写入上下文的 Bash" },
};

export function piBuiltinSlashSuggestions(): SakuraPiSlashCommandSuggestion[] {
  return PI_BUILTIN_COMMANDS
    .filter((name) => name !== "!" && name !== "!!")
    .map((name) => ({ command: `/${name}`, description: PI_COMMAND_REGISTRY[name].description }));
}

export function unresolvedPiBuiltinCommands(
  commands: readonly string[],
  registry: Readonly<Record<string, SakuraPiCommandDefinition | undefined>>,
): string[] {
  return commands.filter((command) => registry[command] === undefined);
}
