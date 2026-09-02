# Sakura 工具端口解耦设计

## 背景

当前 `src/pi/` 已经承担 Pi 组合根，但各能力目录中的 `tool.ts` 仍直接导入 Pi 的 `ExtensionAPI` 和 `ExtensionContext`。这使得替换 TUI 或接入另一种 Agent Host 时，需要同时修改业务能力模块。目标是让能力工具只依赖 Sakura 自有的工具端口，Pi 只在适配层完成注册和上下文转换。

## 目标与非目标

### 目标

- 定义与 Pi 无关的 `SakuraToolRegistry`、`SakuraToolDefinition` 和 `SakuraToolExecutionContext`。
- 将所有 Sakura 工具注册函数改为接收 Sakura 工具注册端口。
- 将网络工具所需的提示输入/通知抽象为 Sakura UI 端口。
- 将知识工具所需的 Embedding 解析抽象为 Sakura Embedding 端口。
- 在 `src/pi/` 中提供唯一的 Pi Tool Adapter，把 Sakura 工具定义转换为 Pi 工具定义。
- 保持工具名称、参数 Schema、输出结构、门禁行为和错误语义不变。

### 非目标

- 本阶段不替换 Pi `InteractiveMode` 或 `pi-tui`。
- 本阶段不拆分 `TaskCoordinator`，不改变持久化 JSON 格式。
- 本阶段不升级 Pi 依赖，不引入事件总线或依赖注入框架。

## 目标结构

```text
src/core/ports/
└── tool.ts                 # Sakura 工具端口和无宿主执行上下文

src/pi/
└── tool-adapter.ts         # Pi ExtensionAPI -> SakuraToolRegistry

src/*/tool.ts               # 只依赖 SakuraToolRegistry 和领域服务
```

依赖方向固定为：

```text
Pi ExtensionAPI
       ↓
src/pi/tool-adapter.ts
       ↓
src/core/ports/tool.ts
       ↓
Sakura capability tools -> workflow / filesystem / network / index
```

## 端口设计

```ts
export interface SakuraToolExecutionContext {
  readonly signal?: AbortSignal;
  readonly ui: SakuraToolUiPort;
  readonly embeddings: SakuraToolEmbeddingPort;
}

export interface SakuraToolUiPort {
  readonly hasUI: boolean;
  notify(message: string, level: "info" | "warning" | "error"): void;
  input(prompt: string, placeholder?: string): Promise<string | undefined>;
}

export interface SakuraToolEmbeddingPort {
  resolve(): Promise<SakuraEmbeddingProvider | undefined>;
}

export interface SakuraToolDefinition<TParameters = unknown, TDetails = unknown> {
  name: string;
  label: string;
  description: string;
  parameters: unknown;
  executionMode?: "sequential" | "parallel";
  execute(input: {
    toolCallId: string;
    params: TParameters;
    context: SakuraToolExecutionContext;
  }): Promise<SakuraToolResult<TDetails>>;
}

export interface SakuraToolRegistry {
  registerTool<TParameters, TDetails>(definition: SakuraToolDefinition<TParameters, TDetails>): void;
}
```

`SakuraToolDefinition.execute` 不暴露 Pi 的 `ExtensionContext`、`onUpdate` 或模型注册表。宿主差异通过端口能力显式注入；AbortSignal 仍由执行上下文保留，供文件扫描和网络请求取消。

## Pi 适配策略

`src/pi/tool-adapter.ts` 对每个 Sakura 工具做以下转换：

1. 保留 `name`、`label`、`description`、`parameters` 和 `executionMode`。
2. 将 Pi 的 `execute(toolCallId, params, signal, onUpdate, ctx)` 转换为 Sakura 的 `{ toolCallId, params, context }`。
3. 把 Pi `ctx.ui` 转换为 `SakuraToolUiPort`。
4. 把 Sakura Runtime 提供的 Embedding resolver 转换为 `SakuraToolEmbeddingPort`。
5. 不改变工具返回值，避免影响现有 Pi 输出和测试。

## 错误与兼容性

- 工具业务异常继续由工具自身转换为现有的 `isError` 结果或抛出原有错误。
- 没有 UI 时，`hasUI=false`，`input()` 返回 `undefined`；Tavily 首次配置继续返回原有官方配置提示。
- 没有 Embedding 配置时，`resolve()` 返回 `undefined`，知识库继续使用关键词检索。
- 旧的工具名称、Schema、注册顺序和兼容导出保持不变。

## 验证方案

- 先增加 Fake Registry 测试，验证工具定义可在无 Pi 类型的宿主中注册和执行。
- 增加 Pi Adapter 测试，验证 Pi 上下文被转换为 Sakura 端口，且 UI/Embedding 能力可用。
- 用源码检查确认 `src/*/tool.ts` 不再导入 Pi SDK。
- 执行 `pnpm check`、`pnpm build` 和完整测试集。
