import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { tmpdir } from "node:os";

import {
  captureSakuraTuiClipboardAttachment,
  loadSakuraTuiPromptImages,
  resolveSakuraTuiImageAttachmentPath,
} from "../src/pi/tui-attachments.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAlElEQVR4nO3QMREAMBDDsOdPOoWhoR60+3y77WenA7QG6ACtATpAa4AO0BqgA7QG6ACtATpAa4AO0BqgA7QG6ACtATpAa4AO0BqgA7QG6ACtATpAa4AO0BqgA7QG6ACtATpAa4AO0BqgA7QG6ACtATpAa4AO0BqgA7QG6ACtATpAa4AO0B5MtNLCmn7KywAAAABJRU5ErkJggg==", "base64");

test("stores a clipboard image under the private attachment directory with a relative reference", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-tui-attachments-"));
  const workspace = join(root, "workspace");
  const attachmentDir = join(root, "agent", "tui-attachments", "run-1");

  try {
    await mkdir(workspace, { recursive: true });
    const result = await captureSakuraTuiClipboardAttachment({
      workspace,
      attachmentDir,
      readClipboardImage: async () => ({ bytes: PNG, mimeType: "image/png" }),
      readClipboardText: async () => "不应回退到文本",
    });

    assert.ok(result.attachment);
    assert.match(result.attachment.path, /^attachments\/[A-Za-z0-9-]+\.png$/u);
    assert.equal(result.attachment.mimeType, "image/png");
    assert.equal(result.text, undefined);
    const filePath = await resolveSakuraTuiImageAttachmentPath(result.attachment, { workspace, attachmentDir });
    assert.deepEqual(await readFile(filePath), PNG);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps clipboard text when no image is available", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-tui-attachments-"));
  const workspace = join(root, "workspace");
  const attachmentDir = join(root, "agent", "tui-attachments", "run-1");

  try {
    await mkdir(workspace, { recursive: true });
    assert.deepEqual(await captureSakuraTuiClipboardAttachment({
      workspace,
      attachmentDir,
      readClipboardImage: async () => null,
      readClipboardText: async () => "保留这段文本",
    }), { text: "保留这段文本" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("converts an accepted local image into the Pi prompt image shape", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-tui-attachments-"));
  const workspace = join(root, "workspace");
  const attachmentDir = join(root, "agent", "tui-attachments", "run-1");

  try {
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "design.png"), PNG);
    const images = await loadSakuraTuiPromptImages(
      [{ path: "design.png", mimeType: "image/png" }],
      { workspace, attachmentDir },
    );

    assert.equal(images.length, 1);
    assert.equal(images[0]?.type, "image");
    assert.equal(images[0]?.mimeType, "image/png");
    assert.ok(images[0]?.data.length);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("accepts a workspace image and rejects traversal or symlink escapes", async () => {
  const root = await mkdtemp(join(tmpdir(), "sakura-tui-attachments-"));
  const workspace = join(root, "workspace");
  const attachmentDir = join(root, "agent", "tui-attachments", "run-1");
  const outside = join(root, "outside.png");

  try {
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "design.png"), PNG);
    await writeFile(outside, PNG);
    await symlink(outside, join(workspace, "escaped.png"));

    assert.equal(
      await resolveSakuraTuiImageAttachmentPath({ path: "design.png", mimeType: "image/png" }, { workspace, attachmentDir }),
      await realpath(join(workspace, "design.png")),
    );
    await assert.rejects(
      resolveSakuraTuiImageAttachmentPath({ path: "../outside.png", mimeType: "image/png" }, { workspace, attachmentDir }),
      /图片附件路径/u,
    );
    await assert.rejects(
      resolveSakuraTuiImageAttachmentPath({ path: "escaped.png", mimeType: "image/png" }, { workspace, attachmentDir }),
      /图片附件路径/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
