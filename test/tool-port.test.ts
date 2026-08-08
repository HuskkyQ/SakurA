import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createPiToolRegistry } from "../src/pi/tool-adapter.js";
import type {
  SakuraToolDefinition,
  SakuraToolExecutionContext,
  SakuraToolRegistry,
} from "../src/sakura/core/ports/tool.js";

class FakeToolRegistry implements SakuraToolRegistry {
  readonly definitions = new Map<string, SakuraToolDefinition<any, any>>();

  registerTool<TParameters, TDetails>(definition: SakuraToolDefinition<TParameters, TDetails>): void {
    this.definitions.set(definition.name, definition as SakuraToolDefinition<any, any>);
  }
}

function createContext(events: string[]): SakuraToolExecutionContext {
  return {
    ui: {
      hasUI: true,
      notify(message, level) {
        events.push(`${level}:${message}`);
      },
      async input(prompt) {
        events.push(`input:${prompt}`);
        return "confirmed";
      },
    },
    embeddings: {
      async resolve() {
        events.push("embedding:resolve");
        return {
          model: "fake/embedding",
          async embed(texts) {
            events.push(`embedding:embed:${texts.length}`);
            return texts.map(() => [1, 0]);
          },
        };
      },
    },
  };
}

test("Sakura tools can register and execute without a Pi host", async () => {
  const registry = new FakeToolRegistry();
  const events: string[] = [];

  registry.registerTool({
    name: "port_probe",
    label: "Port Probe",
    description: "Exercise the host-neutral Sakura tool contract.",
    parameters: { type: "object" },
    async execute({ toolCallId, context }) {
      context.ui.notify(`call=${toolCallId}`, "info");
      const embedding = await context.embeddings.resolve();
      const vectors = embedding === undefined ? [] : await embedding.embed(["sakura"]);
      return {
        content: [{ type: "text", text: `vectors=${vectors.length}` }],
        details: { toolCallId, vectors },
      };
    },
  });

  const definition = registry.definitions.get("port_probe");
  assert.ok(definition);
  const result = await definition.execute({
    toolCallId: "call-1",
    params: {},
    context: createContext(events),
  });

  assert.deepEqual(result.details, { toolCallId: "call-1", vectors: [[1, 0]] });
  assert.equal(result.content[0]?.type, "text");
  assert.equal(result.content[0]?.type === "text" ? result.content[0].text : "", "vectors=1");
  assert.deepEqual(events, [
    "info:call=call-1",
    "embedding:resolve",
    "embedding:embed:1",
  ]);
});

test("Pi adapter converts ExtensionContext into Sakura ports", async () => {
  const registered: Array<Record<string, any>> = [];
  const pi = {
    registerTool(tool: Record<string, any>) {
      registered.push(tool);
    },
  } as unknown as ExtensionAPI;
  const events: string[] = [];
  const registry = createPiToolRegistry(pi, {
    resolveEmbeddings: async () => ({
      model: "fake/embedding",
      async embed(texts: readonly string[]) {
        events.push(`embedding:${texts.length}`);
        return texts.map(() => [1, 0]);
      },
    }),
  });

  registry.registerTool({
    name: "adapter_probe",
    label: "Adapter Probe",
    description: "Verify the Pi adapter boundary.",
    parameters: { type: "object" },
    async execute({ context }) {
      context.ui.notify(`ui=${context.ui.hasUI}`, "info");
      const embedding = await context.embeddings.resolve();
      const vectors = embedding === undefined ? [] : await embedding.embed(["adapter"]);
      return {
        content: [{ type: "text", text: `vectors=${vectors.length}` }],
        details: { vectors },
      };
    },
  });

  assert.equal(registered.length, 1);
  assert.equal(registered[0]?.name, "adapter_probe");
  const context = {
    hasUI: true,
    ui: {
      notify(message: string, level: "info" | "warning" | "error") {
        events.push(`${level}:${message}`);
      },
      async input() {
        return "input";
      },
    },
  } as unknown as ExtensionContext;

  const result = await registered[0]!.execute("call-2", {}, undefined, undefined, context);
  assert.equal(result.content[0]?.text, "vectors=1");
  assert.deepEqual(events, ["info:ui=true", "embedding:1"]);
});
