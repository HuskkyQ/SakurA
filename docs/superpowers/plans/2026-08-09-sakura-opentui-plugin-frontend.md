# Sakura OpenTUI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a selectable Bun/OpenTUI Sakura frontend that preserves Pi's Agent Loop and Pi TUI compatibility, then incrementally reaches Pi built-in interaction parity on macOS and Linux.

**Architecture:** Keep `src/pi/` as the Pi SDK and current Pi TUI adapter. Add `src/sakura/tui/` with a Node Runtime Host, a Bun-only OpenTUI frontend, and a transport-neutral JSON Lines protocol. The OpenTUI process exclusively owns the terminal; the Node Host exclusively owns `createSakuraRuntime()`, `AgentSession`, extensions, and all side effects.

**Tech Stack:** TypeScript 5.9, Node.js 22.19+, Bun `>=1.3.14 <2`, `@opentui/core@0.5.1`, Pi Coding Agent 0.84.1, TypeBox, `node:test`, OpenTUI test renderer, GitHub Actions macOS/Linux matrix.

---

## Execution rules

- This is a four-phase program. Do not begin a later phase until all checks in its preceding phase pass.
- Preserve the existing dirty worktree. Never stage, revert, format, or amend files outside the task's explicit file list.
- The user requires separate approval for every commit and push. At each commit checkpoint, show `git diff --check` and the scoped diff, then wait for approval before running `git add` or `git commit`.
- Do not use Pi `InteractiveMode` on the Sakura OpenTUI path. It owns a renderer and terminal state, which would conflict with OpenTUI.
- Keep existing Pi TUI behavior unchanged. `sakura --tui pi` must still use the current implementation and must not require Bun.
- Run the listed focused test before its implementation, then run it again after implementation. Keep `pnpm check` clean after every phase.

## File map

| Path | Responsibility |
| --- | --- |
| `src/sakura/tui/preference.ts` | Read/write Sakura-owned `tui.json`; no Pi settings mutation. |
| `src/sakura/tui/bun.ts` | Detect supported Bun and launch the Bun frontend from Node. |
| `src/sakura/tui/protocol/schema.ts` | Versioned serializable command/event schemas and frame-size limit. |
| `src/sakura/tui/protocol/jsonl.ts` | Newline framing, validation, parsing, bounded writes and diagnostics. |
| `src/pi/tui-host.ts` | Pi-specific Node child-process entry that owns the Sakura Runtime. |
| `src/sakura/tui/host/host.ts` | Handshake, session subscriptions, command dispatch and ordered shutdown. |
| `src/sakura/tui/host/ui-bridge.ts` | Pi `ExtensionUIContext` to `ui_request` / `ui_response` bridge. |
| `src/sakura/tui/host/command-controller.ts` | Pi built-in command orchestration without importing `InteractiveMode`. |
| `src/sakura/tui/opentui/main.ts` | Bun frontend entry and renderer lifecycle. |
| `src/sakura/tui/opentui/client.ts` | Spawn Node Host with pipes and expose protocol client events. |
| `src/sakura/tui/opentui/state.ts` | Pure transcript/workspace reducer. |
| `src/sakura/tui/opentui/app.ts` | Root OpenTUI app composition and global keyboard routing. |
| `src/sakura/tui/opentui/components/*.ts` | Composer, transcript, tool card, dialogs, drawers, Diff and task strip. |
| `src/pi/cli.ts` | Parse frontend/session flags and dispatch Pi vs Sakura TUI. |
| `src/pi/register-commands.ts` | Add `/tui`; make `/theme` explain the Pi-only boundary in Sakura TUI. |
| `package.json`, `pnpm-lock.yaml` | Pin OpenTUI, add TUI tests, package assets and supported Bun metadata. |
| `README.md` | Installation, Bun requirement, frontend selection, platform support and recovery commands. |

## Phase P0 — selectable frontend and safe process bridge

### Task 1: Add Sakura-owned frontend preference

**Files:**
- Create: `src/sakura/tui/preference.ts`
- Create: `test/tui-preference.test.ts`
- Modify: `src/sakura/runtime/config.ts`

- [ ] **Step 1: Write failing preference tests.**

```ts
test("uses Sakura TUI when tui.json is absent", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "sakura-tui-pref-"));
  try {
    assert.equal(await readSakuraFrontendPreference(agentDir), "sakura");
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("persists only pi or sakura with private permissions", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "sakura-tui-pref-"));
  try {
    await writeSakuraFrontendPreference(agentDir, "pi");
    assert.equal(await readSakuraFrontendPreference(agentDir), "pi");
    assert.deepEqual(JSON.parse(await readFile(join(agentDir, "tui.json"), "utf8")), {
      version: 1,
      frontend: "pi",
    });
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run the focused test and confirm it fails because the module is absent.**

Run: `node --import tsx --test test/tui-preference.test.ts`
Expected: `ERR_MODULE_NOT_FOUND` for `src/sakura/tui/preference.ts`.

- [ ] **Step 3: Implement a narrow, atomic preference store.**

```ts
export type SakuraFrontend = "pi" | "sakura";

const TUI_FILE = "tui.json";
const DEFAULT_FRONTEND: SakuraFrontend = "sakura";

export async function readSakuraFrontendPreference(agentDir: string): Promise<SakuraFrontend> {
  try {
    const value = JSON.parse(await readFile(join(agentDir, TUI_FILE), "utf8")) as unknown;
    return isFrontendPreference(value) ? value.frontend : DEFAULT_FRONTEND;
  } catch (error: unknown) {
    if (isErrno(error, "ENOENT") || error instanceof SyntaxError) return DEFAULT_FRONTEND;
    throw error;
  }
}

export async function writeSakuraFrontendPreference(agentDir: string, frontend: SakuraFrontend): Promise<void> {
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  const target = join(agentDir, TUI_FILE);
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ version: 1, frontend }, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, target);
  await chmod(target, 0o600).catch(() => undefined);
}
```

`isFrontendPreference()` must accept exactly `{ version: 1, frontend: "pi" | "sakura" }`; malformed or unknown values must fall back to `"sakura"` rather than being copied into Pi `settings.json`.

- [ ] **Step 4: Keep initialization one-way.**

Do not add `tui.json` to `SAKURA_CONFIG_FILES`; add a test assertion that `initializeSakuraAgentDir()` neither reads nor writes a Pi `tui.json`.

- [ ] **Step 5: Re-run focused tests and type check.**

Run: `node --import tsx --test test/tui-preference.test.ts test/runtime-config.test.ts && pnpm check`
Expected: all passing.

### Task 2: Parse frontend flags and persist `/tui` without changing the current Pi path

**Files:**
- Modify: `src/pi/cli.ts`
- Modify: `src/pi/runtime.ts`
- Modify: `src/pi/register-commands.ts`
- Modify: `src/pi/types.ts`
- Create: `test/tui-cli.test.ts`
- Modify: `test/cli.test.ts`

- [ ] **Step 1: Write failing parser and command tests.**

```ts
test("parses a frontend flag in either position", () => {
  assert.deepEqual(parseSakuraCliArgs(["--tui", "pi", "--continue"]), {
    frontend: "pi",
    session: { mode: "continue" },
  });
  assert.deepEqual(parseSakuraCliArgs(["--session", "abc", "--tui", "sakura"]), {
    frontend: "sakura",
    session: { mode: "session", id: "abc" },
  });
});

test("rejects duplicate frontend flags and unknown frontend values", () => {
  assert.equal(parseSakuraCliArgs(["--tui", "pi", "--tui", "sakura"]), undefined);
  assert.equal(parseSakuraCliArgs(["--tui", "other"]), undefined);
});

test("/tui saves preference and tells the user to restart", async () => {
  await command.handler("pi", context);
  assert.equal(await readSakuraFrontendPreference(agentDir), "pi");
  assert.match(notifications.at(-1)?.message ?? "", /重启 Sakura 后生效/u);
});
```

- [ ] **Step 2: Run the focused tests and confirm the new exports/command do not exist.**

Run: `node --import tsx --test test/tui-cli.test.ts test/cli.test.ts`
Expected: import or assertion failure for `parseSakuraCliArgs` and `/tui`.

- [ ] **Step 3: Replace exact-argument parsing with a normalized selection object.**

```ts
export interface SakuraCliSelection {
  frontend: SakuraFrontend | undefined;
  session: SakuraSessionSelection;
}

export function parseSakuraCliArgs(args: string[]): SakuraCliSelection | undefined {
  let frontend: SakuraFrontend | undefined;
  let session: SakuraSessionSelection | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--tui" && frontend === undefined) {
      const value = args[++index];
      if (value !== "pi" && value !== "sakura") return undefined;
      frontend = value;
      continue;
    }
    if (arg === "--continue" && session === undefined) {
      session = { mode: "continue" };
      continue;
    }
    if (arg === "--session" && session === undefined && isSessionId(args[index + 1])) {
      session = { mode: "session", id: args[++index]! };
      continue;
    }
    return undefined;
  }
  return { frontend, session: session ?? { mode: "new" } };
}
```

Keep `parseSakuraSessionArgs()` as a compatibility wrapper around the new parser until all existing callers use `parseSakuraCliArgs()`.

- [ ] **Step 4: Register the frontend command through Sakura's inline extension.**

```ts
pi.registerCommand("tui", {
  description: "Choose the Sakura or Pi terminal frontend for the next launch",
  handler: async (args, ctx) => {
    const frontend = args.trim();
    if (frontend !== "pi" && frontend !== "sakura") {
      ctx.ui.notify("用法：/tui pi 或 /tui sakura", "error");
      return;
    }
    await context.options.tuiPreference!.write(frontend);
    ctx.ui.notify(`已保存 ${frontend} 前端偏好，重启 Sakura 后生效。`, "info");
  },
});
```

Inject this port from `createSakuraRuntime()`; do not allow the extension to import filesystem paths itself. In the Sakura TUI UI bridge, make `custom()` notify that Pi themes/custom components require `sakura --tui pi`, then resolve `undefined` so `/theme` exits safely.

- [ ] **Step 5: Re-run tests.**

Run: `node --import tsx --test test/tui-cli.test.ts test/cli.test.ts test/theme.test.ts && pnpm check`
Expected: parser, `/tui`, old session flags and Pi theme tests pass.

### Task 3: Add Bun preflight and a testable launcher boundary

**Files:**
- Create: `src/sakura/tui/bun.ts`
- Modify: `src/pi/cli.ts`
- Create: `test/tui-bun.test.ts`
- Modify: `package.json`
- Modify: `pnpm-lock.yaml`

- [ ] **Step 1: Write failing Bun detection/launch tests.**

```ts
test("rejects a missing Bun executable with a Pi fallback command", async () => {
  await assert.rejects(
    ensureSupportedBun({ execFile: missingExecutable }),
    /Sakura TUI 需要 Bun.*sakura --tui pi/us,
  );
});

test("accepts Bun 1.3.14 and rejects Bun 1.3.13", async () => {
  assert.equal(await ensureSupportedBun({ execFile: version("1.3.14") }), "bun");
  await assert.rejects(ensureSupportedBun({ execFile: version("1.3.13") }), />=1\.3\.14/u);
});

test("passes Node's executable and raw session flags to the Bun child", async () => {
  await launchSakuraOpenTui({ bunPath: "bun", nodePath: "/node", args: ["--continue"] }, fakeSpawn);
  assert.deepEqual(fakeSpawn.calls[0]?.args, ["bun", expectFrontendEntry, "--continue"]);
});
```

- [ ] **Step 2: Run the test and confirm the Bun module is absent.**

Run: `node --import tsx --test test/tui-bun.test.ts`
Expected: `ERR_MODULE_NOT_FOUND`.

- [ ] **Step 3: Implement version parsing and process launch without a shell.**

```ts
export const SUPPORTED_BUN_RANGE = ">=1.3.14 <2";

export function isSupportedBunVersion(value: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/u.exec(value.trim());
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major === 1 && (minor! > 3 || (minor === 3 && patch! >= 14));
}

export async function launchSakuraOpenTui(options: LaunchOptions): Promise<number> {
  const child = spawn(options.bunPath, [options.frontendEntry, ...options.args], {
    stdio: "inherit",
    shell: false,
    env: { ...process.env, SAKURA_NODE_EXECUTABLE: options.nodePath },
  });
  return await waitForExit(child);
}
```

Reject Windows before spawning Bun. Preserve the startup flag order in the child process. `--version` and `updatepi` remain Node-only fast paths and never invoke Bun.

- [ ] **Step 4: Pin the renderer dependency and test command.**

Run: `pnpm add @opentui/core@0.5.1`
Then add:

```json
"test:tui": "bun test test/tui/*.test.ts",
"test:all": "pnpm test && pnpm test:tui"
```

Do not bundle or auto-download Bun. Document the explicit external requirement later in Task 16.

- [ ] **Step 5: Run P0 launcher checks.**

Run: `node --import tsx --test test/tui-bun.test.ts test/tui-cli.test.ts && pnpm check`
Expected: all passing; current standalone `sakura --version` behavior stays unchanged, and the explicit Pi dispatch is covered by the injected launcher hook.

### Task 4: Define the versioned JSON Lines protocol before creating either process

**Files:**
- Create: `src/sakura/tui/protocol/schema.ts`
- Create: `src/sakura/tui/protocol/jsonl.ts`
- Create: `test/tui-protocol.test.ts`

- [ ] **Step 1: Write failing protocol tests.**

```ts
test("round-trips a frontend_ready frame", () => {
  const decoder = new JsonlDecoder();
  assert.deepEqual(
    decoder.push('{"protocol":1,"type":"frontend_ready","uiVersion":"0.1.0","terminalCapabilities":{}}\n'),
    [{ protocol: 1, type: "frontend_ready", uiVersion: "0.1.0", terminalCapabilities: {} }],
  );
});

test("rejects log text, protocol version drift, and a frame over one MiB", () => {
  assert.throws(() => decodeFrame("debug line\n"), /Invalid Sakura TUI protocol frame/u);
  assert.throws(() => decodeFrame('{"protocol":2,"type":"frontend_ready"}\n'), /protocol/u);
  assert.throws(() => encodeFrame({ protocol: 1, type: "diagnostic", message: "x".repeat(MAX_PROTOCOL_FRAME_BYTES) }), /too large/u);
});
```

- [ ] **Step 2: Run the focused test and confirm missing modules fail.**

Run: `node --import tsx --test test/tui-protocol.test.ts`
Expected: module-not-found failure.

- [ ] **Step 3: Implement serializable discriminated messages.**

```ts
export const PROTOCOL_VERSION = 1 as const;
export const MAX_PROTOCOL_FRAME_BYTES = 1024 * 1024;

export type FrontendCommand =
  | { protocol: 1; type: "frontend_ready"; uiVersion: string; terminalCapabilities: Record<string, boolean> }
  | { protocol: 1; type: "prompt"; requestId: string; text: string; images?: ImageAttachment[] }
  | { protocol: 1; type: "ui_response"; requestId: string; status: "ok" | "cancelled"; value?: string | boolean }
  | { protocol: 1; type: "shutdown"; requestId: string };

export type HostEvent =
  | { protocol: 1; type: "host_hello"; hostVersion: string; capabilities: string[] }
  | { protocol: 1; type: "runtime_ready"; session: SessionSnapshot; model?: ModelSnapshot }
  | { protocol: 1; type: "assistant_delta"; eventId: number; messageId: string; delta: string }
  | { protocol: 1; type: "ui_request"; requestId: string; kind: "select" | "confirm" | "input" | "editor"; title: string; payload: JsonValue }
  | { protocol: 1; type: "diagnostic"; level: "error" | "warning"; message: string };
```

Use TypeBox schemas for every union arm and a single `decodeFrame()` validation entry point. Keep message definitions free of `Error`, `Buffer`, functions, absolute session directories and API keys.

- [ ] **Step 4: Implement a bounded newline decoder.**

```ts
export class JsonlDecoder {
  #buffer = "";
  push(chunk: string): ProtocolMessage[] {
    this.#buffer += chunk;
    if (Buffer.byteLength(this.#buffer) > MAX_PROTOCOL_FRAME_BYTES * 2) throw new Error("Protocol buffer exceeded limit");
    const lines = this.#buffer.split("\n");
    this.#buffer = lines.pop() ?? "";
    return lines.filter(Boolean).map((line) => decodeFrame(`${line}\n`));
  }
}
```

All protocol write helpers must append exactly one newline and reject an over-limit value before writing.

- [ ] **Step 5: Re-run protocol tests and the type checker.**

Run: `node --import tsx --test test/tui-protocol.test.ts && pnpm check`
Expected: all passing.

### Task 5: Build the Node Runtime Host and Pi UI bridge

**Files:**
- Create: `src/sakura/tui/host/host.ts`
- Create: `src/pi/tui-host.ts`
- Create: `src/sakura/tui/host/ui-bridge.ts`
- Create: `test/tui-host.test.ts`
- Modify: `src/pi/runtime.ts`

- [ ] **Step 1: Write failing Host tests against an injected runtime port.**

```ts
test("does not create the runtime before frontend_ready", async () => {
  const harness = createHostHarness();
  await harness.host.start();
  assert.equal(harness.createRuntimeCalls, 0);
  await harness.frontend.send(frontendReady());
  assert.equal(harness.createRuntimeCalls, 1);
});

test("turns select into one request and resolves it once", async () => {
  const pending = harness.bridge.select("Choose", ["a", "b"]);
  const request = harness.frontend.takeEvent("ui_request");
  await harness.frontend.send({ protocol: 1, type: "ui_response", requestId: request.requestId, status: "ok", value: "b" });
  assert.equal(await pending, "b");
});

test("cancels pending dialogs and disposes runtime during shutdown", async () => {
  const pending = harness.bridge.input("Key");
  await harness.host.shutdown("test");
  assert.equal(await pending, undefined);
  assert.equal(harness.runtime.disposeCalls, 1);
});
```

- [ ] **Step 2: Run the focused test and confirm missing host modules fail.**

Run: `node --import tsx --test test/tui-host.test.ts`
Expected: module-not-found failure.

- [ ] **Step 3: Implement handshake and session ownership.**

```ts
export async function createSakuraTuiHost(options: HostOptions): Promise<SakuraTuiHost> {
  const peer = new JsonlPeer(options.input, options.output, options.diagnostics);
  peer.send({ protocol: 1, type: "host_hello", hostVersion: VERSION, capabilities: HOST_CAPABILITIES });
  const ready = await peer.once("frontend_ready");
  assertCompatibleProtocol(ready.protocol);

  const runtime = await options.createRuntime(options.selection);
  const bridge = createExtensionUiBridge(peer);
  await bindHostSession(runtime, bridge, peer);
  return new SakuraTuiHost(runtime, bridge, peer);
}
```

`bindHostSession()` must call `runtime.setBeforeSessionInvalidate()` to cancel dialogs, `runtime.setRebindSession()` to bind a new session after switch/fork/new, and `session.bindExtensions()` with the bridge, Host command actions, an error listener and a shutdown handler. Subscribe to session events immediately after each bind.

- [ ] **Step 4: Implement the complete bridge contract needed now.**

```ts
export function createExtensionUiBridge(peer: JsonlPeer): ExtensionUIContext {
  return {
    select: (title, options, opts) => peer.request("select", title, { options }, opts?.signal),
    confirm: async (title, message, opts) => (await peer.request("confirm", title, { message }, opts?.signal)) === true,
    input: (title, placeholder, opts) => peer.request("input", title, { placeholder }, opts?.signal),
    editor: (title, prefill) => peer.request("editor", title, { prefill }),
    notify: (message, type = "info") => peer.sendNotification(message, type),
    setStatus: (key, text) => peer.sendStatus(key, text),
    setWorkingMessage: (message) => peer.sendWorking({ message }),
    setWorkingVisible: (visible) => peer.sendWorking({ visible }),
    setWorkingIndicator: (indicator) => peer.sendWorking({ indicator }),
    custom: async () => { peer.sendNotification("此 Pi 自定义组件仅支持 sakura --tui pi。", "warning"); return undefined as never; },
    onTerminalInput: () => () => undefined,
    setHiddenThinkingLabel: () => undefined,
    setWidget: () => undefined,
    setFooter: () => undefined,
    setHeader: () => undefined,
    setTitle: (title) => peer.send({ protocol: 1, type: "terminal_title", title }),
    pasteToEditor: () => undefined,
    setEditorText: () => undefined,
    getEditorText: () => "",
    addAutocompleteProvider: () => undefined,
    setEditorComponent: () => undefined,
    getEditorComponent: () => undefined,
    get theme() { throw new Error("Pi Theme is unavailable in Sakura TUI"); },
    getAllThemes: () => [], getTheme: () => undefined, setTheme: () => ({ success: false, error: "Pi themes require sakura --tui pi" }),
    getToolsExpanded: () => false, setToolsExpanded: () => undefined,
  };
}
```

The implementation must replace the temporary no-op `setEditorText`, `getEditorText`, and tool-expanded state with Host-owned state before P1; no Sakura production feature may rely on the no-op version.

- [ ] **Step 5: Add the child entry and re-run Host tests.**

`pi/tui-host.ts` must parse only the validated session flags passed from Bun, route all `console.*` output to `stderr`, call `createSakuraTuiHost()`, and convert uncaught startup errors to a sanitized `diagnostic` before exit. Pi SDK imports stay in `src/pi/`; Sakura Host code remains SDK-independent. Run: `node --import tsx --test test/tui-host.test.ts && pnpm check`
Expected: all passing and no protocol message on stderr.

### Task 6: Create the minimal Bun/OpenTUI frontend and prove terminal cleanup

**Files:**
- Create: `src/sakura/tui/opentui/client.ts`
- Create: `src/sakura/tui/opentui/app.ts`
- Create: `src/sakura/tui/opentui/main.ts`
- Create: `test/tui/opentui-bootstrap.test.ts`
- Modify: `package.json`

- [ ] **Step 1: Write a failing OpenTUI bootstrap test using OpenTUI's in-memory renderer.**

```ts
import { createTestRenderer } from "@opentui/core/testing";

test("renders loading, ready, and host error states", async () => {
  const setup = await createTestRenderer({ width: 70, height: 16 });
  try {
    const app = createSakuraTuiApp({ renderer: setup.renderer, client: fakeClient() });
    await setup.waitForFrame((frame) => frame.includes("正在连接 Sakura Runtime"));
    fakeClient().emit(runtimeReady());
    await setup.waitForFrame((frame) => frame.includes("Sakura"));
    app.dispose();
  } finally {
    setup.renderer.destroy();
  }
});
```

- [ ] **Step 2: Run the Bun test and confirm it fails before app files exist.**

Run: `bun test test/tui/opentui-bootstrap.test.ts`
Expected: import failure.

- [ ] **Step 3: Implement a pipe-only client and one renderer owner.**

```ts
export async function runOpenTui(): Promise<number> {
  const renderer = await createCliRenderer({ exitOnCtrlC: false, screenMode: "alternate-screen" });
  try {
    const client = await SakuraRuntimeClient.spawn({
      nodePath: process.env.SAKURA_NODE_EXECUTABLE!,
      hostEntry: fileURLToPath(new URL("../../../pi/tui-host.js", import.meta.url)),
      args: Bun.argv.slice(2),
    });
    const app = createSakuraTuiApp({ renderer, client });
    return await app.waitForExit();
  } finally {
    renderer.destroy();
  }
}
```

Spawn the Host with `stdin: "pipe"`, `stdout: "pipe"`, `stderr: "pipe"`; do **not** allocate a PTY. Forward Host stderr to the OpenTUI diagnostics overlay only in development, and to sanitized stderr in normal mode.

- [ ] **Step 4: Make cleanup deterministic.**

On `/quit`, `Ctrl+D`, Bun signal, Host exit or frontend exception: stop input, send `shutdown` once, wait a bounded 5 seconds for `shutdown_complete`, kill only the Host if it remains alive, then call `renderer.destroy()` before exiting. Add a test asserting shutdown is sent exactly once.

- [ ] **Step 5: Re-run P0 frontend checks.**

Run: `bun test test/tui/opentui-bootstrap.test.ts && pnpm check && pnpm build`
Expected: renderer tests, TypeScript build and compiled `dist/sakura/tui/opentui/main.js` all succeed.

### Task 7: Finish P0 integration and package coverage

**Files:**
- Modify: `test/cli.test.ts`
- Modify: `scripts/package-smoke.mjs`
- Modify: `package.json`
- Modify: `README.md`
- Create: `test/tui-p0-integration.test.ts`

- [ ] **Step 1: Write an integration test that exercises the real JSONL handshake with a fake Host factory.**

```ts
test("Sakura frontend reaches runtime_ready without Pi InteractiveMode", async () => {
  const harness = await startInMemoryBridge();
  await harness.frontend.send(frontendReady());
  assert.equal(harness.host.createdInteractiveMode, false);
  assert.equal((await harness.frontend.nextEvent()).type, "runtime_ready");
});
```

- [ ] **Step 2: Extend package smoke assertions before implementation.**

Add assertions for `dist/pi/tui-host.js`, `dist/sakura/tui/opentui/main.js`, and the `@opentui/core` dependency in the packed `package.json`. Add a mock `bun` executable test so package smoke can verify the missing-Bun message without launching a real terminal.

- [ ] **Step 3: Implement only the packaging changes required by P0.**

Keep `files: ["bin", "dist", "themes", ".env.example"]`; `dist` already covers frontend code. Add the checked Bun range to `package.json` under a Sakura-specific metadata field:

```json
"sakura": { "bun": ">=1.3.14 <2", "opentui": "0.5.1" }
```

- [ ] **Step 4: Run the complete P0 gate.**

Run: `pnpm check && pnpm test && pnpm build && pnpm test:tui && pnpm test:package && git diff --check`
Expected: all commands pass. Manually verify `sakura --tui pi` starts the existing Pi TUI and `sakura --tui sakura` either opens the P0 loading screen or shows the explicit Bun/platform failure.

- [ ] **Step 5: Commit checkpoint after user approval only.**

Show: `git diff -- src/pi/cli.ts src/pi/runtime.ts src/pi/register-commands.ts src/sakura/tui package.json pnpm-lock.yaml test scripts/package-smoke.mjs README.md`
After explicit approval only: `git add -- <the reviewed P0 paths> && git commit -m "feat: add Sakura OpenTUI bridge foundation"`.

## Phase P1 — daily conversation experience

### Task 8: Map Pi session events to immutable transcript events

**Files:**
- Create: `src/sakura/tui/host/session-events.ts`
- Modify: `src/sakura/tui/host/host.ts`
- Create: `test/tui-session-events.test.ts`

- [ ] **Step 1: Write failing mapper tests for user, assistant, tool, queue and compaction events.**

```ts
test("maps an assistant stream and tool lifecycle without emitting raw Pi objects", () => {
  const mapper = createSessionEventMapper();
  expectEvents(mapper.onPiEvent(messageStart("assistant")), ["message_started"]);
  expectEvents(mapper.onPiEvent(messageUpdate("assistant", "Hello")), ["assistant_delta"]);
  expectEvents(mapper.onPiEvent(toolStart("read", "t1")), ["tool_start"]);
  expectEvents(mapper.onPiEvent(toolEnd("t1")), ["tool_end"]);
});
```

- [ ] **Step 2: Run the focused test and confirm it fails.**

Run: `node --import tsx --test test/tui-session-events.test.ts`
Expected: module-not-found failure.

- [ ] **Step 3: Implement a pure mapping layer.**

Each output must contain only session IDs, user-visible names, sanitized text, structured tool arguments/results and workspace-relative paths. Store `messageId`/`toolCallId` so OpenTUI can merge deltas without re-rendering the complete transcript.

```ts
case "message_update":
  return event.message.role === "assistant"
    ? [{ protocol: 1, type: "assistant_delta", eventId: next(), messageId, delta: textDelta(event.message) }]
    : [];
case "tool_execution_update":
  return [{ protocol: 1, type: "tool_update", eventId: next(), toolCallId: event.toolCallId, result: sanitizeToolResult(event.partialResult) }];
```

- [ ] **Step 4: Handle cancellation and queue semantics.**

Map `queue_update`, `compaction_start/end`, `auto_retry_start/end`, `agent_start/end/settled`, `thinking_level_changed` and `session_info_changed` explicitly. Never infer completion from a missing delta; always wait for Pi's final event.

- [ ] **Step 5: Re-run focused and existing session tests.**

Run: `node --import tsx --test test/tui-session-events.test.ts test/session-history.test.ts && pnpm check`
Expected: all passing.

### Task 9: Build the transcript, composer, status strip and collapsible tool cards

**Files:**
- Create: `src/sakura/tui/opentui/state.ts`
- Create: `src/sakura/tui/opentui/components/transcript.ts`
- Create: `src/sakura/tui/opentui/components/composer.ts`
- Create: `src/sakura/tui/opentui/components/tool-card.ts`
- Create: `src/sakura/tui/opentui/components/status-strip.ts`
- Modify: `src/sakura/tui/opentui/app.ts`
- Create: `test/tui/opentui-conversation.test.ts`

- [ ] **Step 1: Write failing reducer and rendering tests.**

```ts
test("keeps a streaming markdown message as one transcript entry", () => {
  let state = initialTuiState();
  state = reduceTuiEvent(state, assistantDelta("m1", "# Hello\n"));
  state = reduceTuiEvent(state, assistantDelta("m1", "world"));
  assert.equal(state.messages.find((message) => message.id === "m1")?.markdown, "# Hello\nworld");
});

test("tool cards are collapsed until Ctrl+O or their card action expands them", async () => {
  const setup = await renderToolCard({ expanded: false });
  assert.doesNotMatch(setup.captureCharFrame(), /long tool result/u);
  await setup.mockInput.pressCtrlO();
  await setup.waitForFrame((frame) => frame.includes("long tool result"));
});
```

- [ ] **Step 2: Run the Bun test and confirm it fails.**

Run: `bun test test/tui/opentui-conversation.test.ts`
Expected: import failure.

- [ ] **Step 3: Implement the reducer first, then render from it.**

```ts
export function reduceTuiEvent(state: SakuraTuiState, event: HostEvent): SakuraTuiState {
  if (event.type === "assistant_delta") return appendAssistantDelta(state, event.messageId, event.delta);
  if (event.type === "tool_start") return addTool(state, event);
  if (event.type === "tool_update" || event.type === "tool_end") return updateTool(state, event);
  if (event.type === "queue_changed") return { ...state, queue: event.items };
  return state;
}
```

Use `MarkdownRenderable` with `streaming: true` during deltas and set `streaming = false` on `message_final`. Use `TextareaRenderable` for the composer, with Pi-equivalent submit/newline/follow-up mappings loaded from Sakura's existing `keybindings.json` semantics.

- [ ] **Step 4: Implement key behavior and status.**

Map Escape to `abort` while streaming, `Alt+Enter` to `follow_up`, `Alt+Up` to dequeue, `Ctrl+O` to tool expansion, `Ctrl+T` to thinking visibility and `Ctrl+C` as a two-press clear/exit state machine. Render current task, queue count, model and working state in the compact strip rather than a permanent sidebar.

- [ ] **Step 5: Re-run renderer tests.**

Run: `bun test test/tui/opentui-conversation.test.ts && pnpm check`
Expected: all passing; no host import is present in OpenTUI component files.

### Task 10: Implement dialogs, slash-command palette and extension UI requests

**Files:**
- Create: `src/sakura/tui/opentui/components/dialogs.ts`
- Create: `src/sakura/tui/opentui/components/command-palette.ts`
- Modify: `src/sakura/tui/opentui/app.ts`
- Modify: `src/sakura/tui/host/ui-bridge.ts`
- Create: `test/tui/opentui-dialogs.test.ts`

- [ ] **Step 1: Write failing request-order and cancellation tests.**

```ts
test("renders one select dialog and then the queued confirmation", async () => {
  client.emit(uiRequest("r1", "select", "Model", { options: ["a", "b"] }));
  client.emit(uiRequest("r2", "confirm", "Delete", { message: "Continue?" }));
  await choose("b");
  assert.deepEqual(client.sent(), [uiResponse("r1", "ok", "b")]);
  await confirm(true);
  assert.deepEqual(client.sent().at(-1), uiResponse("r2", "ok", true));
});

test("Escape cancels a focused dialog exactly once", async () => {
  client.emit(uiRequest("r1", "input", "Name", {}));
  await setup.mockInput.pressEscape();
  assert.deepEqual(client.sent(), [uiResponse("r1", "cancelled")]);
});
```

- [ ] **Step 2: Run the test and confirm it fails.**

Run: `bun test test/tui/opentui-dialogs.test.ts`
Expected: import failure.

- [ ] **Step 3: Implement a first-class dialog queue.**

The queue stores `requestId`, kind, title and JSON payload. A dialog resolves only by Enter/select or explicit Escape; session replacement and Host `ui_cancelled` remove it without sending a duplicate response. Use OpenTUI `InputRenderable` for short inputs and `TextareaRenderable` for `editor` requests.

- [ ] **Step 4: Implement the palette and command routing.**

Build the palette from Host-provided command metadata. Submit a selected command as `{ type: "command", requestId, name, args }`; ordinary slash text that is a Sakura extension command remains a `prompt`, so Pi's extension runner executes it. Never parse or execute commands in the Bun process.

- [ ] **Step 5: Re-run dialogs and Host bridge tests.**

Run: `bun test test/tui/opentui-dialogs.test.ts && node --import tsx --test test/tui-host.test.ts && pnpm check`
Expected: all passing.

### Task 11: Complete P1 end-to-end conversation verification

**Files:**
- Create: `test/tui-p1-integration.test.ts`
- Modify: `scripts/package-smoke.mjs`

- [ ] **Step 1: Write a scripted bridge test.**

```ts
test("prompt -> assistant stream -> tool -> confirmation -> shutdown has ordered events", async () => {
  const harness = await startScriptedBridge();
  await harness.frontend.send(prompt("实现登录修复"));
  assert.deepEqual(await harness.frontend.typesUntil("message_final"), [
    "message_started", "assistant_delta", "tool_start", "tool_end", "message_final",
  ]);
  await harness.frontend.send({ protocol: 1, type: "shutdown", requestId: "quit" });
  assert.equal((await harness.frontend.nextEvent()).type, "shutdown_complete");
});
```

- [ ] **Step 2: Run the test and confirm a P1 assertion fails before final wiring.**

Run: `node --import tsx --test test/tui-p1-integration.test.ts`
Expected: failure until transcript/event wiring is complete.

- [ ] **Step 3: Wire the actual Host mapper to the actual OpenTUI client.**

Do not insert test-only protocol bypasses. The same `JsonlPeer` and `SakuraRuntimeClient` used in production must carry the scripted test stream.

- [ ] **Step 4: Add a package smoke path for both frontend entries.**

Keep existing alias/version assertions and assert that both compiled frontend entries are in the archive. Cover `--tui pi` dispatch without Bun through the injected launcher-hook unit test from Task 2. Do not run an interactive renderer from non-TTY package smoke; verify the Sakura OpenTUI entry file and the missing-Bun diagnostic through focused launcher tests instead.

- [ ] **Step 5: Run the P1 gate and request commit approval.**

Run: `pnpm check && pnpm test && pnpm build && pnpm test:tui && pnpm test:package && git diff --check`
Expected: all passing. After approval only: `git add -- <reviewed P1 paths> && git commit -m "feat: add Sakura OpenTUI conversation interface"`.

## Phase P2 — coding workspace and Sakura workflow views

### Task 12: Add the Host command controller for sessions, models and Pi built-ins

**Files:**
- Create: `src/sakura/tui/host/command-controller.ts`
- Create: `src/sakura/tui/host/pi-command-registry.ts`
- Modify: `src/sakura/tui/host/host.ts`
- Create: `test/tui-command-controller.test.ts`

- [ ] **Step 1: Write a failing command registry test.**

```ts
test("every Pi built-in command has one explicit owner", () => {
  assert.deepEqual(
    unresolvedPiBuiltinCommands(PI_BUILTIN_COMMANDS, PI_COMMAND_REGISTRY),
    [],
  );
});

test("/new and /fork use AgentSessionRuntime rather than InteractiveMode", async () => {
  await controller.execute("new", "");
  await controller.execute("fork", "entry-1");
  assert.equal(runtime.newSessionCalls, 1);
  assert.equal(runtime.forkCalls, 1);
});
```

- [ ] **Step 2: Run the test and confirm the registry/controller is absent.**

Run: `node --import tsx --test test/tui-command-controller.test.ts`
Expected: module-not-found failure.

- [ ] **Step 3: Create a complete Pi built-in inventory.**

`PI_BUILTIN_COMMANDS` must include: `settings`, `scoped-models`, `model`, `export`, `import`, `share`, `copy`, `name`, `session`, `changelog`, `hotkeys`, `fork`, `clone`, `tree`, `trust`, `login`, `logout`, `new`, `compact`, `reload`, `debug`, `arminsayshi`, `dementedelves`, `resume`, `quit`, and Bash `!`/`!!` handling. Each registry entry must declare `owner: "session" | "runtime" | "host-ui"` and a concrete handler name.

- [ ] **Step 4: Implement public-API command routing.**

```ts
export async function executeBuiltinCommand(input: BuiltinCommandInput): Promise<void> {
  const definition = PI_COMMAND_REGISTRY[input.name];
  if (!definition) return input.session.prompt(input.rawText, { streamingBehavior: input.session.isStreaming ? "steer" : undefined });
  await definition.handle({ runtime: input.runtime, session: input.session, ui: input.ui, args: input.args });
}
```

Use `runtime.newSession()`, `runtime.fork()`, `runtime.switchSession()`, `session.navigateTree()`, `session.setModel()`, `session.compact()`, `session.reload()` and `session.executeBash()` where appropriate. Use UI requests for selectors and confirmations. Do not import `InteractiveMode` or copy its components.

- [ ] **Step 5: Re-run command controller tests.**

Run: `node --import tsx --test test/tui-command-controller.test.ts test/tui-host.test.ts && pnpm check`
Expected: all passing.

### Task 13: Add session tree, Diff, image and Sakura task panels

**Files:**
- Create: `src/sakura/tui/opentui/components/session-drawer.ts`
- Create: `src/sakura/tui/opentui/components/diff-overlay.ts`
- Create: `src/sakura/tui/opentui/components/task-strip.ts`
- Create: `src/sakura/tui/opentui/components/image-attachment.ts`
- Modify: `src/sakura/tui/opentui/state.ts`
- Modify: `src/sakura/tui/opentui/app.ts`
- Create: `test/tui/opentui-workspace.test.ts`

- [ ] **Step 1: Write failing visual tests.**

```ts
test("opens a task strip without permanently reducing transcript width", async () => {
  const app = await renderWorkspace({ task: activeTask("Review 登录修复") });
  assert.match(app.frame(), /当前：Review 登录修复/u);
  await app.press("task-details");
  assert.match(app.frame(), /需求|计划|Review/u);
});

test("renders a split diff in an overlay", async () => {
  const app = await renderWorkspace({ diff: sampleDiff });
  await app.openDiff();
  assert.match(app.frame(), /const a = 2/u);
  assert.match(app.frame(), /const a = 1/u);
});
```

- [ ] **Step 2: Run the Bun test and confirm it fails.**

Run: `bun test test/tui/opentui-workspace.test.ts`
Expected: import failure.

- [ ] **Step 3: Implement the hybrid layout.**

Keep transcript as the full-width primary surface. Render a one-row task strip above it. Open session tree, task detail and Diff as focusable overlays/drawers. Use `DiffRenderable` with `view: "split"`, `syncScroll: true` and line numbers; use unified view when terminal width is below the defined 100-column threshold.

- [ ] **Step 4: Implement images through explicit attachments.**

Store image attachments as `{ path: workspaceRelativePath, mimeType, width?, height? }`; the Host validates that every path is inside a temporary Sakura attachment directory or current workspace before passing it to `session.prompt()`. On clipboard-image failure, retain the text paste and notify the user; never send image bytes over JSONL.

- [ ] **Step 5: Re-run workspace tests.**

Run: `bun test test/tui/opentui-workspace.test.ts && pnpm check`
Expected: all passing; the task UI is visually supplemental, not a hard workflow gate.

### Task 14: Connect Sakura workflow state to the task strip without new gates

**Files:**
- Modify: `src/sakura/tui/host/host.ts`
- Create: `src/sakura/tui/host/task-snapshot.ts`
- Modify: `src/sakura/tui/opentui/state.ts`
- Create: `test/tui-task-snapshot.test.ts`

- [ ] **Step 1: Write a failing snapshot test.**

```ts
test("projects existing TaskCoordinator state into display-only task data", async () => {
  const snapshot = await readTaskSnapshot(coordinator);
  assert.deepEqual(snapshot, {
    stage: "implementing",
    activeStep: "实现登录修复",
    review: "pending",
    changedFileCount: 2,
  });
});
```

- [ ] **Step 2: Run the focused test and confirm it fails.**

Run: `node --import tsx --test test/tui-task-snapshot.test.ts`
Expected: module-not-found failure.

- [ ] **Step 3: Implement a display-only projection.**

```ts
export async function readTaskSnapshot(coordinator: TaskCoordinator): Promise<TaskSnapshot> {
  const state = await coordinator.getState();
  return {
    stage: state.stage,
    activeStep: state.plan?.steps.find((step) => step.status === "in_progress")?.title,
    review: state.quality?.review.status ?? "not_started",
    changedFileCount: state.changedFiles.length,
  };
}
```

Do not modify `TaskCoordinator`, request confirmation, block a tool or create a new gate. The strip only renders current state already maintained by Sakura.

- [ ] **Step 4: Publish updates only when state changes.**

Compare the serialized projection to the prior value and emit `task_snapshot` only when it changes. This avoids worktree scans or Skill scans during terminal paint.

- [ ] **Step 5: Run the P2 gate and request commit approval.**

Run: `pnpm check && pnpm test && pnpm build && pnpm test:tui && pnpm test:package && git diff --check`
Expected: all passing. After approval only: `git add -- <reviewed P2 paths> && git commit -m "feat: add Sakura OpenTUI coding workspace"`.

## Phase P3 — Pi built-in parity and release hardening

### Task 15: Enforce the command/keybinding parity registry and terminal lifecycle

**Files:**
- Modify: `src/sakura/tui/host/pi-command-registry.ts`
- Create: `src/sakura/tui/opentui/keybindings.ts`
- Modify: `src/sakura/tui/opentui/app.ts`
- Create: `test/tui-parity.test.ts`
- Create: `test/tui/opentui-keybindings.test.ts`

- [ ] **Step 1: Write failing coverage tests.**

```ts
test("registry contains every built-in command discovered from the pinned Pi version", () => {
  assert.deepEqual(PI_BUILTIN_COMMANDS.filter((name) => PI_COMMAND_REGISTRY[name] === undefined), []);
});

test("matches Pi's Escape, Ctrl+C and Ctrl+D observable behavior", async () => {
  const app = await renderConversation({ streaming: true });
  await app.pressEscape();
  const abort = app.client.sent().at(-1);
  assert.equal(abort?.type, "abort");
  assert.equal(typeof abort?.requestId, "string");
  await app.pressCtrlC();
  assert.equal(app.composerText(), "");
  await app.pressCtrlCWithin(500);
  assert.equal(app.exitRequested, true);
});
```

- [ ] **Step 2: Run parity tests and confirm the missing entries fail.**

Run: `node --import tsx --test test/tui-parity.test.ts && bun test test/tui/opentui-keybindings.test.ts`
Expected: incomplete registry/keybinding failure until handlers are complete.

- [ ] **Step 3: Implement one registry source of truth.**

Generate command palette metadata, slash help and tests from `PI_COMMAND_REGISTRY`; do not maintain separate lists. Load `keybindings.json` through a Sakura adapter that maps Pi action names to OpenTUI key sequences. The adapter must retain `Escape`, `Ctrl+C`, `Ctrl+D`, `Alt+Enter`, `Alt+Up`, `Ctrl+O`, `Ctrl+T`, `Ctrl+L`, `Ctrl+P`, `Shift+Tab`, session-tree and model-selection actions.

- [ ] **Step 4: Implement resilience paths.**

Add tests for Host protocol mismatch, Host crash, frontend crash, terminal resize, `SIGTERM`, `SIGHUP`, unsupported platform, missing Bun, unsupported `custom()` and recovery hint redaction. Assert that no crash path retries `write`, `edit`, `bash`, Git or network operations automatically.

- [ ] **Step 5: Re-run all parity tests.**

Run: `pnpm test && pnpm test:tui && pnpm check`
Expected: all passing.

### Task 16: Add macOS/Linux PTY verification, CI, package checks and documentation

**Files:**
- Create: `.github/workflows/tui.yml`
- Create: `scripts/tui-pty-smoke.mjs`
- Modify: `scripts/package-smoke.mjs`
- Modify: `README.md`
- Modify: `package.json`

- [ ] **Step 1: Write the PTY smoke script with explicit expected transcript markers.**

```js
const result = await runInPty(["node", bin, "--tui", "sakura"], {
  input: "\u0004",
  expect: ["Sakura", "To resume this session: sakura --session"],
});
assert.equal(result.exitCode, 0);
assert.doesNotMatch(result.output, /pi --session-dir|\/Users\//u);
```

Use BSD `script` syntax on macOS and util-linux `script -q -e -c` syntax on Linux. Reject unsupported platforms at the top of the script so it cannot produce a false pass on Windows.

- [ ] **Step 2: Add CI before claiming the two-platform support.**

```yaml
strategy:
  matrix:
    os: [macos-latest, ubuntu-latest]
steps:
  - uses: actions/checkout@v4
  - uses: actions/setup-node@v4
    with: { node-version: 22.20.1 }
  - uses: oven-sh/setup-bun@v2
    with: { bun-version: 1.3.14 }
  - run: corepack enable && pnpm install --frozen-lockfile
  - run: pnpm check && pnpm test && pnpm build && pnpm test:tui && pnpm test:package
  - run: node scripts/tui-pty-smoke.mjs
```

- [ ] **Step 3: Extend package smoke.**

Verify the packed archive contains both compiled frontend entries and that the normal `sakura --version` aliases remain usable. Validate Pi dispatch without Bun with the injected launcher-hook unit test, validate the missing-Bun message with launcher tests, and validate a supported Bun path in the PTY smoke. Do not require credentials or a live model call.

- [ ] **Step 4: Update README with exact user-facing operations.**

Document:

```text
pnpm add -g @huskky/sakurai
brew install oven-sh/bun/bun       # macOS example
curl -fsSL https://bun.sh/install | bash  # Linux example, user-reviewed before execution
sakura                             # persisted preference, Sakura TUI by default
sakura --tui pi                    # one-time Pi TUI
sakura --tui sakura --continue     # one-time Sakura TUI and resume
/tui pi                            # save Pi TUI for the next launch
```

State macOS/Linux support, `>=1.3.14 <2` Bun requirement, themes' Pi-only first-stage boundary, no silent fallback, and the safe recovery command after a Host crash.

- [ ] **Step 5: Run the release gate and request final commit approval.**

Run: `pnpm check && pnpm test && pnpm build && pnpm test:tui && pnpm test:package && node scripts/tui-pty-smoke.mjs && git diff --check`
Expected: all passing locally on the current supported platform; CI verifies the other platform. After approval only: `git add -- <reviewed P3 paths> && git commit -m "feat: complete Sakura OpenTUI parity and release checks"`.

## Final validation checklist

- [ ] `sakura` reads Sakura-owned `tui.json` and starts OpenTUI by default.
- [ ] `sakura --tui pi` is still the old Pi UI and never requires Bun.
- [ ] `sakura --tui sakura` uses one OpenTUI terminal owner and one Node Pi Runtime Host with piped JSONL.
- [ ] Host stdout carries only validated JSONL; logs/diagnostics go to stderr and contain no secrets or absolute local resume paths.
- [ ] No Sakura OpenTUI code imports Pi `InteractiveMode`; Pi Agent Loop remains the code that runs model/tool turns.
- [ ] Standard extension dialogs work, stale dialogs are cancelled, and Pi custom components clearly direct users to Pi TUI.
- [ ] P0, P1, P2 and P3 focused tests plus `pnpm check`, `pnpm test`, `pnpm build`, `pnpm test:tui`, `pnpm test:package`, PTY smoke and `git diff --check` pass.
- [ ] Git staging, commit, push and merge occur only after the user's separate approval.
