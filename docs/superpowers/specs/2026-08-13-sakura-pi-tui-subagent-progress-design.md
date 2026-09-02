# Sakura Pi TUI Subagent 运行态设计

**状态：** 已批准，等待实现计划

**日期：** 2026-08-13

**范围：** 仅改善 Sakura 在 Pi TUI 中运行 `subagents` 工具和 `/subagent` 命令时的可观察性

**前置设计：** `docs/superpowers/specs/2026-08-12-sakura-multi-agent-design.md`

## 1. 背景

Sakura 第一版 Multi-Agent 已能运行只读 Scout、Planner 和 Reviewer，但当前进度反馈不足：

- 自动 `subagents` 工具已有 Pi TUI 自定义渲染和 partial update 通路，但子 Agent 只在 `turn_end` 时上报通用进度。一次模型调用或工具执行较久时，界面没有可见变化。
- 手动 `/subagent` 命令直接等待整个批次完成，期间没有传入 `onEvent`，也没有运行态组件。用户只能在结束后看到通知和结果。
- 已有折叠渲染优先展示模型选择和 Token，反而没有明确展示子 Agent 当前正在读取、搜索、分析还是等待依赖。

这会让正常的长耗时运行表现得像“卡住”。本设计不改变 Multi-Agent 的角色、权限、调度、冻结或结果协议，只补足 Pi TUI 的运行态反馈。

## 2. 目标与成功标准

### 2.1 目标

- 用户无需展开详情，就能知道批次是否仍在运行、已完成多少，以及每个子 Agent 当前在做什么。
- 自动 `subagents` 和手动 `/subagent` 共享同一份视图状态和文案规则。
- 进度更新不泄露隐藏推理、原始模型输出、敏感工具结果或主 Agent 上下文。
- 高频事件经过限流，长时间无事件时仍通过耗时心跳表明进程存活。
- 自动和手动批次都支持批次级取消，并在终态留下清晰记录。

### 2.2 成功标准

1. 启动一个至少持续十秒的 Scout 后，Pi TUI 全程显示当前安全动作和递增耗时。
2. 自动调用在原有 Tool Block 内原地刷新，不向聊天记录追加大量进度消息。
3. 手动调用在编辑器上方显示临时任务卡，完成后清除临时卡并留下可展开的历史结果卡。
4. `Ctrl+O` 展开历史卡后可查看模型、推理等级、轮次、Token、选择理由、摘要和证据。
5. `Esc` 可以取消整个活动批次，所有运行中子会话收到取消信号，最终状态明确显示“已取消”。
6. Sakura OpenTUI 的组件、协议和行为不发生变化。

## 3. 范围

### 3.1 包含

- Pi TUI 中自动 `subagents` Tool Block 的紧凑和展开视图。
- Pi TUI 中手动 `/subagent` 的临时 Widget 与历史 Custom Message。
- 子 Agent Session 事件到安全活动描述的转换。
- 统一视图状态、250ms 更新限流和 1s 耗时心跳。
- 批次级取消、失败、超时、依赖阻塞和清理行为。
- 对应的单元、集成和人工验收测试。

### 3.2 不包含

- Sakura OpenTUI 的组件、状态、JSONL 协议或命令面板改造。
- 单个子 Agent 的取消、重试、重新分配或暂停。
- 新角色、Implementer 写权限或并行代码修改。
- 展示思维链、隐藏推理、原始工具输出或流式回答正文。
- 把进度事件写入主 Agent 模型上下文。
- 改变现有 Multi-Agent 的调度、租约、权限和结果大小限制。

## 4. 选定界面

### 4.1 默认紧凑视图

自动工具块和手动临时卡使用相同的文本布局：

```text
● Subagents  1/3  00:18
  ● Scout · runtime    正在读取 src/pi/runtime.ts     00:18
  ✓ Scout · workflow   找到 4 个相关入口              00:11
  ○ Planner · plan     等待 Scout runtime
```

默认视图始终显示：

- 批次状态、已结束任务数/总任务数、总耗时。
- 每个任务的状态图标、角色和有界任务标识。
- 运行中任务的当前安全动作。
- 运行中或已结束任务的耗时。
- 等待依赖、失败、超时、取消或阻塞的简短原因。

默认视图不显示模型、推理等级、Token、模型选择理由和完整结果，以降低信息密度。

### 4.2 展开视图

用户通过 Pi TUI 原生 `Ctrl+O` 展开 Tool Block 或历史结果卡。每个任务可以增加以下信息：

- tier、模型和推理等级。
- 模型选择理由。
- 完成轮次和 Token 用量。
- 结构化摘要、证据以及失败或超时的详细原因。
- 结果是否被截断。

展开视图仍不显示隐藏推理和原始工具结果。手动任务运行中的 Widget 保持紧凑；任务结束并写入历史卡后才支持展开。

### 4.3 状态和图标

| 状态 | 图标 | 默认文案 |
|---|---:|---|
| queued | `○` | 等待启动或等待依赖 |
| running | `●` | 当前安全动作 |
| completed | `✓` | 有界完成摘要 |
| blocked | `⊘` | 被哪些依赖阻塞 |
| cancelled | `⊘` | 已取消 |
| failed | `✗` | 简短错误原因 |
| timeout | `✗` | 已超时 |

任务行必须按终端可用宽度截断；路径优先保留末尾文件名，不能依靠固定列宽保证布局。

## 5. 自动与手动入口

### 5.1 自动 `subagents`

自动入口继续使用 Pi 原生 Tool Block：

- 工具执行前由 `renderCall` 显示即将运行的任务列表。
- 执行期间由工具的 `context.update` 转发 partial result，`renderResult` 原地刷新紧凑卡片。
- 结束后同一 Tool Block 转为完成、部分完成、失败或取消状态。
- 进度更新只进入渲染层，不增加父级 Tool Result，也不创建额外聊天消息。

父会话的 `AbortSignal` 继续传给 `MultiAgentCoordinator`。用户在父 Agent 运行时按 `Esc`，Pi 终止当前执行，协调器再把取消传播给全部子会话。

### 5.2 手动 `/subagent`

Slash Command 不是 Tool Call，不能直接获得原生 Tool Block。手动入口采用两个阶段：

1. **运行期间：** 使用 `ctx.ui.setWidget` 在编辑器上方放置一个固定 key 的临时紧凑卡片。每次统一视图状态刷新时替换 Widget 内容。
2. **结束后：** 清除 Widget，通过 `pi.sendMessage` 写入 `sakura-subagent-result` Custom Message，并由注册的 Message Renderer 使用与自动工具相同的历史卡样式展示。

手动入口必须向协调器传入与自动入口相同的 `onEvent` 聚合器。运行期间用 `ctx.ui.onTerminalInput` 只在活动批次存在时监听 `Esc`：消费该按键并调用 `cancelActiveBatch`。其他输入原样返回，不影响 Pi 编辑器。

无论完成、失败、超时、取消还是抛出异常，手动入口都必须在 `finally` 中清除 Widget、输入监听器、心跳和限流计时器。

## 6. 统一进度模型

### 6.1 视图状态

Pi 适配层维护一份宿主专用视图状态；领域协调器不依赖 Pi TUI：

```ts
interface SubagentActivityView {
  batchId?: string;
  status: "running" | SubagentBatchStatus;
  startedAt: number;
  updatedAt: number;
  tasks: Array<{
    taskId: string;
    role: SubagentRole;
    label: string;
    status: SubagentStatus;
    activity?: string;
    reason?: string;
    selection?: ModelSelection;
    usage?: SubagentUsage;
    summary?: string;
    evidence?: SubagentEvidence[];
  }>;
}
```

`startedAt` 和 `updatedAt` 用于显示心跳和判断陈旧状态，不进入最终领域结果。`label`、`activity`、`reason`、`summary` 和路径必须经过长度限制和控制字符清理。

### 6.2 数据流

```mermaid
flowchart TD
    Session["子 Agent Session 事件"] --> Mapper["安全活动映射"]
    Mapper --> Progress["统一 Progress Controller"]
    Coordinator["Coordinator 领域事件"] --> Progress
    Heartbeat["1s 耗时心跳"] --> Progress
    Progress --> Throttle["最多每 250ms 发布"]
    Throttle --> Auto["自动: context.update -> Tool Block"]
    Throttle --> Manual["手动: setWidget -> 历史 Custom Message"]
```

职责边界：

- 子 Agent Session 产生细粒度运行事件。
- 安全活动映射器把事件转换为用户可见的简短动作。
- `MultiAgentCoordinator` 仍只处理排队、启动、完成、失败和依赖阻塞等领域事件。
- Progress Controller 聚合两类事件并负责计时、限流、快照与清理。
- 自动与手动发布器只负责把同一个快照送到各自的 Pi TUI 表面。

## 7. 安全活动映射

### 7.1 允许映射的事件

| Session 事件 | 用户可见活动 |
|---|---|
| `tool_execution_start` + `read` | `正在读取 <workspace-relative-path>` |
| `tool_execution_start` + `grep` | `正在搜索 <bounded-pattern>` |
| `tool_execution_start` + `find` | `正在查找 <bounded-pattern>` |
| `tool_execution_start` + `ls` | `正在查看 <workspace-relative-path>` |
| `tool_execution_start` + `inspect_project` | `正在分析项目结构` |
| `tool_execution_start` + `inspect_symbols` | `正在分析符号` |
| `tool_execution_end` | `已完成 <tool-label>`，随后保持到下一个活动 |
| `message_update` | `正在分析…`，不读取或显示正文 |
| `message_end` | `正在整理结果…` |
| `turn_end` | 更新轮次、Token 和耗时 |
| retry 事件 | `正在重试 <attempt>/<max>` |

工具参数必须按工具名称使用白名单提取。未知工具或无法安全解析的参数统一显示 `正在使用 <tool-name>`，不得序列化整个 `args`。`tool_execution_update` 和 `result` 的原始内容不进入活动描述。

### 7.2 路径与文本处理

- 文件路径转换为工作区相对路径；工作区外路径只显示文件名或通用文案。
- 搜索 pattern、任务标识和错误原因移除换行、ANSI、控制字符和已知敏感模式。
- 默认动作文本限制在一行；超出宽度时使用省略号。
- 模型流式文字只作为“仍在分析”的活跃信号，绝不提取或展示文本内容。

## 8. 更新、心跳与清理

### 8.1 更新节奏

- 状态改变立即标记为待发布。
- 连续高频事件合并，最多每 250ms 发布一个新快照。
- 运行期间每 1s 触发一次心跳，刷新批次与运行中任务的耗时。
- 终态绕过限流立即发布，确保最后状态不会丢失。
- Progress Controller 只在视图实际变化时触发 TUI 更新，避免无意义重绘。

### 8.2 资源生命周期

每个批次拥有独立的 Session 订阅、心跳定时器、限流定时器和可选的终端输入监听器。以下任一情况都必须进入相同的幂等清理路径：

- 全部任务完成。
- 批次部分完成或失败。
- 用户取消。
- 批次或任务超时。
- Coordinator、Runner 或渲染发布器抛出异常。
- Pi Session 被销毁或扩展生命周期结束。

清理后不得继续发布旧批次更新，也不得清除新批次使用的 Widget。Widget key 应包含稳定前缀和当前批次标识。

## 9. 取消与异常处理

- 第一版只支持取消整个批次，不提供单任务取消。
- 自动入口使用父 Tool Call 的 `AbortSignal`。
- 手动入口在活动期间将 `Esc` 映射到 `cancelActiveBatch("Cancelled by user")`。
- `cancelActiveBatch` 必须等待活动批次 settled，防止清理完成前启动下一个批次。
- 独立任务失败时，其他无依赖任务继续运行。
- 依赖失败、取消或超时后，后续任务显示为 `blocked` 并列出依赖 ID。
- 用户主动取消不使用错误色；失败和超时使用错误色。
- 错误默认只显示脱敏后的短原因，展开视图再显示允许保留的详细信息。

## 10. 代码边界

预计实现只涉及以下区域，具体文件由实现计划基于现有结构确定：

- `src/pi/multi-agent-session.ts`：订阅更细粒度的 Pi Session 事件并发出安全活动。
- `src/pi/multi-agent-render.ts`：统一紧凑/展开渲染和 Custom Message Renderer。
- `src/pi/multi-agent-commands.ts`：手动 Widget、实时事件、`Esc` 监听和可靠清理。
- `src/sakura/features/multi-agent/types.ts` 与 `tool.ts`：仅在统一活动协议确有需要时进行最小扩展。
- 对应的 `test/multi-agent-*.test.ts`。

明确禁止为本设计修改：

- `src/sakura/tui/opentui/`
- `src/sakura/tui/protocol/`
- OpenTUI host 的事件桥接和命令注册

领域调度器、租约、角色权限和结果规范化应保持独立于 Pi TUI。

## 11. 验证策略

### 11.1 自动测试

- 表驱动测试所有允许的 Session 事件到安全活动文案的映射。
- 断言原始模型文字、原始工具输出、绝对路径、控制字符和敏感值不会进入活动描述。
- 使用可控时钟验证 250ms 限流、1s 心跳和终态立即刷新。
- 验证紧凑与展开视图在不同宽度下截断稳定。
- 验证自动 `subagents` 持续产生 partial updates，且最终快照不丢失。
- 验证手动 `/subagent` 显示、更新和清除 Widget，并写入可渲染的最终 Custom Message。
- 验证自动与手动入口的取消传播。
- 验证完成、失败、超时、取消和异常路径均释放订阅、监听器和计时器。
- 运行现有 Multi-Agent、Pi 工具适配器和完整 Sakura 测试，防止回归。

### 11.2 人工验收

1. 使用 Pi TUI 启动 Sakura。
2. 自动运行一个持续至少十秒的 Scout，确认 Tool Block 全程显示安全动作和递增耗时。
3. 按 `Ctrl+O`，确认能看到模型、推理等级、轮次、Token、选择理由、摘要和证据。
4. 手动运行 `/subagent scout <task>`，确认编辑器上方出现临时卡片，完成后临时卡消失且聊天记录留下结果卡。
5. 再次启动手动和自动批次并按 `Esc`，确认所有子会话停止且终态显示“已取消”。
6. 启动 Sakura OpenTUI，确认其行为与本次改动前一致。

## 12. 最终决策

- 只支持 Pi TUI，不改 Sakura OpenTUI。
- 采用聊天流内紧凑任务卡；默认显示状态、当前动作和耗时，详细信息由 `Ctrl+O` 展开。
- 自动调用使用原生 Tool Block；手动命令使用运行时 Widget，结束后写入历史 Custom Message。
- 自动和手动入口共享统一 Progress Controller。
- 使用 250ms 限流和 1s 心跳减少闪烁并消除“卡住”感。
- 只展示安全活动标签，不展示思维链或原始输出。
- 第一版只支持批次级 `Esc` 取消。
