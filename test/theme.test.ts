import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  DefaultResourceLoader,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionFactory,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

import { createSakuraExtension } from "../src/workflow/extension.js";
import { buildThemeSelectorItems } from "../src/workflow/theme-selector.js";
import type { TaskCoordinator } from "../src/workflow/coordinator.js";

const THEME_NAMES = [
  "Sakura Blossom",
  "Ink & Wash",
  "Midnight Terminal",
  "Cobalt Grid",
  "Copper Workshop",
  "Paper Library",
  "Moss Garden",
  "Neon Arcade",
  "Desert Dusk",
  "Arctic Glass",
  "Mono Brutalist",
  "Vintage Cassette",
  "Lunar Violet",
  "Oceanic",
  "Bauhaus Signal",
  "Soft Lavender",
  "Campfire CLI",
  "Solarized Lab",
  "Rose Noir",
  "Celadon Zen",
];

const themesDirectory = fileURLToPath(new URL("../themes/", import.meta.url));

test("theme selector colors each theme and marks the active theme", () => {
  const makeTheme = (accent: string) => ({
    fg: (color: string, text: string) => `${accent}:${color}:${text}`,
  });
  const items = buildThemeSelectorItems(THEME_NAMES.slice(0, 2), "Ink & Wash", (name) =>
    makeTheme(name === "Sakura Blossom" ? "pink" : "ink") as never
  );

  assert.equal(items[0]?.label, "pink:accent:Sakura Blossom");
  assert.equal(items[0]?.description, undefined);
  assert.equal(items[1]?.label, "ink:accent:Ink & Wash");
  assert.equal(items[1]?.description, "(current)");
});

test("ships exactly twenty complete Pi themes", async () => {
  const files = (await readdir(themesDirectory)).filter((file) => file.endsWith(".json")).sort();

  assert.equal(files.length, 20);
  const loader = new DefaultResourceLoader({
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    agentDir: fileURLToPath(new URL("../.test-agent/", import.meta.url)),
    settingsManager: SettingsManager.inMemory(),
    noThemes: true,
    additionalThemePaths: [themesDirectory],
  });
  await loader.reload();
  const loaded = loader.getThemes();
  assert.deepEqual(loaded.diagnostics, []);
  assert.deepEqual(loaded.themes.map((theme) => theme.name).sort(), [...THEME_NAMES].sort());
});

test("CLI themes reuse the HTML palette for background, text, and message colors", async () => {
  const html = await readFile(fileURLToPath(new URL("../docs/sakura-theme-gallery.html", import.meta.url)), "utf8");
  const cards = [...html.matchAll(/\.theme-(\d+)\s*\{([^}]*)\}/gu)];
  const names = [...html.matchAll(/data-title="([^"]+)"/gu)].map((match) => match[1]);
  const themeFiles = await readdir(themesDirectory);
  const themes = new Map<string, Record<string, any>>();
  for (const file of themeFiles.filter((name) => name.endsWith(".json"))) {
    const theme = JSON.parse(await readFile(`${themesDirectory}/${file}`, "utf8")) as Record<string, any>;
    themes.set(theme.name, theme);
  }
  assert.equal(cards.length, THEME_NAMES.length);

  for (const [index, card] of cards.entries()) {
    const body = card[2] ?? "";
    const variables = Object.fromEntries([...body.matchAll(/--([\w-]+):([^;]+);/gu)].map((match) => [match[1], match[2] === "#fff" ? "#ffffff" : match[2]]));
    const name = names[index];
    assert.ok(name);
    const theme = themes.get(name);
    assert.ok(theme);
    assert.equal(name, theme.name);
    assert.equal(theme.vars.background, variables.paper);
    assert.equal(theme.vars.panel, variables.input);
    assert.equal(theme.vars.text, variables.ink);
    assert.equal(theme.vars.muted, variables.muted);
    assert.equal(theme.vars.accent, variables.accent);
    assert.equal(theme.vars.success, variables.signal);
    assert.equal(theme.vars.selectedBg, variables["bubble-bg"]);
    assert.equal(theme.vars.userMessageBg, variables.accent);
    assert.equal(theme.vars.userMessageText, variables.paper);
    assert.equal(theme.vars.customMessageBg, variables["bubble-bg"]);
    assert.equal(theme.vars.customMessageText, variables["bubble-ink"]);
    assert.equal(theme.export.pageBg, variables.paper);
    assert.equal(theme.export.cardBg, variables.paper);
    assert.equal(theme.export.infoBg, variables["bubble-bg"]);
  }
});

test("theme command selects only Sakura themes, applies the choice, and persists it", async () => {
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
  let selectedOptions: string[] | undefined;
  let appliedTheme: string | undefined;
  let persistCalls = 0;
  const notifications: Array<{ message: string; type: "info" | "warning" | "error" | undefined }> = [];
  const pi = {
    registerTool: () => undefined,
    registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) => {
      commands.set(name, command);
    },
    on: () => undefined,
  } as unknown as ExtensionAPI;
  const createExtension = createSakuraExtension as unknown as (
    workspace: string,
    coordinator: TaskCoordinator,
    options: { persistThemeSettings(): Promise<void> },
  ) => ExtensionFactory;
  createExtension("/workspace", {} as TaskCoordinator, {
    persistThemeSettings: async () => { persistCalls += 1; },
  })(pi);

  const command = commands.get("theme");
  assert.ok(command);
  await command.handler("", {
    ui: {
      select: async (_title: string, options: string[]) => {
        selectedOptions = options;
        return "Neon Arcade";
      },
      setTheme: (name: string) => {
        appliedTheme = name;
        return { success: true };
      },
      notify: (message: string, type?: "info" | "warning" | "error") => notifications.push({ message, type }),
    },
  } as unknown as ExtensionCommandContext);

  assert.deepEqual(selectedOptions, THEME_NAMES);
  assert.equal(appliedTheme, "Neon Arcade");
  assert.equal(persistCalls, 1);
  assert.deepEqual(notifications, [{ message: "Theme changed to Neon Arcade.", type: "info" }]);
});

test("theme command does not persist a theme that Pi cannot apply", async () => {
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
  let persistCalls = 0;
  const notifications: Array<{ message: string; type: "info" | "warning" | "error" | undefined }> = [];
  const pi = {
    registerTool: () => undefined,
    registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) => {
      commands.set(name, command);
    },
    on: () => undefined,
  } as unknown as ExtensionAPI;
  const createExtension = createSakuraExtension as unknown as (
    workspace: string,
    coordinator: TaskCoordinator,
    options: { persistThemeSettings(): Promise<void> },
  ) => ExtensionFactory;
  createExtension("/workspace", {} as TaskCoordinator, {
    persistThemeSettings: async () => { persistCalls += 1; },
  })(pi);

  const command = commands.get("theme");
  assert.ok(command);
  await command.handler("", {
    ui: {
      select: async () => "Rose Noir",
      setTheme: () => ({ success: false, error: "invalid theme" }),
      notify: (message: string, type?: "info" | "warning" | "error") => notifications.push({ message, type }),
    },
  } as unknown as ExtensionCommandContext);

  assert.equal(persistCalls, 0);
  assert.deepEqual(notifications, [{ message: "Failed to change theme: invalid theme", type: "error" }]);
});

test("theme command reports when an applied theme cannot be persisted", async () => {
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
  const notifications: Array<{ message: string; type: "info" | "warning" | "error" | undefined }> = [];
  const pi = {
    registerTool: () => undefined,
    registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) => {
      commands.set(name, command);
    },
    on: () => undefined,
  } as unknown as ExtensionAPI;
  const createExtension = createSakuraExtension as unknown as (
    workspace: string,
    coordinator: TaskCoordinator,
    options: { persistThemeSettings(): Promise<void> },
  ) => ExtensionFactory;
  createExtension("/workspace", {} as TaskCoordinator, {
    persistThemeSettings: async () => { throw new Error("settings are read-only"); },
  })(pi);

  const command = commands.get("theme");
  assert.ok(command);
  await command.handler("", {
    ui: {
      select: async () => "Celadon Zen",
      setTheme: () => ({ success: true }),
      notify: (message: string, type?: "info" | "warning" | "error") => notifications.push({ message, type }),
    },
  } as unknown as ExtensionCommandContext);

  assert.deepEqual(notifications, [
    { message: "Theme changed to Celadon Zen.", type: "info" },
    { message: "Theme changed for this session but could not be saved: settings are read-only", type: "error" },
  ]);
});

test("theme command renders the applied theme before persistence completes", async () => {
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
  const notifications: Array<{ message: string; type: "info" | "warning" | "error" | undefined }> = [];
  let releasePersistence!: () => void;
  const persistence = new Promise<void>((resolve) => { releasePersistence = resolve; });
  const pi = {
    registerTool: () => undefined,
    registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) => {
      commands.set(name, command);
    },
    on: () => undefined,
  } as unknown as ExtensionAPI;
  const createExtension = createSakuraExtension as unknown as (
    workspace: string,
    coordinator: TaskCoordinator,
    options: { persistThemeSettings(): Promise<void> },
  ) => ExtensionFactory;
  createExtension("/workspace", {} as TaskCoordinator, {
    persistThemeSettings: async () => persistence,
  })(pi);

  const command = commands.get("theme");
  assert.ok(command);
  const pending = command.handler("", {
    ui: {
      select: async () => "Neon Arcade",
      setTheme: () => ({ success: true }),
      notify: (message: string, type?: "info" | "warning" | "error") => notifications.push({ message, type }),
    },
  } as unknown as ExtensionCommandContext);

  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(notifications, [{ message: "Theme changed to Neon Arcade.", type: "info" }]);
  releasePersistence();
  await pending;
});

test("theme command rejects a selector response outside the Sakura theme list", async () => {
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
  let applied = false;
  let persisted = false;
  const notifications: Array<{ message: string; type: "info" | "warning" | "error" | undefined }> = [];
  const pi = {
    registerTool: () => undefined,
    registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) => {
      commands.set(name, command);
    },
    on: () => undefined,
  } as unknown as ExtensionAPI;
  const createExtension = createSakuraExtension as unknown as (
    workspace: string,
    coordinator: TaskCoordinator,
    options: { persistThemeSettings(): Promise<void> },
  ) => ExtensionFactory;
  createExtension("/workspace", {} as TaskCoordinator, {
    persistThemeSettings: async () => { persisted = true; },
  })(pi);

  const command = commands.get("theme");
  assert.ok(command);
  await command.handler("", {
    ui: {
      select: async () => "external-theme",
      setTheme: () => {
        applied = true;
        return { success: true };
      },
      notify: (message: string, type?: "info" | "warning" | "error") => notifications.push({ message, type }),
    },
  } as unknown as ExtensionCommandContext);

  assert.equal(applied, false);
  assert.equal(persisted, false);
  assert.deepEqual(notifications, [{
    message: "Theme selection is not a built-in Sakura theme.",
    type: "error",
  }]);
});
