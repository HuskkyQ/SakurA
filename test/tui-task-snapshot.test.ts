import assert from "node:assert/strict";
import test from "node:test";

import { readTaskSnapshot } from "../src/sakura/tui/host/task-snapshot.js";

test("projects existing TaskCoordinator state into display-only task data", () => {
  const snapshot = readTaskSnapshot({
    snapshot: {
      stage: "implementing",
      changedFiles: ["src/login.ts", "test/login.test.ts"],
      plan: {
        items: [{ title: "实现登录修复", status: "in_progress" }],
      },
      quality: { review: { status: "findings" } },
    },
  });

  assert.deepEqual(snapshot, {
    stage: "implementing",
    activeStep: "实现登录修复",
    review: "findings",
    changedFileCount: 2,
  });
});
