import {
  MAX_PROTOCOL_FRAME_BYTES,
  type ProtocolMessage,
  isProtocolMessage,
} from "./schema.js";

export { MAX_PROTOCOL_FRAME_BYTES } from "./schema.js";

export function encodeFrame(frame: ProtocolMessage): string {
  if (!isProtocolMessage(frame)) throw new Error("Invalid Sakura TUI protocol frame");
  const serialized = JSON.stringify(frame);
  if (Buffer.byteLength(serialized) + 1 > MAX_PROTOCOL_FRAME_BYTES) {
    throw new Error("Sakura TUI protocol frame is too large");
  }
  return `${serialized}\n`;
}

export function decodeFrame(frame: string): ProtocolMessage {
  if (Buffer.byteLength(frame) > MAX_PROTOCOL_FRAME_BYTES || !isSingleFrame(frame)) {
    throw new Error("Invalid Sakura TUI protocol frame");
  }

  try {
    const parsed: unknown = JSON.parse(frame.slice(0, -1));
    if (isProtocolMessage(parsed)) return parsed;
  } catch {
    // Do not include raw peer input in diagnostics because it may contain secrets.
  }
  throw new Error("Invalid Sakura TUI protocol frame");
}

export class JsonlDecoder {
  #buffer = "";

  push(chunk: string): ProtocolMessage[] {
    this.#buffer += chunk;
    if (Buffer.byteLength(this.#buffer) > MAX_PROTOCOL_FRAME_BYTES * 2) {
      throw new Error("Sakura TUI protocol buffer exceeded limit");
    }

    const lines = this.#buffer.split("\n");
    this.#buffer = lines.pop() ?? "";
    return lines.filter(Boolean).map((line) => decodeFrame(`${line}\n`));
  }
}

function isSingleFrame(value: string): boolean {
  return value.endsWith("\n") && value.indexOf("\n") === value.length - 1;
}
