import {
  Container,
  SelectList,
  Spacer,
  Text,
  type SelectItem,
  type SelectListTheme,
} from "@earendil-works/pi-tui";
import {
  DynamicBorder,
  keyHint,
  rawKeyHint,
  type Theme,
} from "@earendil-works/pi-coding-agent";

export function buildThemeSelectorItems(
  themeNames: readonly string[],
  currentTheme: string | undefined,
  getTheme: (name: string) => Theme | undefined,
): SelectItem[] {
  return themeNames.map((name) => {
    const theme = getTheme(name);
    return {
      value: name,
      label: theme?.fg("accent", name) ?? name,
      ...(name === currentTheme ? { description: "(current)" } : {}),
    };
  });
}

function createSelectorTheme(theme: Theme): SelectListTheme {
  return {
    selectedPrefix: (text) => theme.fg("accent", text),
    selectedText: (text) => theme.bg("selectedBg", text),
    description: (text) => theme.fg("dim", text),
    scrollInfo: (text) => theme.fg("dim", text),
    noMatch: (text) => theme.fg("muted", text),
  };
}

export class SakuraThemeSelector extends Container {
  private readonly selectList: SelectList;

  constructor(
    theme: Theme,
    themeNames: readonly string[],
    currentTheme: string | undefined,
    getTheme: (name: string) => Theme | undefined,
    onSelect: (themeName: string) => void,
    onCancel: () => void,
  ) {
    super();

    this.addChild(new DynamicBorder());
    this.addChild(new Spacer(1));
    this.addChild(new Text(theme.fg("accent", theme.bold("Choose a Sakura theme")), 1, 0));
    this.addChild(new Spacer(1));

    this.selectList = new SelectList(
      buildThemeSelectorItems(themeNames, currentTheme, getTheme),
      10,
      createSelectorTheme(theme),
      { minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 32 },
    );
    const currentIndex = themeNames.indexOf(currentTheme ?? "");
    if (currentIndex >= 0) this.selectList.setSelectedIndex(currentIndex);
    this.selectList.onSelect = (item) => onSelect(item.value);
    this.selectList.onCancel = onCancel;
    this.addChild(this.selectList);

    this.addChild(new Spacer(1));
    this.addChild(new Text(
      `${rawKeyHint("↑↓", "navigate")}  ${keyHint("tui.select.confirm", "select")}  ${keyHint("tui.select.cancel", "cancel")}`,
      1,
      0,
    ));
    this.addChild(new Spacer(1));
    this.addChild(new DynamicBorder());
  }

  handleInput(keyData: string): void {
    this.selectList.handleInput(keyData);
  }
}
