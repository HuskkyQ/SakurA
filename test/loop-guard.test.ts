import assert from "node:assert/strict";
import test from "node:test";

import { LoopGuard } from "../src/sakura/workflow/loop-guard.js";

test("LoopGuard allows turns up to the configured limit", () => {
  const guard = new LoopGuard({ maxTurns: 2, maxDurationMs: 10_000, now: () => 100 });

  guard.start();
  assert.equal(guard.beginTurn(), undefined);
  assert.equal(guard.beginTurn(), undefined);
  assert.equal(guard.beginTurn(), "maximum turns exceeded");
});

test("LoopGuard stops a run after the configured time budget", () => {
  let now = 100;
  const guard = new LoopGuard({ maxTurns: 10, maxDurationMs: 50, now: () => now });

  guard.start();
  now = 151;
  assert.equal(guard.beginTurn(), "maximum runtime exceeded");
});

test("LoopGuard rejects invalid limits", () => {
  assert.throws(() => new LoopGuard({ maxTurns: 0, maxDurationMs: 100 }), /maxTurns/u);
  assert.throws(() => new LoopGuard({ maxTurns: 1, maxDurationMs: 0 }), /maxDurationMs/u);
});
