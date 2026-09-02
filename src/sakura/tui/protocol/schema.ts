import { Type } from "typebox";
import { Value } from "typebox/value";

export const PROTOCOL_VERSION = 1 as const;
export const MAX_PROTOCOL_FRAME_BYTES = 1024 * 1024;

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface ImageAttachment {
  path: string;
  mimeType: string;
  width?: number;
  height?: number;
}

export interface SessionSnapshot {
  id: string;
  title?: string;
}

export interface ModelSnapshot {
  provider: string;
  id: string;
  name?: string;
}

export interface TaskSnapshot {
  stage: string;
  activeStep?: string;
  review: string;
  changedFileCount: number;
}

export interface SessionTreeNodeSnapshot {
  id: string;
  type: string;
  depth: number;
  label: string;
  selected: boolean;
}

export interface WorkspaceDiffSnapshot {
  status: "ready" | "not_available" | "incomplete";
  changedFiles: string[];
  diff: string;
  truncated: boolean;
  warnings: string[];
}

export const SAKURA_TUI_SHORTCUT_ACTIONS = [
  "cycle_thinking",
  "cycle_model_forward",
  "cycle_model_backward",
  "open_model_selector",
  "copy_last_message",
] as const;

export type SakuraTuiShortcutAction = (typeof SAKURA_TUI_SHORTCUT_ACTIONS)[number];

export type FrontendCommand =
  | { protocol: 1; type: "frontend_ready"; uiVersion: string; terminalCapabilities: Record<string, boolean> }
  | { protocol: 1; type: "prompt"; requestId: string; text: string; images?: ImageAttachment[] }
  | { protocol: 1; type: "command"; requestId: string; text: string }
  | { protocol: 1; type: "show_diff"; requestId: string }
  | { protocol: 1; type: "clipboard_paste"; requestId: string }
  | { protocol: 1; type: "shortcut"; requestId: string; action: SakuraTuiShortcutAction }
  | { protocol: 1; type: "ui_response"; requestId: string; status: "ok" | "cancelled"; value?: JsonValue }
  | { protocol: 1; type: "shutdown"; requestId: string }
  | { protocol: 1; type: "abort"; requestId: string }
  | { protocol: 1; type: "follow_up"; requestId: string; text: string }
  | { protocol: 1; type: "dequeue"; requestId: string };

export type HostEvent =
  | { protocol: 1; type: "host_hello"; hostVersion: string; capabilities: string[] }
  | { protocol: 1; type: "runtime_ready"; session: SessionSnapshot; model?: ModelSnapshot }
  | { protocol: 1; type: "model_changed"; model: ModelSnapshot }
  | { protocol: 1; type: "task_snapshot"; task: TaskSnapshot }
  | { protocol: 1; type: "session_tree"; nodes: SessionTreeNodeSnapshot[] }
  | { protocol: 1; type: "workspace_diff"; snapshot: WorkspaceDiffSnapshot }
  | { protocol: 1; type: "clipboard_pasted"; requestId: string; text?: string; attachment?: ImageAttachment }
  | { protocol: 1; type: "image_attachments_cleared"; requestId: string }
  | { protocol: 1; type: "keybindings_reloaded" }
  | { protocol: 1; type: "message_started"; eventId: number; messageId: string; role: "user" | "assistant" | "custom"; text: string; streaming: boolean }
  | { protocol: 1; type: "assistant_delta"; eventId: number; messageId: string; delta: string }
  | { protocol: 1; type: "message_final"; eventId: number; messageId: string; stopReason?: string }
  | { protocol: 1; type: "tool_start"; eventId: number; toolCallId: string; name: string; args: JsonValue }
  | { protocol: 1; type: "tool_update"; eventId: number; toolCallId: string; result: JsonValue }
  | { protocol: 1; type: "tool_end"; eventId: number; toolCallId: string; result: JsonValue; isError: boolean }
  | { protocol: 1; type: "queue_changed"; eventId: number; steering: string[]; followUp: string[] }
  | { protocol: 1; type: "compaction_started"; eventId: number; reason: "manual" | "threshold" | "overflow" }
  | { protocol: 1; type: "compaction_ended"; eventId: number; reason: "manual" | "threshold" | "overflow"; aborted: boolean; willRetry: boolean; errorMessage?: string }
  | { protocol: 1; type: "retry_started"; eventId: number; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
  | { protocol: 1; type: "retry_ended"; eventId: number; success: boolean; attempt: number; finalError?: string }
  | { protocol: 1; type: "agent_started"; eventId: number }
  | { protocol: 1; type: "agent_ended"; eventId: number; willRetry: boolean }
  | { protocol: 1; type: "agent_settled"; eventId: number }
  | { protocol: 1; type: "thinking_level_changed"; eventId: number; level: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" }
  | { protocol: 1; type: "session_info_changed"; eventId: number; name?: string }
  | { protocol: 1; type: "ui_request"; requestId: string; kind: "select" | "confirm" | "input" | "editor"; title: string; payload: JsonValue }
  | { protocol: 1; type: "ui_cancelled"; requestId: string }
  | { protocol: 1; type: "notification"; level: "info" | "warning" | "error"; message: string }
  | { protocol: 1; type: "status_changed"; key: string; text?: string }
  | { protocol: 1; type: "working_changed"; message?: string; visible?: boolean; indicator?: string }
  | { protocol: 1; type: "terminal_title"; title: string }
  | { protocol: 1; type: "diagnostic"; level: "error" | "warning"; message: string }
  | { protocol: 1; type: "shutdown_complete"; requestId: string };

export type ProtocolMessage = FrontendCommand | HostEvent;

const protocol = Type.Literal(PROTOCOL_VERSION);
const requestId = Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9._:-]+$" });
const text = Type.String({ maxLength: MAX_PROTOCOL_FRAME_BYTES });
const eventId = Type.Integer({ minimum: 0 });
const messageRole = Type.Union([Type.Literal("user"), Type.Literal("assistant"), Type.Literal("custom")]);
const compactionReason = Type.Union([Type.Literal("manual"), Type.Literal("threshold"), Type.Literal("overflow")]);
const thinkingLevel = Type.Union([
  Type.Literal("off"),
  Type.Literal("minimal"),
  Type.Literal("low"),
  Type.Literal("medium"),
  Type.Literal("high"),
  Type.Literal("xhigh"),
  Type.Literal("max"),
]);
const jsonValue = Type.Cyclic({
  JsonValue: Type.Union([
    Type.Null(),
    Type.Boolean(),
    Type.Number(),
    Type.String(),
    Type.Array(Type.Ref("JsonValue")),
    Type.Record(Type.String(), Type.Ref("JsonValue")),
  ]),
}, "JsonValue");
const imageAttachment = Type.Object({
  path: Type.String({ minLength: 1, maxLength: 2_048 }),
  mimeType: Type.String({ minLength: 1, maxLength: 128 }),
  width: Type.Optional(Type.Integer({ minimum: 1 })),
  height: Type.Optional(Type.Integer({ minimum: 1 })),
}, { additionalProperties: false });
const sessionSnapshot = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 200 }),
  title: Type.Optional(Type.String({ maxLength: 500 })),
}, { additionalProperties: false });
const modelSnapshot = Type.Object({
  provider: Type.String({ minLength: 1, maxLength: 200 }),
  id: Type.String({ minLength: 1, maxLength: 200 }),
  name: Type.Optional(Type.String({ maxLength: 500 })),
}, { additionalProperties: false });
const taskSnapshot = Type.Object({
  stage: Type.String({ minLength: 1, maxLength: 100 }),
  activeStep: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
  review: Type.String({ minLength: 1, maxLength: 100 }),
  changedFileCount: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });
const sessionTreeNode = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 200 }),
  type: Type.String({ minLength: 1, maxLength: 100 }),
  depth: Type.Integer({ minimum: 0, maximum: 100 }),
  label: Type.String({ minLength: 1, maxLength: 500 }),
  selected: Type.Boolean(),
}, { additionalProperties: false });
const workspaceDiffSnapshot = Type.Object({
  status: Type.Union([Type.Literal("ready"), Type.Literal("not_available"), Type.Literal("incomplete")]),
  changedFiles: Type.Array(Type.String({ minLength: 1, maxLength: 2_048 }), { maxItems: 1_000 }),
  diff: text,
  truncated: Type.Boolean(),
  warnings: Type.Array(Type.String({ minLength: 1, maxLength: 20_000 }), { maxItems: 100 }),
}, { additionalProperties: false });

const frontendReady = Type.Object({
  protocol,
  type: Type.Literal("frontend_ready"),
  uiVersion: Type.String({ minLength: 1, maxLength: 100 }),
  terminalCapabilities: Type.Record(Type.String(), Type.Boolean()),
}, { additionalProperties: false });
const prompt = Type.Object({
  protocol,
  type: Type.Literal("prompt"),
  requestId,
  text,
  images: Type.Optional(Type.Array(imageAttachment, { maxItems: 16 })),
}, { additionalProperties: false });
const command = Type.Object({ protocol, type: Type.Literal("command"), requestId, text }, { additionalProperties: false });
const showDiff = Type.Object({ protocol, type: Type.Literal("show_diff"), requestId }, { additionalProperties: false });
const clipboardPaste = Type.Object({ protocol, type: Type.Literal("clipboard_paste"), requestId }, { additionalProperties: false });
const shortcut = Type.Object({
  protocol,
  type: Type.Literal("shortcut"),
  requestId,
  action: Type.Union([
    Type.Literal("cycle_thinking"),
    Type.Literal("cycle_model_forward"),
    Type.Literal("cycle_model_backward"),
    Type.Literal("open_model_selector"),
    Type.Literal("copy_last_message"),
  ]),
}, { additionalProperties: false });
const uiResponse = Type.Object({
  protocol,
  type: Type.Literal("ui_response"),
  requestId,
  status: Type.Union([Type.Literal("ok"), Type.Literal("cancelled")]),
  value: Type.Optional(jsonValue),
}, { additionalProperties: false });
const shutdown = Type.Object({ protocol, type: Type.Literal("shutdown"), requestId }, { additionalProperties: false });
const abort = Type.Object({ protocol, type: Type.Literal("abort"), requestId }, { additionalProperties: false });
const followUp = Type.Object({ protocol, type: Type.Literal("follow_up"), requestId, text }, { additionalProperties: false });
const dequeue = Type.Object({ protocol, type: Type.Literal("dequeue"), requestId }, { additionalProperties: false });
const hostHello = Type.Object({
  protocol,
  type: Type.Literal("host_hello"),
  hostVersion: Type.String({ minLength: 1, maxLength: 100 }),
  capabilities: Type.Array(Type.String({ minLength: 1, maxLength: 100 }), { maxItems: 100 }),
}, { additionalProperties: false });
const runtimeReady = Type.Object({
  protocol,
  type: Type.Literal("runtime_ready"),
  session: sessionSnapshot,
  model: Type.Optional(modelSnapshot),
}, { additionalProperties: false });
const modelChanged = Type.Object({ protocol, type: Type.Literal("model_changed"), model: modelSnapshot }, { additionalProperties: false });
const taskSnapshotEvent = Type.Object({ protocol, type: Type.Literal("task_snapshot"), task: taskSnapshot }, { additionalProperties: false });
const sessionTree = Type.Object({ protocol, type: Type.Literal("session_tree"), nodes: Type.Array(sessionTreeNode, { maxItems: 2_000 }) }, { additionalProperties: false });
const workspaceDiff = Type.Object({ protocol, type: Type.Literal("workspace_diff"), snapshot: workspaceDiffSnapshot }, { additionalProperties: false });
const clipboardPasted = Type.Object({
  protocol,
  type: Type.Literal("clipboard_pasted"),
  requestId,
  text: Type.Optional(text),
  attachment: Type.Optional(imageAttachment),
}, { additionalProperties: false });
const imageAttachmentsCleared = Type.Object({ protocol, type: Type.Literal("image_attachments_cleared"), requestId }, { additionalProperties: false });
const keybindingsReloaded = Type.Object({ protocol, type: Type.Literal("keybindings_reloaded") }, { additionalProperties: false });
const messageStarted = Type.Object({
  protocol,
  type: Type.Literal("message_started"),
  eventId,
  messageId: requestId,
  role: messageRole,
  text,
  streaming: Type.Boolean(),
}, { additionalProperties: false });
const assistantDelta = Type.Object({
  protocol,
  type: Type.Literal("assistant_delta"),
  eventId: Type.Integer({ minimum: 0 }),
  messageId: Type.String({ minLength: 1, maxLength: 200 }),
  delta: text,
}, { additionalProperties: false });
const messageFinal = Type.Object({
  protocol,
  type: Type.Literal("message_final"),
  eventId,
  messageId: requestId,
  stopReason: Type.Optional(Type.String({ maxLength: 100 })),
}, { additionalProperties: false });
const toolStart = Type.Object({
  protocol,
  type: Type.Literal("tool_start"),
  eventId,
  toolCallId: requestId,
  name: Type.String({ minLength: 1, maxLength: 200 }),
  args: jsonValue,
}, { additionalProperties: false });
const toolUpdate = Type.Object({
  protocol,
  type: Type.Literal("tool_update"),
  eventId,
  toolCallId: requestId,
  result: jsonValue,
}, { additionalProperties: false });
const toolEnd = Type.Object({
  protocol,
  type: Type.Literal("tool_end"),
  eventId,
  toolCallId: requestId,
  result: jsonValue,
  isError: Type.Boolean(),
}, { additionalProperties: false });
const queueChanged = Type.Object({
  protocol,
  type: Type.Literal("queue_changed"),
  eventId,
  steering: Type.Array(Type.String({ maxLength: 20_000 }), { maxItems: 100 }),
  followUp: Type.Array(Type.String({ maxLength: 20_000 }), { maxItems: 100 }),
}, { additionalProperties: false });
const compactionStarted = Type.Object({
  protocol,
  type: Type.Literal("compaction_started"),
  eventId,
  reason: compactionReason,
}, { additionalProperties: false });
const compactionEnded = Type.Object({
  protocol,
  type: Type.Literal("compaction_ended"),
  eventId,
  reason: compactionReason,
  aborted: Type.Boolean(),
  willRetry: Type.Boolean(),
  errorMessage: Type.Optional(Type.String({ maxLength: 20_000 })),
}, { additionalProperties: false });
const retryStarted = Type.Object({
  protocol,
  type: Type.Literal("retry_started"),
  eventId,
  attempt: Type.Integer({ minimum: 0 }),
  maxAttempts: Type.Integer({ minimum: 0 }),
  delayMs: Type.Integer({ minimum: 0 }),
  errorMessage: Type.String({ maxLength: 20_000 }),
}, { additionalProperties: false });
const retryEnded = Type.Object({
  protocol,
  type: Type.Literal("retry_ended"),
  eventId,
  success: Type.Boolean(),
  attempt: Type.Integer({ minimum: 0 }),
  finalError: Type.Optional(Type.String({ maxLength: 20_000 })),
}, { additionalProperties: false });
const agentStarted = Type.Object({ protocol, type: Type.Literal("agent_started"), eventId }, { additionalProperties: false });
const agentEnded = Type.Object({ protocol, type: Type.Literal("agent_ended"), eventId, willRetry: Type.Boolean() }, { additionalProperties: false });
const agentSettled = Type.Object({ protocol, type: Type.Literal("agent_settled"), eventId }, { additionalProperties: false });
const thinkingLevelChanged = Type.Object({
  protocol,
  type: Type.Literal("thinking_level_changed"),
  eventId,
  level: thinkingLevel,
}, { additionalProperties: false });
const sessionInfoChanged = Type.Object({
  protocol,
  type: Type.Literal("session_info_changed"),
  eventId,
  name: Type.Optional(Type.String({ maxLength: 500 })),
}, { additionalProperties: false });
const uiRequest = Type.Object({
  protocol,
  type: Type.Literal("ui_request"),
  requestId,
  kind: Type.Union([Type.Literal("select"), Type.Literal("confirm"), Type.Literal("input"), Type.Literal("editor")]),
  title: Type.String({ minLength: 1, maxLength: 500 }),
  payload: jsonValue,
}, { additionalProperties: false });
const uiCancelled = Type.Object({ protocol, type: Type.Literal("ui_cancelled"), requestId }, { additionalProperties: false });
const notification = Type.Object({
  protocol,
  type: Type.Literal("notification"),
  level: Type.Union([Type.Literal("info"), Type.Literal("warning"), Type.Literal("error")]),
  message: text,
}, { additionalProperties: false });
const statusChanged = Type.Object({
  protocol,
  type: Type.Literal("status_changed"),
  key: Type.String({ minLength: 1, maxLength: 100 }),
  text: Type.Optional(text),
}, { additionalProperties: false });
const workingChanged = Type.Object({
  protocol,
  type: Type.Literal("working_changed"),
  message: Type.Optional(text),
  visible: Type.Optional(Type.Boolean()),
  indicator: Type.Optional(Type.String({ maxLength: 100 })),
}, { additionalProperties: false });
const terminalTitle = Type.Object({
  protocol,
  type: Type.Literal("terminal_title"),
  title: Type.String({ maxLength: 500 }),
}, { additionalProperties: false });
const diagnostic = Type.Object({
  protocol,
  type: Type.Literal("diagnostic"),
  level: Type.Union([Type.Literal("error"), Type.Literal("warning")]),
  message: text,
}, { additionalProperties: false });
const shutdownComplete = Type.Object({
  protocol,
  type: Type.Literal("shutdown_complete"),
  requestId,
}, { additionalProperties: false });

export const ProtocolMessageSchema = Type.Union([
  frontendReady,
  prompt,
  command,
  showDiff,
  clipboardPaste,
  shortcut,
  uiResponse,
  shutdown,
  abort,
  followUp,
  dequeue,
  hostHello,
  runtimeReady,
  modelChanged,
  taskSnapshotEvent,
  sessionTree,
  workspaceDiff,
  clipboardPasted,
  imageAttachmentsCleared,
  keybindingsReloaded,
  messageStarted,
  assistantDelta,
  messageFinal,
  toolStart,
  toolUpdate,
  toolEnd,
  queueChanged,
  compactionStarted,
  compactionEnded,
  retryStarted,
  retryEnded,
  agentStarted,
  agentEnded,
  agentSettled,
  thinkingLevelChanged,
  sessionInfoChanged,
  uiRequest,
  uiCancelled,
  notification,
  statusChanged,
  workingChanged,
  terminalTitle,
  diagnostic,
  shutdownComplete,
]);

export function isProtocolMessage(value: unknown): value is ProtocolMessage {
  return Value.Check(ProtocolMessageSchema, value);
}

const frontendCommandTypes = new Set<FrontendCommand["type"]>([
  "frontend_ready",
  "prompt",
  "command",
  "show_diff",
  "clipboard_paste",
  "shortcut",
  "ui_response",
  "shutdown",
  "abort",
  "follow_up",
  "dequeue",
]);

export function isFrontendCommand(message: ProtocolMessage): message is FrontendCommand {
  return frontendCommandTypes.has(message.type as FrontendCommand["type"]);
}

const hostEventTypes = new Set<HostEvent["type"]>([
  "host_hello",
  "runtime_ready",
  "model_changed",
  "task_snapshot",
  "session_tree",
  "workspace_diff",
  "clipboard_pasted",
  "image_attachments_cleared",
  "keybindings_reloaded",
  "message_started",
  "assistant_delta",
  "message_final",
  "tool_start",
  "tool_update",
  "tool_end",
  "queue_changed",
  "compaction_started",
  "compaction_ended",
  "retry_started",
  "retry_ended",
  "agent_started",
  "agent_ended",
  "agent_settled",
  "thinking_level_changed",
  "session_info_changed",
  "ui_request",
  "ui_cancelled",
  "notification",
  "status_changed",
  "working_changed",
  "terminal_title",
  "diagnostic",
  "shutdown_complete",
]);

export function isHostEvent(message: ProtocolMessage): message is HostEvent {
  return hostEventTypes.has(message.type as HostEvent["type"]);
}
