import assert from "node:assert/strict";
import test from "node:test";

import { parseSakuraTuiHostArgs } from "../src/pi/tui-host.js";

test("accepts only validated session selectors from the Bun frontend", () => {
  assert.deepEqual(parseSakuraTuiHostArgs([]), { mode: "new" });
  assert.deepEqual(parseSakuraTuiHostArgs(["--continue"]), { mode: "continue" });
  assert.deepEqual(parseSakuraTuiHostArgs(["--session", "session-123"]), { mode: "session", id: "session-123" });
  assert.equal(parseSakuraTuiHostArgs(["--tui", "pi"]), undefined);
  assert.equal(parseSakuraTuiHostArgs(["--session", "../private"]), undefined);
});
