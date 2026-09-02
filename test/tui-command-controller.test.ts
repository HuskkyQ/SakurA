import assert from "node:assert/strict";
import test from "node:test";

import {
  PI_BUILTIN_COMMANDS,
  PI_COMMAND_REGISTRY,
  executeBuiltinCommand,
  executeTuiShortcut,
  unresolvedPiBuiltinCommands,
  type SakuraTuiBuiltinCommandPort,
} from "../src/sakura/tui/host/command-controller.js";

test("every Pi built-in command has one explicit owner", () => {
  assert.deepEqual(unresolvedPiBuiltinCommands(PI_BUILTIN_COMMANDS, PI_COMMAND_REGISTRY), []);
});

test("every Pi built-in command has an explicit Sakura TUI behavior", async () => {
  const port = new FakeCommandPort();

  for (const name of PI_BUILTIN_COMMANDS) {
    await executeBuiltinCommand({ name, args: "", port });
  }

  assert.equal(
    port.notifications.some(({ message }) => message.includes("需要 Sakura TUI 的后续交互面板")),
    false,
  );
});

test("/new and /fork use the runtime port rather than InteractiveMode", async () => {
  const port = new FakeCommandPort();

  await executeBuiltinCommand({ name: "new", args: "", port });
  await executeBuiltinCommand({ name: "fork", args: "entry-1", port });

  assert.equal(port.newSessionCalls, 1);
  assert.deepEqual(port.forkCalls, ["entry-1"]);
});

test("routes public session commands without evaluating a shell string", async () => {
  const port = new FakeCommandPort();

  await executeBuiltinCommand({ name: "compact", args: "保留最近的登录上下文", port });
  await executeBuiltinCommand({ name: "reload", args: "", port });
  await executeBuiltinCommand({ name: "name", args: "登录修复", port });
  await executeBuiltinCommand({ name: "!", args: "pnpm test", port });
  await executeBuiltinCommand({ name: "!!", args: "git status", port });

  assert.deepEqual(port.compactCalls, ["保留最近的登录上下文"]);
  assert.equal(port.reloadCalls, 1);
  assert.deepEqual(port.sessionNameCalls, ["登录修复"]);
  assert.deepEqual(port.bashCalls, [
    { command: "pnpm test", excludeFromContext: false },
    { command: "git status", excludeFromContext: true },
  ]);
  assert.equal(port.reloadFrontendKeybindingsCalls, 1);
});

test("uses Sakura dialogs to select session targets and a model", async () => {
  const port = new FakeCommandPort();

  await executeBuiltinCommand({ name: "fork", args: "", port });
  await executeBuiltinCommand({ name: "tree", args: "", port });
  await executeBuiltinCommand({ name: "resume", args: "", port });
  await executeBuiltinCommand({ name: "model", args: "", port });

  assert.deepEqual(port.forkCalls, ["entry-1"]);
  assert.deepEqual(port.treeCalls, ["entry-2"]);
  assert.deepEqual(port.resumeCalls, ["session-1"]);
  assert.deepEqual(port.modelCalls, ["provider/model-1"]);
  assert.deepEqual(port.selectTitles, ["选择要分叉的消息", "选择会话树节点", "恢复 Sakura 会话", "选择模型"]);
});

test("requires confirmation before replacing the current session from an import", async () => {
  const port = new FakeCommandPort();
  port.confirmResponses = [false, true];

  await executeBuiltinCommand({ name: "import", args: "session.jsonl", port });
  await executeBuiltinCommand({ name: "import", args: "session.jsonl", port });

  assert.equal(port.confirmCalls, 2);
  assert.deepEqual(port.importCalls, ["session.jsonl"]);
});

test("routes model, thinking, and copy shortcuts through the Host command port", async () => {
  const port = new FakeCommandPort();

  await executeTuiShortcut({ action: "open_model_selector", port });
  await executeTuiShortcut({ action: "cycle_thinking", port });
  await executeTuiShortcut({ action: "cycle_model_forward", port });
  await executeTuiShortcut({ action: "cycle_model_backward", port });
  await executeTuiShortcut({ action: "copy_last_message", port });

  assert.deepEqual(port.modelCalls, ["provider/model-1"]);
  assert.equal(port.cycleThinkingCalls, 1);
  assert.deepEqual(port.cycleModelCalls, ["forward", "backward"]);
  assert.equal(port.copyLastMessageCalls, 1);
});

test("/copy uses the same Pi runtime capability as the copy shortcut", async () => {
  const port = new FakeCommandPort();

  await executeBuiltinCommand({ name: "copy", args: "", port });

  assert.equal(port.copyLastMessageCalls, 1);
});

test("renders Pi read-only command results through the Sakura TUI notification port", async () => {
  const port = new FakeCommandPort();

  await executeBuiltinCommand({ name: "name", args: "", port });
  await executeBuiltinCommand({ name: "session", args: "", port });
  await executeBuiltinCommand({ name: "changelog", args: "", port });
  await executeBuiltinCommand({ name: "hotkeys", args: "", port });
  await executeBuiltinCommand({ name: "debug", args: "", port });
  await executeBuiltinCommand({ name: "arminsayshi", args: "", port });
  await executeBuiltinCommand({ name: "dementedelves", args: "", port });

  assert.deepEqual(port.infoCalls, ["session", "changelog", "hotkeys", "debug", "armin", "elves"]);
  assert.deepEqual(port.notifications.map(({ message }) => message), [
    "当前会话名称：登录修复",
    "会话统计",
    "更新日志",
    "快捷键",
    "调试摘要",
    "Armin says hi!",
    "Demented Elves",
  ]);
});

test("uses Sakura dialogs for scoped models, supported settings, and sharing", async () => {
  const port = new FakeCommandPort();

  await executeBuiltinCommand({ name: "settings", args: "", port });
  await executeBuiltinCommand({ name: "scoped-models", args: "", port });
  await executeBuiltinCommand({ name: "share", args: "", port });

  assert.deepEqual(port.settingCalls, [{ id: "auto-retry", value: "enabled" }]);
  assert.deepEqual(port.scopedModelCalls, [["provider/model-1"]]);
  assert.equal(port.shareCalls, 1);
  assert.equal(port.confirmCalls, 1);
});

test("keeps credential entry on the Pi TUI while allowing confirmed logout", async () => {
  const port = new FakeCommandPort();

  await executeBuiltinCommand({ name: "login", args: "", port });
  await executeBuiltinCommand({ name: "logout", args: "", port });

  assert.deepEqual(port.logoutCalls, ["provider-1"]);
  assert.equal(port.confirmCalls, 1);
  assert.match(port.notifications[0]?.message ?? "", /明文/u);
});

class FakeCommandPort implements SakuraTuiBuiltinCommandPort {
  newSessionCalls = 0;
  forkCalls: string[] = [];
  compactCalls: Array<string | undefined> = [];
  reloadCalls = 0;
  sessionNameCalls: string[] = [];
  bashCalls: Array<{ command: string; excludeFromContext: boolean }> = [];
  treeCalls: string[] = [];
  resumeCalls: string[] = [];
  modelCalls: string[] = [];
  importCalls: string[] = [];
  cycleThinkingCalls = 0;
  cycleModelCalls: Array<"forward" | "backward"> = [];
  copyLastMessageCalls = 0;
  reloadFrontendKeybindingsCalls = 0;
  selectTitles: string[] = [];
  confirmCalls = 0;
  confirmResponses: boolean[] = [];
  infoCalls: string[] = [];
  notifications: Array<{ level: "info" | "warning" | "error"; message: string }> = [];
  settingCalls: Array<{ id: string; value: string }> = [];
  scopedModelCalls: string[][] = [];
  shareCalls = 0;
  scopedSelectionCount = 0;
  logoutCalls: string[] = [];

  async newSession(): Promise<void> {
    this.newSessionCalls += 1;
  }

  async fork(entryId: string): Promise<void> {
    this.forkCalls.push(entryId);
  }

  async compact(instructions?: string): Promise<void> {
    this.compactCalls.push(instructions);
  }

  async reload(): Promise<void> {
    this.reloadCalls += 1;
  }

  setSessionName(name: string): void {
    this.sessionNameCalls.push(name);
  }

  async executeBash(command: string, options: { excludeFromContext: boolean }): Promise<void> {
    this.bashCalls.push({ command, excludeFromContext: options.excludeFromContext });
  }

  async listForkTargets() {
    return [{ value: "entry-1", label: "实现登录" }];
  }

  async listTreeTargets() {
    return [{ value: "entry-2", label: "message" }];
  }

  async listResumableSessions() {
    return [{ value: "session-1", label: "登录修复" }];
  }

  async listModels() {
    return [{ value: "provider/model-1", label: "provider/model-1" }];
  }

  async select(title: string, options: string[]): Promise<string | undefined> {
    this.selectTitles.push(title);
    if (title === "管理模型范围") {
      this.scopedSelectionCount += 1;
      return this.scopedSelectionCount === 1
        ? options.find((option) => option.includes("provider/model-1"))
        : "完成";
    }
    if (title === "选择要退出的 Provider") return options[0];
    return options[0];
  }

  async confirm(): Promise<boolean> {
    this.confirmCalls += 1;
    return this.confirmResponses.shift() ?? true;
  }

  async navigateTree(entryId: string): Promise<void> {
    this.treeCalls.push(entryId);
  }

  async resumeSession(id: string): Promise<void> {
    this.resumeCalls.push(id);
  }

  async selectModel(reference?: string): Promise<void> {
    if (reference !== undefined) this.modelCalls.push(reference);
  }

  async importSession(path: string): Promise<void> {
    this.importCalls.push(path);
  }

  cycleThinkingLevel(): string | undefined {
    this.cycleThinkingCalls += 1;
    return "medium";
  }

  async cycleModel(direction: "forward" | "backward") {
    this.cycleModelCalls.push(direction);
    return { value: `provider/model-${direction}`, label: `Model ${direction}` };
  }

  async copyLastMessage(): Promise<boolean> {
    this.copyLastMessageCalls += 1;
    return true;
  }

  getSessionName(): string | undefined {
    return "登录修复";
  }

  async showSessionInfo(): Promise<string> {
    this.infoCalls.push("session");
    return "会话统计";
  }

  async showChangelog(): Promise<string> {
    this.infoCalls.push("changelog");
    return "更新日志";
  }

  showHotkeys(): string {
    this.infoCalls.push("hotkeys");
    return "快捷键";
  }

  async writeDebugLog(): Promise<string> {
    this.infoCalls.push("debug");
    return "调试摘要";
  }

  showArminSaysHi(): string {
    this.infoCalls.push("armin");
    return "Armin says hi!";
  }

  showDementedElves(): string {
    this.infoCalls.push("elves");
    return "Demented Elves";
  }

  async listSettings() {
    return [{
      id: "auto-retry",
      label: "自动重试",
      value: "关闭",
      options: [
        { value: "enabled", label: "开启" },
        { value: "disabled", label: "关闭" },
      ],
    }];
  }

  async setSetting(id: string, value: string): Promise<void> {
    this.settingCalls.push({ id, value });
  }

  async listScopedModels() {
    return [{ value: "provider/model-1", label: "provider/model-1" }];
  }

  async getScopedModelValues() {
    return [];
  }

  async setScopedModelValues(values: readonly string[]): Promise<void> {
    this.scopedModelCalls.push([...values]);
  }

  async shareSession(): Promise<string> {
    this.shareCalls += 1;
    return "已创建私密分享链接。";
  }

  async listLogoutProviders() {
    return [{ value: "provider-1", label: "provider-1 · api_key" }];
  }

  async logoutProvider(providerId: string): Promise<void> {
    this.logoutCalls.push(providerId);
  }

  reloadFrontendKeybindings(): void {
    this.reloadFrontendKeybindingsCalls += 1;
  }

  notify(level: "info" | "warning" | "error", message: string): void {
    this.notifications.push({ level, message });
  }

  async shutdown(): Promise<void> {}
}
