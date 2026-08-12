# Sakura Multi-Agent 第一版设计

**状态：** 已批准，等待实现计划

**日期：** 2026-08-12

**范围：** Sakura 进程内、只读子 Agent 协作能力

**相关架构：** `src/sakura/` 领域层、`src/pi/` Pi 适配层、现有任务工作流与持久化冻结机制

## 1. 背景

Sakura 当前只有一个主 AgentSession。主 Agent 负责理解需求、探索代码、制定计划、修改文件、运行验证和交付 Git 结果。复杂任务中，探索、规划和审查会竞争同一个上下文窗口，也无法并行完成互不依赖的只读工作。

第一版 Multi-Agent 的目标不是建立一个可自由组队的 Agent 平台，而是增加一个边界清晰、可中断、可观察的只读协作层：主 Agent 可以委派 Scout、Planner、Reviewer 三类子任务，但仍是唯一拥有写权限和工作流决策权的 Agent。

## 2. 目标与成功标准

### 2.1 目标

- 支持主 Agent 自动委派，也支持用户手动运行单个子 Agent。
- 最多并行运行三个彼此独立的只读子任务。
- 用依赖图表达“先探索、后规划”等有限协作关系。
- 为每个子任务自动选择模型和推理等级，并允许用户显式覆盖。
- 在 Pi TUI 中展示实时状态、模型选择、耗时、用量和结构化结果。
- 子 Agent 运行期间可靠冻结主 Agent 的所有修改能力。
- 子 Agent 失败、超时、取消或进程崩溃时保持工作区安全且结果可追踪。

### 2.2 成功标准

第一版完成时，应能演示以下完整场景：

1. 主 Agent 创建两个并行 Scout 和一个依赖它们的 Planner。
2. 两个 Scout 使用独立上下文并行读取代码。
3. Planner 只在两个 Scout 完成后启动，并只收到它们的结构化结果。
4. Pi TUI 在同一个 `subagents` 工具块内持续更新三行状态。
5. 批次运行期间，主 Agent 的修改、写入和 Bash 修改路径均被阻止。
6. 主 Agent 最终只收到一个有长度上限的结构化 Tool Result，并据此决定下一步。
7. 任一子任务失败不会取消无依赖的其他任务，但其依赖任务会被标记为阻塞。

## 3. 范围

### 3.1 第一版包含

- 固定角色：Scout、Planner、Reviewer。
- 临时、进程内、相互隔离的 Pi AgentSession。
- 自动和手动两种调用方式。
- 最大六个任务的有向无环依赖图，最大并发数为三。
- 基于角色和任务难度的模型、推理等级选择。
- 只读工具白名单。
- 持久化、失败即关闭的修改冻结租约。
- 结构化通信、结果校验、路径规范化、脱敏和长度限制。
- Pi TUI 折叠/展开渲染、流式进度和取消传播。
- Trace、超时、预算限制及崩溃恢复。

### 3.2 第一版不包含

- Implementer 子 Agent 或任何子 Agent 写代码能力。
- Git worktree、补丁生成、补丁导入或并行合并。
- 子 Agent 之间直接发消息、共享邮箱、认领任务或团队自治。
- 自定义角色、自定义系统提示词或自定义工具权限。
- 跨批次持久化子 Agent 上下文。
- 子 Agent 加载外部 Pi Extension。
- 子 Agent 访问互联网。
- 用子 Agent 的输出代替用户批准、计划门禁、审查门禁或 Git 交付授权。

## 4. 角色与权限

### 4.1 Scout

Scout 负责定位事实：相关文件、符号、依赖、调用路径、现有测试和约束。它可以提出风险或探索建议，但不负责形成最终实现计划。

允许的能力：

- 定向读取文件。
- 搜索文件名、文本、符号和项目结构。
- 查询 Sakura 已提供的只读项目知识能力。

### 4.2 Planner

Planner 在需求已经确认后，根据任务说明、相关文件和可选的 Scout 结构化结果形成实现建议。它不能调用 `submit_plan`，也不能改变任务阶段。

Planner 允许使用与 Scout 相同的只读能力，但应优先消费 `priorResults`，避免重复进行大范围探索。

### 4.3 Reviewer

Reviewer 只在存在不可变 Diff 快照时运行。它根据需求、计划步骤、Diff 和定向代码读取发现正确性、回归、安全性和测试覆盖问题。

Reviewer 不能调用 `submit_review`，不能修复问题，也不能读取运行期间继续变化的隐式 Diff。协调器在启动 Reviewer 前生成并绑定一次 Diff 快照。

### 4.4 主 Agent

主 Agent 是唯一可以执行以下操作的参与者：

- 修改或创建工作区文件。
- 执行可能改变工作区或外部状态的 Bash 命令。
- 提交正式计划或审查结论。
- 改变 Sakura 任务阶段。
- 执行 Git 提交、推送、合并或其他交付操作。
- 根据子 Agent 结果决定下一步。

角色隔离由宿主工具白名单强制执行，不能只依赖提示词。

## 5. 架构

### 5.1 选定方案

第一版采用进程内协调器和临时 Pi AgentSession。Sakura 复用 `pi-coding-agent` 的 Agent Loop、模型调用、流式事件和取消机制，不复制 Agent Loop，也不启动 Pi CLI 子进程。

```mermaid
flowchart LR
    Main["主 AgentSession"] -->|"subagents Tool Call"| Adapter["Pi Tool Adapter"]
    Adapter --> Coordinator["MultiAgentCoordinator"]
    Coordinator --> Freeze["Mutation Freeze Port"]
    Coordinator --> Scheduler["DAG Scheduler"]
    Scheduler --> S1["临时 Scout Session"]
    Scheduler --> S2["临时 Scout Session"]
    S1 --> Normalize["Result Normalizer"]
    S2 --> Normalize
    Normalize --> P["临时 Planner Session"]
    P --> Normalize
    Normalize --> Coordinator
    Coordinator -->|"onUpdate"| Renderer["Pi TUI Renderer"]
    Coordinator -->|"单个 Tool Result"| Main
```

### 5.2 模块边界

新增与 Pi 宿主无关的领域代码放在：

```text
src/sakura/features/multi-agent/
  coordinator.ts
  scheduler.ts
  difficulty.ts
  policy.ts
  schemas.ts
  config.ts
  result-normalizer.ts
  trace.ts
```

具体文件可在实现计划中按现有项目约定收敛，但依赖方向必须保持：

- `src/sakura/features/multi-agent/` 定义角色、任务图、策略、冻结端口、事件和结果协议。
- `src/pi/` 创建临时 AgentSession、适配 Pi 工具和事件，并实现 Pi TUI 渲染。
- Multi-Agent 不并入现有 `TaskCoordinator`；两者通过显式的修改冻结端口协作。
- 子任务图只属于当前批次状态与 Trace，不写入主 TaskPlan；主 TaskPlan 仍最多只有一个 `in_progress` 步骤。

### 5.3 核心组件

- `MultiAgentCoordinator`：校验请求、获取冻结租约、调度子任务、聚合事件、规范化结果、释放租约。
- `SubagentScheduler`：校验并执行有向无环图，执行并发、依赖和取消规则。
- `DifficultyClassifier`：从结构化任务特征得出 Light、Standard 或 Deep。
- `ModelSelector`：按明确优先级选择模型和推理等级。
- `ChildSessionFactory`：由 Pi 适配层提供，创建禁用外部 Extension 的临时 AgentSession。
- `MutationFreezePort`：复用并扩展现有持久化冻结能力，提供批次租约。
- `ResultNormalizer`：校验 schema、规范化路径、脱敏、截断并生成父级结果。
- `MultiAgentRenderer`：使用 Pi TUI 的渲染基础设施显示 Sakura 定义的状态。

## 6. 调用方式与阶段门禁

### 6.1 自动调用

主 Agent 获得一个 `subagents` 工具。一次调用提交一个批次，其中包含一个或多个任务及其依赖。该工具不是通用 Agent 创建器，只接受三个固定角色和固定 schema。

阶段门禁如下：

| 角色 | 允许阶段 | 额外条件 |
|---|---|---|
| Scout | 需求澄清、需求已确认、实现中 | 任务未完成或取消 |
| Planner | 需求已确认及之后 | 已存在确认后的需求集合 |
| Reviewer | 实现中或审查阶段 | 已生成不可变 Diff 快照 |

任务完成或取消后不得创建新的子 Agent。

### 6.2 手动调用

用户可使用：

```text
/subagent scout <task> [--tier <tier>] [--model <model>] [--thinking <level>]
/subagent planner <task> [--tier <tier>] [--model <model>] [--thinking <level>]
/subagent reviewer <task> [--tier <tier>] [--model <model>] [--thinking <level>]
```

三个覆盖参数均可省略；一旦提供，就必须通过模型与 Provider 能力校验。手动调用仍执行相同的阶段、权限、模型选择、冻结和资源限制。完成后使用与自动调用相同的渲染器展示结果，并通过自定义消息以 `deliverAs: "nextTurn"` 注入主会话。它会在用户下一次输入时进入主 Agent 上下文，但不会自动触发主 Agent 新一轮执行。

## 7. 任务图与调度

### 7.1 请求协议

```ts
type SubagentRole = "scout" | "planner" | "reviewer";
type SubagentTier = "light" | "standard" | "deep";

interface SubagentTask {
  id: string;
  role: SubagentRole;
  task: string;
  dependsOn?: string[];
  scope?: {
    paths?: string[];
    requirementIds?: string[];
    planStepId?: string;
  };
  suggestedTier?: SubagentTier;
}

interface SubagentBatchRequest {
  tasks: SubagentTask[];
}
```

协调器在获取冻结租约前完成以下纯校验：

- 任务数为 1 到 6。
- `id` 在批次内唯一。
- 角色有效。
- 所有依赖指向同批次任务。
- 依赖图无环。
- 角色满足当前任务阶段门禁。
- Reviewer 已绑定 Diff 快照。

### 7.2 调度规则

- 最大同时运行三个任务。
- 入度为零的任务按请求顺序进入就绪队列。
- 某任务仅在全部依赖成功完成后进入就绪队列。
- 依赖失败、取消或超时后，该任务标记为 `blocked`，不会启动会话。
- 一个任务失败不取消与它无依赖关系的任务。
- 批次结束状态为 `completed`、`partial`、`failed` 或 `cancelled`。
- 不允许子 Agent 再调用 `subagents`，从结构上阻止递归委派。

每个开始执行的任务获得全新的临时 AgentSession。会话之间不共享消息数组、工具状态或未规范化模型输出，批次结束后统一销毁。

## 8. 主子 Agent 通信

`MultiAgentCoordinator` 是唯一通信中介。主子 Session 不共享消息数组，子 Agent 之间也不直接通信。

### 8.1 Task Envelope

协调器为每个子任务构造 Task Envelope，内容仅包括：

- 角色和明确任务。
- 允许读取的工作区根与路径范围。
- 需求 ID、当前计划步骤或 Reviewer Diff 快照引用。
- 已完成依赖的结构化 `SubagentResult[]`，记为 `priorResults`。
- 固定输出 schema。
- 回合、时间、Token 和输出长度限制。

Planner 可以接收依赖 Scout 的 `priorResults`，但不会收到 Scout 的完整对话历史、原始工具输出或隐藏推理。

### 8.2 运行中事件

临时 AgentSession 的事件由协调器转换为稳定的领域事件：

```ts
type SubagentEvent =
  | { type: "queued"; taskId: string }
  | { type: "started"; taskId: string; selection: ModelSelection }
  | { type: "progress"; taskId: string; summary: string; usage: Usage }
  | { type: "completed"; taskId: string; result: SubagentResult }
  | { type: "failed"; taskId: string; reason: string }
  | { type: "blocked"; taskId: string; dependencyIds: string[] };
```

这些事件经过过滤和压缩后通过 Pi 工具的 `onUpdate` 只用于 TUI 观察，不写入主 Agent 模型上下文。这样可避免每次进度刷新消耗父级上下文或影响其决策。

### 8.3 最终结果

```ts
interface SubagentResult {
  taskId: string;
  role: SubagentRole;
  status: "completed" | "failed" | "cancelled" | "timeout" | "blocked";
  summary: string;
  evidence: Array<{
    file: string;
    symbol?: string;
    reason: string;
  }>;
  risks: string[];
  recommendations: string[];
  usage: {
    turns: number;
    tokens: number;
    elapsedMs: number;
  };
  selection: {
    tier: SubagentTier;
    model: string;
    thinking: string;
    reason: string;
  };
}
```

每个子结果最多 16 KiB，整个父级批次结果最多 48 KiB。规范化器必须：

- 严格校验 schema，丢弃未知字段。
- 将文件路径转为工作区相对路径，并拒绝逃逸工作区的路径。
- 移除凭据、环境变量值和已知敏感模式。
- 截断过长文本并明确记录 `truncated: true`。
- 只向主 Agent 返回摘要、证据、风险、建议、用量和选择信息。

主 Agent 最终只收到一个普通 Tool Result。该结果是参考材料，不产生任何工作流批准。

## 9. 难度、模型和推理等级

### 9.1 难度分级

宿主使用确定性规则评估任务，而不是让主 Agent自由指定最终档位。特征包括：

- 涉及的文件、模块和依赖数量。
- 需求是否含糊或存在多个解释。
- 是否跨领域层、宿主层、持久化层或 UI 层。
- 是否涉及安全、并发、认证、数据库或迁移。
- Reviewer 的 Diff 大小与语义影响。
- 完成结论所需的证据深度。

分类结果为 Light、Standard 或 Deep。主 Agent 的 `suggestedTier` 只是一项输入，宿主可根据风险向上调整；手动调用中的用户显式覆盖除外。

### 9.2 选择优先级

从高到低：

1. 用户在本次手动调用中的显式覆盖。
2. 角色策略强制档位。
3. 自动难度分类结果。
4. 角色默认档位。
5. 当前主 Agent 使用的模型和推理等级。

某档位未配置时回退到主 Agent 模型。用户明确配置但当前 Provider 不支持的模型或推理等级必须返回可见错误，不能静默换成其他模型。

### 9.3 配置

配置文件为 `~/.sakura/agent/multi-agent.json`：

```json
{
  "version": 1,
  "enabled": true,
  "limits": {
    "concurrency": 3,
    "maxTasks": 6,
    "batchTimeoutSeconds": 300
  },
  "roles": {
    "scout": {
      "defaultTier": "light",
      "tiers": {
        "light": { "model": "inherit", "thinking": "low" },
        "standard": { "model": "inherit", "thinking": "medium" },
        "deep": { "model": "inherit", "thinking": "high" }
      }
    },
    "planner": {
      "defaultTier": "standard",
      "tiers": {}
    },
    "reviewer": {
      "defaultTier": "standard",
      "tiers": {}
    }
  }
}
```

`inherit` 表示使用主 Agent 当前模型。用户只能配置模型、推理等级和资源限制，不能修改角色提示词或工具权限。配置加载时校验版本、字段、模型标识和推理等级。并发数只能设为 1 到 3，任务数只能设为 1 到 6，其余限制也只能低于内建硬上限。

## 10. 只读工具策略

子 Agent 的工具集合在创建会话时由宿主构造，不从主会话复制全部工具：

| 能力 | Scout | Planner | Reviewer |
|---|---:|---:|---:|
| 定向文件读取 | 是 | 是 | 是 |
| 文件/文本/符号搜索 | 是 | 是 | 是 |
| 项目树与只读知识查询 | 是 | 是 | 是 |
| 不可变 Diff 快照 | 否 | 否 | 是 |
| edit/write | 否 | 否 | 否 |
| 通用 bash | 否 | 否 | 否 |
| Git 写操作 | 否 | 否 | 否 |
| 工作流/记忆写入 | 否 | 否 | 否 |
| 外部 Extension | 否 | 否 | 否 |
| 递归委派 | 否 | 否 | 否 |

第一版不向子 Agent 提供通用 Bash。若某项只读检查未来必须通过命令完成，应新增参数化、可审计的专用只读工具，而不是开放 Shell。

## 11. 修改冻结与一致性

### 11.1 冻结范围

任何自动或手动子 Agent 批次开始前，协调器都必须获取持久化批次租约。租约存续期间，主 Agent 的以下能力被统一阻止：

- edit、write 和其他文件修改工具。
- 可改变文件、Git、任务状态或外部状态的 Bash 路径。
- 计划、审查、任务阶段和持久化记忆写入。

读取和 TUI 观察可以继续。冻结不依赖子 Agent 是否实际拥有写工具；它用于保证子 Agent 看到的主工作区不会被主 Agent 同时改变。

### 11.2 生命周期

```text
校验批次
  -> 持久化冻结租约
  -> 创建并运行临时会话
  -> 等待所有任务 completed/failed/cancelled/timeout/blocked
  -> 写入最终 Trace
  -> 释放冻结租约
  -> 返回父级 Tool Result
```

- 获取或持久化冻结租约失败：不得创建任何子会话，并保持修改阻塞。
- 正常错误、超时和用户取消：先终止并等待所有子会话 settled，再写 Trace 并释放租约。
- 进程崩溃：租约留存。下次启动检测为 stale lease 后进入阻塞恢复状态，禁止自动释放和继续修改，要求用户明确执行恢复操作。

租约至少记录批次 ID、任务 ID、创建时间、进程标识和状态，保证恢复提示能说明被冻结的原因。

## 12. 资源限制

内建硬上限：

| 项目 | Light | Standard | Deep |
|---|---:|---:|---:|
| 最大回合 | 4 | 8 | 12 |
| 单任务超时 | 60 秒 | 120 秒 | 240 秒 |
| Token 上限 | 32k | 96k | 192k |

批次公共上限：

- 最大任务数：6。
- 最大并发数：3。
- 批次超时：5 分钟。
- 单个结构化结果：16 KiB。
- 父级聚合结果：48 KiB。

Token 用量定义为 Provider 通过 Pi 报告的 input、output、cache read 和 cache write Token 之和。Sakura 在每次模型响应或 Agent 回合结束后检查累计用量；无法在 Provider 正在生成一个响应的中途精确切断。因此 Token 上限是回合边界上的强制上限，当前响应可能带来一次可观测的超额，随后必须立即停止该任务并标记原因。

时间、并发、任务数和结果长度为不可突破的硬限制。用户配置只能降低这些上限。

## 13. 错误、超时与取消

- **单任务失败：** 无依赖任务继续；依赖该任务的后续任务标记 `blocked`；批次通常为 `partial`。
- **模型/API 临时错误：** 只使用 Pi 原生临时重试和 Sakura 已存在的确定性回退规则；重试后仍失败则返回明确原因。
- **超时或预算耗尽：** 中止该会话；若已有通过 schema 校验的部分结果则保留并标记为部分，否则只返回失败摘要；依赖任务阻塞。
- **用户取消：** Pi 父工具的 AbortSignal 传播到协调器和所有运行会话；取消待运行任务，等待运行会话 settled，写 Trace 后释放租约。
- **`/sakura-cancel`：** 优先取消活动子批次并完成上述清理，再继续现有主任务取消流程。
- **冻结持久化失败：** 不启动批次，不开放修改能力。
- **进程崩溃：** 下次启动根据 stale lease 进入人工恢复，而非假定子任务已经安全结束。

## 14. Pi TUI 表现

Pi TUI 提供工具块重绘、主题、Markdown、Loader 和折叠控制；Sakura 定义子 Agent 的状态、文案、行布局和聚合事件。

自动批次在主对话中只显示一个 `subagents` Tool Call：

```text
◆ subagents  2/3 completed  01:18
  ✓ Scout    查找运行时入口       18s  12k  Light · model-x · low
  ● Planner  形成最小实现方案     31s  24k  Standard · model-y · medium
  ✓ Scout    定位测试与门禁       22s  15k  Light · model-x · low
```

- 默认折叠，仅显示摘要和每个任务的一行状态。
- `Ctrl+O` 展开后显示任务说明、选择原因、证据、风险、失败信息和截断提示。
- `onUpdate` 推送排队、运行、用量和完成状态，触发同一工具块重绘。
- `Esc` 触发的父工具取消必须传播到整个批次。
- 终态仍保留角色、耗时、用量、档位、模型、推理等级和选择原因，便于审计。
- 手动 `/subagent` 使用相同渲染器，不建立第二套 UI。

需要扩展现有 Pi 工具适配层，使其保留 `onUpdate`，并暴露 `renderCall` 与 `renderResult`；不能把这些信息丢弃后再由领域层模拟终端输出。

## 15. 命令与操作界面

第一版提供：

```text
/subagent scout <task> [--tier <tier>] [--model <model>] [--thinking <level>]
/subagent planner <task> [--tier <tier>] [--model <model>] [--thinking <level>]
/subagent reviewer <task> [--tier <tier>] [--model <model>] [--thinking <level>]
/sakura-agents status
/sakura-agents on
/sakura-agents off
/sakura-agents set <role> <tier> <model> <thinking>
/sakura-agents clear <role> <tier>
```

`status` 展示启用状态、有效限制、三个角色的档位映射和当前活动批次。`set` 写入用户配置前必须验证角色、档位、模型和推理等级。`off` 不得强行跳过活动批次清理；存在活动批次时先按取消流程收敛。

## 16. Trace 与可审计性

每个批次写入一条稳定 Trace，至少包含：

- 批次 ID、调用来源（自动或手动）、开始/结束时间和最终状态。
- 任务图、角色、作用域和依赖关系。
- 每个任务的档位、模型、推理等级和选择原因。
- 状态转换、回合、Token、耗时、超时和取消原因。
- 结构化结果是否通过校验、是否脱敏或截断。
- 冻结租约的获取、释放或 stale 状态。

Trace 不保存隐藏推理、完整子会话历史、凭据或未经脱敏的原始工具输出。

## 17. 安全边界

- 工具白名单和阶段门禁由 Sakura 宿主校验，模型提示词不是安全边界。
- 子会话固定 `noExtensions: true`，不得继承用户安装的 Pi Extension。
- 所有路径先解析到工作区根，拒绝路径穿越、符号链接逃逸和工作区外读取。
- Diff 快照不可变，并绑定 Reviewer 任务 ID 和批次 ID。
- 进度文本和最终结果在进入 TUI 或父上下文前都执行脱敏与长度限制。
- 子 Agent 的任何建议均不改变主任务状态，也不构成用户批准。
- 修改冻结失败时采取 fail-closed：宁可阻止进度，也不允许主子并发观察不同工作区状态。

## 18. 测试策略与验收

自动测试使用 fake Provider，不调用付费模型。至少覆盖：

### 18.1 单元测试

- 三个角色的工具白名单与禁止项。
- 难度分类边界和模型选择优先级。
- 配置版本、范围、模型和推理等级校验。
- 未知依赖、重复 ID、环和角色阶段门禁。
- 结果 schema、工作区路径规范化、脱敏和长度截断。
- Token、回合、时间和结果大小限制。

### 18.2 集成测试

- 三个 Scout 同时就绪时并发数不超过三。
- 多个 Scout 并行完成后 Planner 才开始。
- Planner 只收到结构化 `priorResults`，不收到子会话历史。
- Reviewer 没有 Diff 时被拒绝，有不可变 Diff 时可运行。
- 批次期间主 Agent 的所有修改路径均失败关闭。
- 单任务失败后无依赖任务继续、依赖任务阻塞、批次为 partial。
- 超时、用户取消和 stale lease 恢复路径都写 Trace 并保持冻结一致性。
- 手动命令通过 `nextTurn` 注入结果且不自动触发主 Agent。
- 临时会话批次结束后销毁，不能在下一批复用。

### 18.3 Pi TUI 测试

- `onUpdate` 驱动同一工具块局部刷新。
- 折叠与 `Ctrl+O` 展开的字段完整且稳定。
- 成功、partial、failed、cancelled 和 timeout 状态可区分。
- 模型、推理等级、选择原因、用量、耗时和截断提示正确显示。
- `Esc` 和 `/sakura-cancel` 都传播取消并完成租约清理。

### 18.4 回归验证

- 运行 Multi-Agent 新增测试。
- 运行现有 Sakura 单元、集成和 TUI 测试。
- 运行类型检查、构建和仓库既有完整检查命令。
- 确认关闭 Multi-Agent 时现有单 Agent 行为不变。

## 19. 被否决的方案

### 19.1 启动 Pi CLI 子进程

Pi 的示例可以通过子进程运行 subagent，但 Sakura 第一版需要共享取消、冻结、配置、Trace 和 TUI 更新。子进程会增加协议、环境和生命周期管理成本，因此不采用。

### 19.2 外部 Worker 服务

外部服务有利于跨机器扩展，但第一版只有最多三个只读任务。引入队列、认证、部署和远程状态恢复超出需求。

### 19.3 Agent Team

子 Agent 直接通信、共享任务池和自治认领会显著扩大状态空间与安全边界。第一版只需要主 Agent 经协调器进行星型通信。

### 19.4 将 Multi-Agent 放入 TaskCoordinator

主任务工作流与临时子任务图的生命周期不同。把两者放入同一个协调器会混合阶段门禁、任务持久化和子会话调度，因此使用独立 `MultiAgentCoordinator` 和显式冻结端口。

## 20. 后续阶段：Implementer

Implementer 明确不进入第一版。未来若加入，应另行设计并批准以下能力：

- 主 Agent 证明任务文件集合互不重叠，并为每个 Implementer 分配独立 Git worktree。
- 子 Agent 只在自己的 worktree 修改被授权的文件。
- 子 Agent 返回可审查的提交或补丁及验证证据，不直接合并主工作区。
- 主 Agent 串行导入结果、解决隐藏共享依赖、运行完整测试并发起 Reviewer。
- 明确冲突、失败回滚、依赖锁文件、生成文件和跨任务测试的处理规则。

只有真正独立的任务才可能通过并行 Implementer 提升效率；文件不重叠并不等于语义、接口或测试没有共享依赖。该阶段需要独立规范，不能通过放宽本设计的只读白名单直接实现。

## 21. 实现顺序约束

后续实现计划应按以下依赖顺序拆分并逐步验证：

1. 领域 schema、配置、策略和 DAG 校验。
2. 修改冻结批次租约与恢复行为。
3. Pi 临时会话工厂和只读工具集合。
4. 调度、通信、结果规范化和 Trace。
5. 自动工具与手动命令。
6. Pi TUI 流式渲染和取消传播。
7. 集成、回归和完整验收。

实现不得在没有新增失败测试的情况下改变现有任务阶段、冻结或 Pi 工具适配行为；每一步都应保持 Multi-Agent 关闭时的现有行为。
