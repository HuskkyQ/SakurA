import { BoxRenderable, TextRenderable, type CliRenderer } from "@opentui/core";

import type { ImageAttachment } from "../../protocol/schema.js";

export interface SakuraImageAttachmentStrip {
  readonly root: BoxRenderable;
  update(attachments: readonly ImageAttachment[]): void;
  dispose(): void;
}

export function createImageAttachmentStrip(options: { renderer: CliRenderer }): SakuraImageAttachmentStrip {
  const root = new BoxRenderable(options.renderer, {
    width: "100%",
    flexDirection: "column",
    backgroundColor: "#211b2e",
    paddingX: 1,
    paddingY: 1,
    marginTop: 1,
    visible: false,
  });
  const text = new TextRenderable(options.renderer, { width: "100%", fg: "#d8c5ef", wrapMode: "word" });
  root.add(text);

  return {
    root,
    update: (attachments) => {
      root.visible = attachments.length > 0;
      if (attachments.length === 0) return;
      text.content = [
        `图片附件：${attachments.length} 张 · Ctrl+Shift+V 清除`,
        ...attachments.map((attachment) => `◈ ${attachmentName(attachment.path)} · ${attachment.mimeType}`),
      ].join("\n");
    },
    dispose: () => root.destroyRecursively(),
  };
}

function attachmentName(path: string): string {
  return path.split("/").at(-1) ?? path;
}
