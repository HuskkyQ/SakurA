import { TextRenderable, type CliRenderer } from "@opentui/core";

import type { SakuraTuiState } from "../state.js";
import { SAKURA_TUI_THEME } from "../theme.js";

export interface SakuraStatusStrip {
  readonly root: TextRenderable;
  update(state: SakuraTuiState): void;
  dispose(): void;
}

export function createStatusStrip(renderer: CliRenderer, initialState: SakuraTuiState): SakuraStatusStrip {
  const root = new TextRenderable(renderer, {
    width: "100%",
    wrapMode: "word",
    fg: SAKURA_TUI_THEME.muted,
  });
  const update = (state: SakuraTuiState) => {
    const pending = state.queue.steering.length + state.queue.followUp.length;
    const model = state.model === undefined ? "模型：等待连接" : `模型：${state.model.name ?? state.model.id}`;
    const working = state.working.visible || state.isStreaming
      ? ` · ${state.working.indicator ?? "处理中"}${state.working.message === undefined ? "" : `：${state.working.message}`}`
      : "";
    const thinking = state.thinkingLevel === undefined ? "" : ` · 思考：${state.thinkingLevel}`;
    root.content = `${model} · 排队：${pending}${thinking}${working}`;
  };
  update(initialState);
  return { root, update, dispose: () => root.destroyRecursively() };
}
