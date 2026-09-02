import { sanitizeText } from "../../workflow/state/index.js";

import type { HostEvent, JsonValue } from "../protocol/schema.js";

const MAX_TEXT_LENGTH = 20_000;
const MAX_VALUE_DEPTH = 6;
const MAX_VALUE_ITEMS = 100;
const SENSITIVE_KEY_PATTERN = /(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|credential|authorization)/iu;
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const COMPACTION_REASONS = new Set(["manual", "threshold", "overflow"]);

export interface SessionEventMapper {
  onPiEvent(event: unknown): HostEvent[];
}

export function createSessionEventMapper(): SessionEventMapper {
  let nextEventId = 0;
  let nextMessageId = 0;
  let activeAssistantMessageId: string | undefined;
  const messageIds = new WeakMap<object, string>();

  const eventId = () => {
    nextEventId += 1;
    return nextEventId;
  };
  const messageId = (message: unknown, prefix: string): string => {
    if (isRecord(message)) {
      const existing = messageIds.get(message);
      if (existing !== undefined) return existing;
      const created = `${prefix}-${++nextMessageId}`;
      messageIds.set(message, created);
      return created;
    }
    return `${prefix}-${++nextMessageId}`;
  };
  const assistantMessageId = (message: unknown): string => {
    if (activeAssistantMessageId !== undefined) return activeAssistantMessageId;
    activeAssistantMessageId = messageId(message, "assistant");
    return activeAssistantMessageId;
  };

  return {
    onPiEvent: (event) => {
      if (!isRecord(event) || typeof event.type !== "string") return [];
      switch (event.type) {
        case "message_start": {
          const role = messageRole(event.message);
          if (role === undefined) return [];
          const id = role === "assistant"
            ? (activeAssistantMessageId = messageId(event.message, "assistant"))
            : messageId(event.message, role);
          return [{
            protocol: 1,
            type: "message_started",
            eventId: eventId(),
            messageId: id,
            role,
            text: messageText(event.message),
            streaming: role === "assistant",
          }];
        }
        case "message_update": {
          if (messageRole(event.message) !== "assistant" || !isRecord(event.assistantMessageEvent)) return [];
          if (event.assistantMessageEvent.type !== "text_delta" || typeof event.assistantMessageEvent.delta !== "string") return [];
          return [{
            protocol: 1,
            type: "assistant_delta",
            eventId: eventId(),
            messageId: assistantMessageId(event.message),
            delta: safeText(event.assistantMessageEvent.delta),
          }];
        }
        case "message_end": {
          if (messageRole(event.message) !== "assistant") return [];
          const id = assistantMessageId(event.message);
          activeAssistantMessageId = undefined;
          const stopReason = readString(event.message, "stopReason");
          return [{
            protocol: 1,
            type: "message_final",
            eventId: eventId(),
            messageId: id,
            ...(stopReason === undefined ? {} : { stopReason: safeText(stopReason).slice(0, 100) }),
          }];
        }
        case "tool_execution_start": {
          const toolCallId = safeIdentifier(event.toolCallId, "tool");
          const name = safeName(event.toolName, "tool");
          return [{
            protocol: 1,
            type: "tool_start",
            eventId: eventId(),
            toolCallId,
            name,
            args: sanitizeJsonValue(event.args),
          }];
        }
        case "tool_execution_update": {
          return [{
            protocol: 1,
            type: "tool_update",
            eventId: eventId(),
            toolCallId: safeIdentifier(event.toolCallId, "tool"),
            result: sanitizeJsonValue(event.partialResult),
          }];
        }
        case "tool_execution_end": {
          return [{
            protocol: 1,
            type: "tool_end",
            eventId: eventId(),
            toolCallId: safeIdentifier(event.toolCallId, "tool"),
            result: sanitizeJsonValue(event.result),
            isError: event.isError === true,
          }];
        }
        case "queue_update":
          return [{
            protocol: 1,
            type: "queue_changed",
            eventId: eventId(),
            steering: stringList(event.steering),
            followUp: stringList(event.followUp),
          }];
        case "compaction_start": {
          const reason = compactionReason(event.reason);
          return reason === undefined ? [] : [{ protocol: 1, type: "compaction_started", eventId: eventId(), reason }];
        }
        case "compaction_end": {
          const reason = compactionReason(event.reason);
          if (reason === undefined) return [];
          const errorMessage = readString(event, "errorMessage");
          return [{
            protocol: 1,
            type: "compaction_ended",
            eventId: eventId(),
            reason,
            aborted: event.aborted === true,
            willRetry: event.willRetry === true,
            ...(errorMessage === undefined ? {} : { errorMessage: safeText(errorMessage) }),
          }];
        }
        case "auto_retry_start":
          return [{
            protocol: 1,
            type: "retry_started",
            eventId: eventId(),
            attempt: nonNegativeInteger(event.attempt),
            maxAttempts: nonNegativeInteger(event.maxAttempts),
            delayMs: nonNegativeInteger(event.delayMs),
            errorMessage: safeText(readString(event, "errorMessage") ?? "未知错误"),
          }];
        case "auto_retry_end": {
          const finalError = readString(event, "finalError");
          return [{
            protocol: 1,
            type: "retry_ended",
            eventId: eventId(),
            success: event.success === true,
            attempt: nonNegativeInteger(event.attempt),
            ...(finalError === undefined ? {} : { finalError: safeText(finalError) }),
          }];
        }
        case "agent_start":
          return [{ protocol: 1, type: "agent_started", eventId: eventId() }];
        case "agent_end":
          return [{ protocol: 1, type: "agent_ended", eventId: eventId(), willRetry: event.willRetry === true }];
        case "agent_settled":
          return [{ protocol: 1, type: "agent_settled", eventId: eventId() }];
        case "thinking_level_changed": {
          const level = typeof event.level === "string" && THINKING_LEVELS.has(event.level) ? event.level as Extract<HostEvent, { type: "thinking_level_changed" }>["level"] : undefined;
          return level === undefined ? [] : [{ protocol: 1, type: "thinking_level_changed", eventId: eventId(), level }];
        }
        case "session_info_changed": {
          const name = readString(event, "name");
          return [{
            protocol: 1,
            type: "session_info_changed",
            eventId: eventId(),
            ...(name === undefined ? {} : { name: safeText(name).slice(0, 500) }),
          }];
        }
        default:
          return [];
      }
    },
  };
}

function messageRole(message: unknown): "user" | "assistant" | "custom" | undefined {
  if (!isRecord(message)) return undefined;
  return message.role === "user" || message.role === "assistant" || message.role === "custom" ? message.role : undefined;
}

function messageText(message: unknown): string {
  if (!isRecord(message)) return "";
  if (typeof message.content === "string") return safeText(message.content);
  if (!Array.isArray(message.content)) return "";
  const contents = message.content.filter(isRecord);
  const text = contents
    .filter((content) => content.type === "text" && typeof content.text === "string")
    .map((content) => content.text)
    .join("\n");
  const imageCount = contents.filter((content) => content.type === "image").length;
  return safeText([text, imageCount === 0 ? "" : `📎 已附加 ${imageCount} 张图片`].filter(Boolean).join("\n\n"));
}

function sanitizeJsonValue(value: unknown, key?: string, depth = 0, ancestors = new WeakSet<object>()): JsonValue {
  if (key !== undefined && SENSITIVE_KEY_PATTERN.test(key)) return "[REDACTED]";
  if (typeof value === "string") return safeText(value);
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (!isRecord(value) && !Array.isArray(value)) return null;
  if (depth >= MAX_VALUE_DEPTH || ancestors.has(value)) return "[TRUNCATED]";
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.slice(0, MAX_VALUE_ITEMS).map((entry) => sanitizeJsonValue(entry, undefined, depth + 1, ancestors));
    }
    return Object.fromEntries(Object.entries(value)
      .slice(0, MAX_VALUE_ITEMS)
      .map(([entryKey, entry]) => [safeName(entryKey, "field"), sanitizeJsonValue(entry, entryKey, depth + 1, ancestors)]));
  } finally {
    ancestors.delete(value);
  }
}

function safeText(value: string): string {
  const sanitized = sanitizeText(value);
  return sanitized.length > MAX_TEXT_LENGTH ? `${sanitized.slice(0, MAX_TEXT_LENGTH)}…` : sanitized;
}

function safeName(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const name = safeText(value).trim().slice(0, 200);
  return name || fallback;
}

function safeIdentifier(value: unknown, prefix: string): string {
  const normalized = typeof value === "string" ? value.replace(/[^A-Za-z0-9._:-]/gu, "_").slice(0, 128) : "";
  return normalized || `${prefix}-unknown`;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string").slice(0, MAX_VALUE_ITEMS).map(safeText)
    : [];
}

function compactionReason(value: unknown): "manual" | "threshold" | "overflow" | undefined {
  return typeof value === "string" && COMPACTION_REASONS.has(value) ? value as "manual" | "threshold" | "overflow" : undefined;
}

function nonNegativeInteger(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function readString(value: unknown, key: string): string | undefined {
  return isRecord(value) && typeof value[key] === "string" ? value[key] : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
