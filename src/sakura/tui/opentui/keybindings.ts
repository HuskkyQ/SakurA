import { readFileSync } from "node:fs";
import { join } from "node:path";

import { resolveSakuraAgentDir } from "../../runtime/config.js";

export const SAKURA_KEYBINDING_ACTIONS = [
  "app.interrupt",
  "app.clear",
  "app.exit",
  "app.thinking.cycle",
  "app.model.cycleForward",
  "app.model.cycleBackward",
  "app.model.select",
  "app.tools.expand",
  "app.thinking.toggle",
  "app.message.copy",
  "app.message.followUp",
  "app.message.dequeue",
  "app.clipboard.pasteImage",
  "app.session.tree",
] as const;

export type SakuraKeybindingAction = (typeof SAKURA_KEYBINDING_ACTIONS)[number];

export interface SakuraKeyEvent {
  name: string;
  ctrl?: boolean;
  shift?: boolean;
  meta?: boolean;
  option?: boolean;
}

export interface SakuraKeybindings {
  getKeys(action: SakuraKeybindingAction): readonly string[];
  matches(key: SakuraKeyEvent, action: SakuraKeybindingAction): boolean;
  reload(): void;
}

export interface SakuraKeybindingsOptions {
  agentDir?: string;
  readFile?(path: string): string | undefined;
}

type KeybindingConfig = Partial<Record<SakuraKeybindingAction, string | readonly string[]>>;

interface ParsedKeySequence {
  name: string;
  ctrl: boolean;
  shift: boolean;
  meta: boolean;
  alt: boolean;
}

const DEFAULT_BINDINGS: Readonly<Record<SakuraKeybindingAction, readonly string[]>> = {
  "app.interrupt": ["escape"],
  "app.clear": ["ctrl+c"],
  "app.exit": ["ctrl+d"],
  "app.thinking.cycle": ["shift+tab"],
  "app.model.cycleForward": ["ctrl+p"],
  "app.model.cycleBackward": ["shift+ctrl+p"],
  "app.model.select": ["ctrl+l"],
  "app.tools.expand": ["ctrl+o"],
  "app.thinking.toggle": ["ctrl+t"],
  "app.message.copy": ["ctrl+x"],
  "app.message.followUp": ["alt+enter"],
  "app.message.dequeue": ["alt+up"],
  "app.clipboard.pasteImage": ["ctrl+v"],
  // Pi leaves this action unbound. Sakura exposes its session drawer with a
  // stable default while still honoring an explicit Pi-compatible override.
  "app.session.tree": ["ctrl+g"],
};

const ACTION_SET = new Set<string>(SAKURA_KEYBINDING_ACTIONS);

export function createSakuraKeybindings(options: SakuraKeybindingsOptions = {}): SakuraKeybindings {
  const agentDir = options.agentDir ?? resolveSakuraAgentDir();
  const readFile = options.readFile ?? readKeybindingsFile;
  let bindings = loadBindings(join(agentDir, "keybindings.json"), readFile);

  return {
    getKeys: (action) => bindings[action],
    matches: (key, action) => bindings[action].some((value) => matchesSequence(key, value)),
    reload: () => {
      bindings = loadBindings(join(agentDir, "keybindings.json"), readFile);
    },
  };
}

function loadBindings(path: string, readFile: (path: string) => string | undefined): Record<SakuraKeybindingAction, string[]> {
  const bindings = Object.fromEntries(
    SAKURA_KEYBINDING_ACTIONS.map((action) => [action, [...DEFAULT_BINDINGS[action]]]),
  ) as Record<SakuraKeybindingAction, string[]>;
  const raw = readFile(path);
  if (raw === undefined) return bindings;

  let config: unknown;
  try {
    config = JSON.parse(raw);
  } catch {
    return bindings;
  }
  if (!isRecord(config)) return bindings;

  for (const [action, value] of Object.entries(config)) {
    if (!ACTION_SET.has(action)) continue;
    const sequences = parseBindingValue(value);
    if (sequences === undefined) continue;
    bindings[action as SakuraKeybindingAction] = sequences;
  }
  return bindings;
}

function parseBindingValue(value: unknown): string[] | undefined {
  const candidates = typeof value === "string"
    ? [value]
    : Array.isArray(value) && value.every((entry) => typeof entry === "string")
      ? value
      : undefined;
  if (candidates === undefined) return undefined;
  const sequences = candidates.filter((candidate) => parseKeySequence(candidate) !== undefined);
  return sequences.length === candidates.length ? sequences : undefined;
}

function matchesSequence(key: SakuraKeyEvent, value: string): boolean {
  const sequence = parseKeySequence(value);
  if (sequence === undefined || normalizeKeyName(key.name) !== sequence.name) return false;
  if (Boolean(key.ctrl) !== sequence.ctrl || Boolean(key.shift) !== sequence.shift) return false;
  if (sequence.alt) {
    return Boolean(key.option || key.meta);
  }
  return Boolean(key.meta) === sequence.meta && !key.option;
}

function parseKeySequence(value: string): ParsedKeySequence | undefined {
  const tokens = value.toLowerCase().split("+").map((token) => token.trim()).filter(Boolean);
  if (tokens.length === 0) return undefined;
  let ctrl = false;
  let shift = false;
  let meta = false;
  let alt = false;
  let key: string | undefined;

  for (const token of tokens) {
    if (token === "ctrl" || token === "control") {
      if (ctrl) return undefined;
      ctrl = true;
    } else if (token === "shift") {
      if (shift) return undefined;
      shift = true;
    } else if (token === "meta" || token === "cmd" || token === "command") {
      if (meta) return undefined;
      meta = true;
    } else if (token === "alt" || token === "option") {
      if (alt) return undefined;
      alt = true;
    } else if (key === undefined) {
      key = normalizeKeyName(token);
    } else {
      return undefined;
    }
  }

  return key === undefined ? undefined : { name: key, ctrl, shift, meta, alt };
}

function normalizeKeyName(value: string): string {
  const key = value.trim().toLowerCase();
  if (key === "esc") return "escape";
  if (key === "return" || key === "kpenter" || key === "linefeed") return "enter";
  return key;
}

function readKeybindingsFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
