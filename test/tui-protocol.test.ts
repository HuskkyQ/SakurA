import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_PROTOCOL_FRAME_BYTES,
  JsonlDecoder,
  decodeFrame,
  encodeFrame,
} from "../src/sakura/tui/protocol/jsonl.js";

test("round-trips a frontend_ready frame", () => {
  const decoder = new JsonlDecoder();

  assert.deepEqual(
    decoder.push('{"protocol":1,"type":"frontend_ready","uiVersion":"0.1.0","terminalCapabilities":{}}\n'),
    [{ protocol: 1, type: "frontend_ready", uiVersion: "0.1.0", terminalCapabilities: {} }],
  );
});

test("buffers partial frames until their newline arrives", () => {
  const decoder = new JsonlDecoder();

  assert.deepEqual(decoder.push('{"protocol":1,"type":"shutdown","requestId":"quit"'), []);
  assert.deepEqual(decoder.push("}\n"), [{ protocol: 1, type: "shutdown", requestId: "quit" }]);
});

test("accepts a raw command frame and rejects its legacy split shape", () => {
  assert.deepEqual(decodeFrame('{"protocol":1,"type":"command","requestId":"command-1","text":"/new"}\n'), {
    protocol: 1,
    type: "command",
    requestId: "command-1",
    text: "/new",
  });
  assert.throws(
    () => decodeFrame('{"protocol":1,"type":"command","requestId":"command-1","name":"new","args":""}\n'),
    /Invalid Sakura TUI protocol frame/u,
  );
});

test("round-trips a shortcut frame without allowing arbitrary actions", () => {
  assert.deepEqual(decodeFrame('{"protocol":1,"type":"shortcut","requestId":"shortcut-1","action":"cycle_model_forward"}\n'), {
    protocol: 1,
    type: "shortcut",
    requestId: "shortcut-1",
    action: "cycle_model_forward",
  });
  assert.throws(
    () => decodeFrame('{"protocol":1,"type":"shortcut","requestId":"shortcut-1","action":"run_bash"}\n'),
    /Invalid Sakura TUI protocol frame/u,
  );
});

test("rejects log text, protocol drift, and a frame over one MiB", () => {
  assert.throws(() => decodeFrame("debug line\n"), /Invalid Sakura TUI protocol frame/u);
  assert.throws(() => decodeFrame('{"protocol":2,"type":"frontend_ready"}\n'), /Invalid Sakura TUI protocol frame/u);
  assert.throws(
    () => encodeFrame({
      protocol: 1,
      type: "diagnostic",
      level: "error",
      message: "x".repeat(MAX_PROTOCOL_FRAME_BYTES),
    }),
    /too large/u,
  );
});
