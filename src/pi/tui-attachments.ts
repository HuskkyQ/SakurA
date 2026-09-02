import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { resizeImage } from "@earendil-works/pi-coding-agent";

import type { ImageAttachment } from "../sakura/tui/protocol/schema.js";

const ATTACHMENT_PREFIX = "attachments/";
const MAX_INLINE_IMAGE_BASE64_BYTES = 4.5 * 1024 * 1024;
const require = createRequire(import.meta.url);

export interface SakuraTuiAttachmentRoots {
  workspace: string;
  attachmentDir: string;
}

export interface SakuraClipboardImage {
  bytes: Uint8Array;
  mimeType: string;
}

export interface SakuraTuiClipboardAttachmentOptions extends SakuraTuiAttachmentRoots {
  readClipboardImage?: () => Promise<SakuraClipboardImage | null>;
  readClipboardText?: () => Promise<string | null>;
}

export interface SakuraTuiClipboardAttachmentResult {
  attachment?: ImageAttachment;
  text?: string;
}

export interface SakuraTuiPromptImage {
  type: "image";
  data: string;
  mimeType: string;
}

export async function captureSakuraTuiClipboardAttachment(
  options: SakuraTuiClipboardAttachmentOptions,
): Promise<SakuraTuiClipboardAttachmentResult> {
  const readClipboardImage = options.readClipboardImage ?? (await loadPiClipboard()).readClipboardImage;
  try {
    const image = await readClipboardImage();
    if (image !== null) {
      const extension = extensionForImageMimeType(image.mimeType);
      await mkdir(options.attachmentDir, { recursive: true, mode: 0o700 });
      const fileName = `${randomUUID()}.${extension}`;
      await writeFile(join(options.attachmentDir, fileName), image.bytes, { mode: 0o600, flag: "wx" });
      return { attachment: { path: `${ATTACHMENT_PREFIX}${fileName}`, mimeType: image.mimeType } };
    }
  } catch {
    // Text fallback remains available when the platform image clipboard is unavailable.
  }

  const readClipboardText = options.readClipboardText ?? (await loadPiClipboard()).readClipboardText;
  try {
    const text = await readClipboardText();
    return text?.length ? { text } : {};
  } catch {
    return {};
  }
}

export async function resolveSakuraTuiImageAttachmentPath(
  attachment: ImageAttachment,
  roots: SakuraTuiAttachmentRoots,
): Promise<string> {
  const path = attachment.path;
  if (!isSafeRelativePath(path)) throw new Error("图片附件路径无效。");
  const isPrivateAttachment = path.startsWith(ATTACHMENT_PREFIX);
  const root = isPrivateAttachment ? roots.attachmentDir : roots.workspace;
  const target = resolve(root, isPrivateAttachment ? path.slice(ATTACHMENT_PREFIX.length) : path);
  const [resolvedRoot, resolvedTarget] = await Promise.all([realpath(root), realpath(target)]).catch(() => {
    throw new Error("图片附件路径无效。");
  });
  if (!isWithin(resolvedRoot, resolvedTarget)) throw new Error("图片附件路径无效。");
  return resolvedTarget;
}

export async function loadSakuraTuiPromptImages(
  attachments: readonly ImageAttachment[],
  roots: SakuraTuiAttachmentRoots,
): Promise<SakuraTuiPromptImage[]> {
  const images: SakuraTuiPromptImage[] = [];
  for (const attachment of attachments) {
    const path = await resolveSakuraTuiImageAttachmentPath(attachment, roots);
    const bytes = await readFile(path);
    const mimeType = detectImageMimeType(bytes);
    if (mimeType === undefined) throw new Error("图片附件格式不受支持。");
    const resized = await resizeImage(bytes, mimeType);
    if (resized !== null) {
      images.push({ type: "image", data: resized.data, mimeType: resized.mimeType });
      continue;
    }
    const data = Buffer.from(bytes).toString("base64");
    if (Buffer.byteLength(data, "utf8") >= MAX_INLINE_IMAGE_BASE64_BYTES) throw new Error("图片附件无法处理。");
    images.push({ type: "image", data, mimeType });
  }
  return images;
}

export async function removeSakuraTuiAttachmentDirectory(attachmentDir: string): Promise<void> {
  await rm(attachmentDir, { recursive: true, force: true });
}

function isSafeRelativePath(path: string): boolean {
  if (!path || isAbsolute(path) || path.startsWith("\\") || /^[A-Za-z]:[\\/]/u.test(path)) return false;
  return path.split("/").every((part) => part.length > 0 && part !== "." && part !== "..");
}

function isWithin(root: string, target: string): boolean {
  const value = relative(root, target);
  return value.length > 0 && !value.startsWith("..") && !isAbsolute(value);
}

function extensionForImageMimeType(mimeType: string): string {
  switch (mimeType) {
    case "image/jpeg": return "jpg";
    case "image/gif": return "gif";
    case "image/webp": return "webp";
    case "image/avif": return "avif";
    default: return "png";
  }
}

function detectImageMimeType(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).every((value, index) => value === [137, 80, 78, 71, 13, 10, 26, 10][index])) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && new TextDecoder().decode(bytes.subarray(0, 6)) === "GIF87a") return "image/gif";
  if (bytes.length >= 6 && new TextDecoder().decode(bytes.subarray(0, 6)) === "GIF89a") return "image/gif";
  if (bytes.length >= 12 && new TextDecoder().decode(bytes.subarray(0, 4)) === "RIFF" && new TextDecoder().decode(bytes.subarray(8, 12)) === "WEBP") {
    return "image/webp";
  }
  if (bytes.length >= 12 && new TextDecoder().decode(bytes.subarray(4, 8)) === "ftyp" && new TextDecoder().decode(bytes.subarray(8, 12)).includes("avif")) {
    return "image/avif";
  }
  return undefined;
}

interface PiClipboardModule {
  readClipboardImage(): Promise<SakuraClipboardImage | null>;
  readClipboardText(): Promise<string | null>;
}

let piClipboardModule: Promise<PiClipboardModule> | undefined;

function loadPiClipboard(): Promise<PiClipboardModule> {
  piClipboardModule ??= (async () => {
    const piDist = dirname(require.resolve("@earendil-works/pi-coding-agent"));
    const [images, text] = await Promise.all([
      import(pathToFileURL(join(piDist, "utils", "clipboard-image.js")).href),
      import(pathToFileURL(join(piDist, "utils", "clipboard.js")).href),
    ]);
    return {
      readClipboardImage: images.readClipboardImage as () => Promise<SakuraClipboardImage | null>,
      readClipboardText: text.readClipboardText as () => Promise<string | null>,
    };
  })();
  return piClipboardModule;
}
