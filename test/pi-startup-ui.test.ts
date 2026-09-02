import assert from "node:assert/strict";
import test from "node:test";

import type { Theme } from "@earendil-works/pi-coding-agent";

import { createSakuraStartupHeader } from "../src/pi/startup-ui.js";

const theme = {
  bold: (value: string) => `<bold>${value}</bold>`,
  fg: (_color: string, value: string) => `<fg>${value}</fg>`,
} as unknown as Theme;

test("renders Skills as a collapsed summary and expands the details on demand", () => {
  const header = createSakuraStartupHeader(["alpha", "beta", "gamma"], theme);

  const collapsed = header.render(120).join("\n");
  assert.match(collapsed, /Sakura/u);
  assert.match(collapsed, /Skills：3/u);
  assert.doesNotMatch(collapsed, /alpha|beta|gamma/u);

  header.setExpanded(true);
  const expanded = header.render(120).join("\n");
  assert.match(expanded, /alpha.*beta.*gamma/su);

  header.setExpanded(false);
  assert.doesNotMatch(header.render(120).join("\n"), /alpha|beta|gamma/u);
});
