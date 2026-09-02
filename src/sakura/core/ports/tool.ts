export interface SakuraToolTextContent {
  type: "text";
  text: string;
}

export interface SakuraToolImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export type SakuraToolContent = SakuraToolTextContent | SakuraToolImageContent;

export interface SakuraToolResult<TDetails = unknown> {
  content: SakuraToolContent[];
  details?: TDetails;
  isError?: boolean;
}

export interface SakuraToolUiPort {
  readonly hasUI: boolean;
  notify(message: string, level: "info" | "warning" | "error"): void;
  input(prompt: string, placeholder?: string): Promise<string | undefined>;
}

export interface SakuraEmbeddingProvider {
  readonly model: string;
  readonly dimensions?: number;
  readonly batchSize?: number;
  embed(texts: readonly string[], signal?: AbortSignal): Promise<readonly number[][]>;
}

export interface SakuraToolEmbeddingPort {
  resolve(): Promise<SakuraEmbeddingProvider | undefined>;
}

export interface SakuraToolExecutionContext {
  readonly signal?: AbortSignal;
  readonly ui: SakuraToolUiPort;
  readonly embeddings: SakuraToolEmbeddingPort;
  readonly model: {
    current: string | undefined;
    thinking: string | undefined;
    available: string[];
  };
  update<TDetails>(partial: SakuraToolResult<TDetails>): void;
}

export interface SakuraToolExecutionInput<TParameters> {
  readonly toolCallId: string;
  readonly params: TParameters;
  readonly context: SakuraToolExecutionContext;
}

export interface SakuraToolDefinition<TParameters = unknown, TDetails = unknown> {
  name: string;
  label: string;
  description: string;
  parameters: unknown;
  executionMode?: "sequential" | "parallel";
  execute(input: SakuraToolExecutionInput<TParameters>): Promise<SakuraToolResult<TDetails>>;
}

export interface SakuraToolRegistry {
  registerTool<TParameters = unknown, TDetails = unknown>(definition: SakuraToolDefinition<TParameters, TDetails>): void;
}
