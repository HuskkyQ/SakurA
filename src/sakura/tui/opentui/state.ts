import type {
  HostEvent,
  ImageAttachment,
  JsonValue,
  ModelSnapshot,
  SessionSnapshot,
  SessionTreeNodeSnapshot,
  TaskSnapshot,
} from "../protocol/schema.js";

export type SakuraTranscriptRole = "user" | "assistant" | "custom";
export type SakuraToolStatus = "running" | "complete" | "error";

export interface SakuraTranscriptMessage {
  id: string;
  role: SakuraTranscriptRole;
  markdown: string;
  streaming: boolean;
  /** Monotonic Host event order used to interleave messages and tool cards. */
  order?: number;
  stopReason?: string;
}

export interface SakuraToolCardState {
  id: string;
  name: string;
  args: JsonValue;
  result?: JsonValue;
  status: SakuraToolStatus;
  expanded: boolean;
  /** Monotonic Host event order used to interleave messages and tool cards. */
  order?: number;
}

export interface SakuraQueueState {
  steering: string[];
  followUp: string[];
}

export interface SakuraWorkingState {
  visible: boolean;
  message?: string;
  indicator?: string;
}

export interface SakuraNotice {
  level: "info" | "warning" | "error";
  message: string;
}

export interface SakuraTuiState {
  messages: SakuraTranscriptMessage[];
  tools: SakuraToolCardState[];
  queue: SakuraQueueState;
  session?: SessionSnapshot;
  model?: ModelSnapshot;
  task?: TaskSnapshot;
  sessionTree: SessionTreeNodeSnapshot[];
  attachments: ImageAttachment[];
  status: Record<string, string | undefined>;
  working: SakuraWorkingState;
  isStreaming: boolean;
  thinkingLevel?: Extract<HostEvent, { type: "thinking_level_changed" }> ["level"];
  thinkingVisible: boolean;
  notice?: SakuraNotice;
}

export function initialTuiState(): SakuraTuiState {
  return {
    messages: [],
    tools: [],
    queue: { steering: [], followUp: [] },
    status: {},
    working: { visible: false },
    sessionTree: [],
    attachments: [],
    isStreaming: false,
    thinkingVisible: true,
  };
}

export function reduceTuiEvent(state: SakuraTuiState, event: HostEvent): SakuraTuiState {
  switch (event.type) {
    case "runtime_ready":
      {
        const { notice: _notice, ...stateWithoutNotice } = state;
      return {
        ...stateWithoutNotice,
        session: event.session,
        ...(event.model === undefined ? {} : { model: event.model }),
      };
      }
    case "model_changed":
      return { ...state, model: event.model };
    case "task_snapshot":
      return { ...state, task: event.task };
    case "session_tree":
      return { ...state, sessionTree: [...event.nodes] };
    case "clipboard_pasted":
      return event.attachment === undefined || state.attachments.some((attachment) => attachment.path === event.attachment!.path)
        ? state
        : { ...state, attachments: [...state.attachments, event.attachment] };
    case "image_attachments_cleared":
      return state.attachments.length === 0 ? state : { ...state, attachments: [] };
    case "message_started":
      return upsertMessage(state, {
        id: event.messageId,
        role: event.role,
        markdown: event.text,
        streaming: event.streaming,
        order: event.eventId,
      });
    case "assistant_delta":
      return appendAssistantDelta(state, event.messageId, event.delta, event.eventId);
    case "message_final":
      return finalizeMessage(state, event.messageId, event.stopReason);
    case "tool_start":
      return upsertTool(state, {
        id: event.toolCallId,
        name: event.name,
        args: event.args,
        status: "running",
        expanded: false,
        order: event.eventId,
      });
    case "tool_update":
      return updateTool(state, event.toolCallId, { result: event.result });
    case "tool_end":
      return updateTool(state, event.toolCallId, {
        result: event.result,
        status: event.isError ? "error" : "complete",
      });
    case "queue_changed":
      return {
        ...state,
        queue: { steering: [...event.steering], followUp: [...event.followUp] },
      };
    case "agent_started":
      return { ...state, isStreaming: true, working: { ...state.working, visible: true } };
    case "agent_settled":
      return { ...state, isStreaming: false, working: { ...state.working, visible: false } };
    case "working_changed":
      return {
        ...state,
        working: {
          visible: event.visible ?? state.working.visible,
          ...(event.message === undefined ? {} : { message: event.message }),
          ...(event.indicator === undefined ? {} : { indicator: event.indicator }),
        },
      };
    case "status_changed":
      return { ...state, status: { ...state.status, [event.key]: event.text } };
    case "thinking_level_changed":
      return { ...state, thinkingLevel: event.level };
    case "session_info_changed":
      return state.session === undefined
        ? state
        : { ...state, session: { ...state.session, ...(event.name === undefined ? {} : { title: event.name }) } };
    case "notification":
      return { ...state, notice: { level: event.level, message: event.message } };
    case "diagnostic":
      return { ...state, notice: { level: event.level, message: event.message } };
    default:
      return state;
  }
}

export function toggleToolsExpanded(state: SakuraTuiState): SakuraTuiState {
  const expanded = state.tools.some((tool) => !tool.expanded);
  return { ...state, tools: state.tools.map((tool) => ({ ...tool, expanded })) };
}

export function toggleToolExpanded(state: SakuraTuiState, toolCallId: string): SakuraTuiState {
  return {
    ...state,
    tools: state.tools.map((tool) => tool.id === toolCallId ? { ...tool, expanded: !tool.expanded } : tool),
  };
}

export function toggleThinkingVisible(state: SakuraTuiState): SakuraTuiState {
  return { ...state, thinkingVisible: !state.thinkingVisible };
}

export function queuedText(state: SakuraTuiState): string {
  return [...state.queue.steering, ...state.queue.followUp].filter((item) => item.trim()).join("\n\n");
}

function upsertMessage(state: SakuraTuiState, message: SakuraTranscriptMessage): SakuraTuiState {
  const existing = state.messages.findIndex((entry) => entry.id === message.id);
  if (existing < 0) return { ...state, messages: [...state.messages, message] };
  const messages = [...state.messages];
  messages[existing] = { ...messages[existing]!, ...message };
  return { ...state, messages };
}

function appendAssistantDelta(state: SakuraTuiState, messageId: string, delta: string, order: number): SakuraTuiState {
  const existing = state.messages.findIndex((message) => message.id === messageId);
  if (existing < 0) {
    return {
      ...state,
      messages: [...state.messages, { id: messageId, role: "assistant", markdown: delta, streaming: true, order }],
    };
  }
  const messages = [...state.messages];
  const message = messages[existing]!;
  messages[existing] = { ...message, markdown: `${message.markdown}${delta}`, streaming: true };
  return { ...state, messages };
}

function finalizeMessage(state: SakuraTuiState, messageId: string, stopReason: string | undefined): SakuraTuiState {
  const existing = state.messages.findIndex((message) => message.id === messageId);
  if (existing < 0) return state;
  const messages = [...state.messages];
  const message = messages[existing]!;
  messages[existing] = {
    ...message,
    streaming: false,
    ...(stopReason === undefined ? {} : { stopReason }),
  };
  return { ...state, messages };
}

function upsertTool(state: SakuraTuiState, tool: SakuraToolCardState): SakuraTuiState {
  const existing = state.tools.findIndex((entry) => entry.id === tool.id);
  if (existing < 0) return { ...state, tools: [...state.tools, tool] };
  const tools = [...state.tools];
  tools[existing] = { ...tools[existing]!, ...tool };
  return { ...state, tools };
}

function updateTool(
  state: SakuraTuiState,
  toolCallId: string,
  update: Partial<Pick<SakuraToolCardState, "result" | "status">>,
): SakuraTuiState {
  const existing = state.tools.findIndex((tool) => tool.id === toolCallId);
  if (existing < 0) return state;
  const tools = [...state.tools];
  tools[existing] = { ...tools[existing]!, ...update };
  return { ...state, tools };
}
