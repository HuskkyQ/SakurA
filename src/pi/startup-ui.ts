import type { Theme } from "@earendil-works/pi-coding-agent";
import { Text, type Component } from "@earendil-works/pi-tui";

export function createSakuraStartupHeader(
  skillNames: readonly string[],
  theme: Theme,
): Component & { setExpanded(expanded: boolean): void } {
  return new SakuraStartupHeader(skillNames, theme);
}

class SakuraStartupHeader extends Text {
  private expanded = false;

  constructor(
    private readonly skillNames: readonly string[],
    private readonly theme: Theme,
  ) {
    super(renderSakuraStartupHeader(skillNames, false, theme), 1, 0);
  }

  setExpanded(expanded: boolean): void {
    this.expanded = expanded;
    this.setText(renderSakuraStartupHeader(this.skillNames, this.expanded, this.theme));
  }
}

export function renderSakuraStartupHeader(
  skillNames: readonly string[],
  expanded: boolean,
  theme: Theme,
): string {
  const names = normalizeSkillNames(skillNames);
  const title = theme.bold(theme.fg("accent", "Sakura"));
  if (!expanded) {
    const summary = names.length === 0
      ? "Skills：暂无"
      : `Skills：${names.length} 个已加载 · Ctrl+O 展开详情`;
    return `${title}\n${theme.fg("muted", summary)}`;
  }

  const details = names.length === 0
    ? "  （暂无 Skills）"
    : names.map((name) => `  • ${name}`).join("\n");
  return `${title}\n${theme.fg("muted", `Skills（${names.length}）：`)}\n${details}`;
}

function normalizeSkillNames(skillNames: readonly string[]): string[] {
  return [...new Set(skillNames
    .map((name) => name.replace(/[\r\n]+/gu, " ").trim())
    .filter((name) => name.length > 0))].sort((left, right) => left.localeCompare(right));
}
