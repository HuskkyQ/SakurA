import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  PI_BUILTIN_COMMANDS,
  PI_COMMAND_REGISTRY,
  unresolvedPiBuiltinCommands,
} from "../src/sakura/tui/host/pi-command-registry.js";

test("registry contains every built-in command discovered from the pinned Pi version", async () => {
  const source = await readFile(fileURLToPath(new URL(
    "../node_modules/@earendil-works/pi-coding-agent/dist/core/slash-commands.js",
    import.meta.url,
  )), "utf8");
  const discovered = [...source.matchAll(/\{ name: "([^"]+)"/gu)].map((match) => match[1]!);

  assert.deepEqual(unresolvedPiBuiltinCommands([...discovered, "!", "!!"], PI_COMMAND_REGISTRY), []);
  assert.deepEqual(unresolvedPiBuiltinCommands(PI_BUILTIN_COMMANDS, PI_COMMAND_REGISTRY), []);
});

test("each slash palette entry is generated from the command registry", async () => {
  const { piBuiltinSlashSuggestions } = await import("../src/sakura/tui/host/pi-command-registry.js");
  const suggestions = piBuiltinSlashSuggestions();

  assert.equal(suggestions.some((suggestion) => suggestion.command === "/model"), true);
  assert.equal(suggestions.some((suggestion) => suggestion.command === "/quit"), true);
  assert.equal(suggestions.some((suggestion) => suggestion.command === "/!"), false);
  assert.equal(suggestions.length, PI_BUILTIN_COMMANDS.filter((name) => name !== "!" && name !== "!!").length);
});
