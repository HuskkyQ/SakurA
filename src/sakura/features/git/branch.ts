import { createHash } from "node:crypto";

import type { RequirementDraft, RequirementKind } from "../../workflow/types.js";

const TYPE_BY_KIND: Record<RequirementKind, "fix" | "feat" | "task"> = {
  bug: "fix",
  feature: "feat",
  nfr: "task",
};

export function createDevelopmentBranchName(draft: RequirementDraft, requirementRevision: number): string {
  const kinds = new Set(draft.items.map((item) => item.kind));
  const prefix = kinds.size === 1 ? TYPE_BY_KIND[draft.items[0]!.kind] : "task";
  const readable = toAsciiSlug(draft.items.map((item) => item.title).join(" "));
  const hash = createHash("sha256")
    .update(JSON.stringify({ requirementRevision, summary: draft.summary, items: draft.items }))
    .digest("hex")
    .slice(0, 6);
  const fallback = `${draft.items[0]!.id.toLowerCase()}-${hash}`;
  const slug = trimSlug(readable || fallback);
  const branch = `sakura/${prefix}/${slug}`;

  if (!/^sakura\/(?:fix|feat|task)\/[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(branch) || branch.length > 120) {
    throw new Error("Generated Sakura development branch name is unsafe");
  }

  return branch;
}

function toAsciiSlug(value: string): string {
  return trimSlug(value.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/gu, "-"));
}

function trimSlug(value: string): string {
  return value.slice(0, 76).replace(/^-+|-+$/gu, "");
}
