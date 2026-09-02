import assert from "node:assert/strict";
import test from "node:test";

import { createDevelopmentBranchName } from "../src/sakura/features/git/branch.js";
import type { RequirementDraft } from "../src/sakura/workflow/types.js";

const draft = (items: RequirementDraft["items"]): RequirementDraft => ({
  summary: "confirmed task",
  source: "text",
  items,
  questions: [],
});

test("creates a readable feat branch from an ASCII feature title", () => {
  const name = createDevelopmentBranchName(draft([{
    id: "FEATURE-1",
    kind: "feature",
    title: "Add user login",
    scope: [],
    acceptanceCriteria: ["login works"],
  }]), 1);

  assert.equal(name, "sakura/feat/add-user-login");
});

test("uses the requirement ID and short hash when the title is Chinese", () => {
  const name = createDevelopmentBranchName(draft([{
    id: "FEATURE-1",
    kind: "feature",
    title: "增加用户登录",
    scope: [],
    acceptanceCriteria: ["登录成功"],
  }]), 1);

  assert.match(name, /^sakura\/feat\/feature-1-[0-9a-f]{6}$/u);
});

test("uses fix for only bugs and task for mixed requirements", () => {
  const bug = createDevelopmentBranchName(draft([{
    id: "BUG-1",
    kind: "bug",
    title: "Fix timeout",
    scope: [],
    acceptanceCriteria: ["request finishes"],
  }]), 1);
  const mixed = createDevelopmentBranchName(draft([
    { id: "BUG-1", kind: "bug", title: "Fix timeout", scope: [], acceptanceCriteria: ["ok"] },
    { id: "FEATURE-1", kind: "feature", title: "Add retry", scope: [], acceptanceCriteria: ["ok"] },
  ]), 2);

  assert.match(bug, /^sakura\/fix\//u);
  assert.match(mixed, /^sakura\/task\//u);
});

test("bounds the generated ref and rejects unsafe output", () => {
  const name = createDevelopmentBranchName(draft([{
    id: "FEATURE-1",
    kind: "feature",
    title: "a ".repeat(200),
    scope: [],
    acceptanceCriteria: ["ok"],
  }]), 1);

  assert.ok(name.length <= 120);
  assert.doesNotMatch(name, /\.\.|\s|\\|\.lock(?:\/|$)/u);
});
