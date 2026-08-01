import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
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

  assert.deepEqual(notifications, [{
    message: "Theme changed for this session but could not be saved: settings are read-only",
    type: "error",
  }]);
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
