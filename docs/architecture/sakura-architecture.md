# Sakura 架构说明

本文描述 Sakura 当前重构后的边界，重点说明 Sakura 业务规则与 Pi 运行时之间的适配关系。入口、配置和状态路径均使用逻辑路径，不记录任何本机绝对路径。

## 启动链路

```text
src/main.ts
  └─ 转发到 src/pi/cli.ts
       ├─ 解析 CLI 参数与当前工作区
       ├─ 初始化 ~/.sakura/agent（或 SAKURA_AGENT_DIR）
       └─ 调用 src/pi/runtime.ts
            ├─ 创建 Sakura Provider、路由、会话和 Trace 控制器
            ├─ 创建 Pi Session Runtime
            └─ 注入 src/pi/extension.ts
                 ├─ 注册 Sakura 工具
                 ├─ 注册 Sakura 命令
                 └─ 注册 Agent Loop 生命周期与安全门禁
```

## Agent Loop 与 Sakura 工作流边界

Sakura 不复制也不替换 Pi 的 Agent Loop。Pi 负责会话、流式输出、多模态消息和
工具执行；Sakura 通过生命周期适配和工具策略提供需求确认、任务计划、Git、Review
和回归检查门禁。带 `kind` 的 Sakura 计划还要求先将唯一当前步骤更新为
`in_progress`，文件修改只能发生在 `implement` 步骤，项目命令只能发生在
`implement` 或 `test` 步骤；无 `kind` 的旧计划保持兼容。

## 目标目录职责

```text
src/
├── main.ts                         # 稳定的 CLI 转发入口
├── pi/                             # Pi SDK、Runtime 和 TUI 适配层
│   ├── cli.ts                      # InteractiveMode 启动适配
│   ├── runtime.ts                  # Pi Session Runtime 装配
│   ├── extension.ts                # 组合根
│   ├── compatibility.ts            # 旧导出的兼容门面
│   ├── types.ts                    # 适配层依赖接口
│   ├── model-config.ts             # Pi Model 类型适配
│   ├── model-routing.ts            # Pi Model 路由适配
│   ├── usage.ts                    # Pi SessionStats 适配
│   ├── pi-update.ts                # Pi 依赖更新和源码目录校验
│   ├── tool-adapter.ts             # Sakura Tool Port → Pi ToolDefinition
│   ├── multi-agent-session.ts       # 临时只读 Pi 子会话
│   ├── multi-agent-render.ts        # Pi TUI 子任务流式渲染
│   ├── multi-agent-commands.ts      # 手动运行与配置命令
│   ├── theme-selector.ts           # Pi TUI 主题选择器
│   ├── register-tools.ts           # 工具注册
│   ├── register-commands.ts        # 命令注册
│   └── lifecycle.ts                # Agent Loop、Trace、路径和门禁
├── sakura/                         # Sakura 宿主无关业务层
│   ├── core/ports/                 # 工具和宿主能力契约
│   ├── runtime/                    # Sakura 配置、Provider 和系统提示
│   ├── workflow/                   # 需求、计划、状态机和工作流策略
│   └── features/                   # 面向用户的领域能力
│       ├── requirements/           # 需求输入与渲染
│       ├── review/                 # Diff、语义影响、回归检查和 Review
│       ├── git/                    # 受控 Git 服务和交付
│       ├── network/                # Tavily 搜索和公开 URL 抓取
│       ├── knowledge/              # 本地 RAG 索引、Embedding 和重排
│       ├── memory/                 # 项目记忆和用户记忆
│       ├── session/                # 当前工作区会话查询
│       ├── multi-agent/            # 任务图、调度、选择、lease 协调和 Trace
│       └── project-analysis/       # 项目树、符号和依赖分析
└── version.ts                      # 版本信息
```

## 依赖方向

| 层 | 允许依赖 | 不应依赖 |
| --- | --- | --- |
| `main.ts` | `pi/cli.ts` 的稳定导出 | 具体工具实现和领域校验细节 |
| `pi/` | Pi SDK、Pi Runtime、能力模块的注册函数 | Sakura 领域业务规则本身 |
| `sakura/runtime/` | Sakura 配置、Provider 校验和系统提示 | Pi Session 与 TUI 类型 |
| `sakura/workflow/` | 状态、计划、策略和持久化接口 | `ExtensionContext`、`InteractiveMode` 和终端 UI |
| `sakura/features/` | 自己的领域类型和 Node API | Pi 全局运行时状态 |

Pi 只通过 `src/pi/` 进入 Sakura。工具注册再经过一个明确的端口转换点：

```text
Pi ExtensionAPI
       ↓
src/pi/tool-adapter.ts
       ↓  SakuraToolRegistry / SakuraToolExecutionContext
src/sakura/features/*/tool.ts
       ↓
workflow + domain services
       ↓
filesystem / git / network / index
```

能力目录中的 `tool.ts` 只依赖 `src/sakura/core/ports/` 和领域服务，不直接导入
`@earendil-works/pi-coding-agent`、`@earendil-works/pi-ai` 或 `@earendil-works/pi-tui`。
`tool-adapter.ts` 负责把 Pi 的 `ExtensionAPI`、`ExtensionContext`、UI 和模型注册表转换成
Sakura 自有的执行上下文；因此同一组能力工具可以由另一个宿主注册，而不必改动领域代码。

## 配置与状态边界

- Sakura 配置根目录默认为 `~/.sakura/agent`，可由 `SAKURA_AGENT_DIR` 覆盖。
- Provider、认证、主题和模型选择只写入 Sakura 目录；Pi 配置仅在首次初始化时作为复制源。
- Skills 使用 `skills-index.json` 和 `.skills-index/` 轻量索引；启动只读取缓存索引和展示元数据，进入界面后才检查变化并按需刷新 Session。
- 项目任务状态由 `TaskStore` 写入 `~/.sakura/tasks`，使用文件锁、临时文件和 CAS 保护并发更新。
- 任务 Trace 写入 Sakura 目录的 `runs/`，事件和检查点脱敏后保存为私有 JSONL/JSON 文件。
- 知识索引写入 Sakura 目录的 `knowledge/`，按规范化工作区隔离。
- Multi-Agent 配置写入 `multi-agent.json`；子批次 Trace 写入 `multi-agent-runs/<workspace-hash>/`，不保存子会话消息或隐藏推理。

## Multi-Agent 边界

`sakura/features/multi-agent/` 定义宿主无关的任务 DAG、固定角色、难度分级、模型选择、结构化结果、并发调度和 durable lease。`pi/multi-agent-session.ts` 才负责创建临时 Pi `AgentSession`，并强制关闭外部 Extensions、Skills、提示模板和项目上下文加载，只注册固定的只读工具。

```text
主 AgentSession
  └─ subagents（一个父工具调用）
       └─ MultiAgentCoordinator
            ├─ 获取 TaskState mutation lease
            ├─ 最多三路调度临时 Scout / Planner / Reviewer Session
            ├─ 通过事件更新同一个 Pi TUI 工具块
            ├─ 返回一个受限的结构化 Tool Result
            └─ 所有子会话 settle 后释放 lease
```

主会话和子会话不共享消息数组。父到子只传 Task Envelope、固定角色提示、不可变 Diff（Reviewer）和依赖任务的结构化摘要；子到父只传 schema 校验、路径约束、脱敏和字节限制后的结果。Planner 必须在需求确认后运行，Reviewer 必须拿到 Diff 快照。子 Agent 无 Shell、网络、写工具、工作流批准和递归委派能力；第一版没有 Implementer 子 Agent。

模型与推理等级按“用户手动覆盖 → 角色档位配置 → 自动难度 → 主模型回退”的确定性顺序选择。硬上限为 6 个任务、3 路并发和 300 秒批次时间。崩溃后 active lease 在启动时转为 stale，必须使用完整 batch ID 显式恢复，避免错误解除其他运行的写冻结。

## 可插拔边界

当前 `src/pi/` 使用 Pi SDK 作为交互适配器，但 Sakura 业务模块不应直接导入 `InteractiveMode` 或 Pi UI。
工具层已经通过 `SakuraToolRegistry` 和 `SakuraToolExecutionContext` 解耦；后续替换 TUI 或接入另一种
Agent Host 时，可以复用能力工具并新增对应的注册适配器。

本阶段仍未解耦的部分：

- `src/pi/cli.ts`、`src/pi/lifecycle.ts` 和 `src/pi/register-commands.ts` 仍直接使用 Pi 的会话、命令和 UI 类型，这是当前宿主适配层的预期职责。
- `src/pi/theme-selector.ts` 仍依赖 Pi TUI 的主题结构；替换 TUI 需要新增另一套 Pi/宿主适配器。
- `src/pi/model-routing.ts` 和 `src/pi/usage.ts` 仍承载 Pi Model/SessionStats 类型适配，Sakura 配置和策略已留在 `src/sakura/runtime/`。

下一阶段应先为命令、会话生命周期和 UI 定义 Sakura 端口，再实现 Pi 适配器；不要在端口完成前拆分
`TaskCoordinator`，否则会把宿主细节继续扩散到工作流用例中。

## 兼容策略

`src/pi/compatibility.ts` 保留旧的 Extension、类型和路径辅助导出；工作流内部的 `task-store.ts` 和 `plan.ts` 仍保持原有模块导出。调用方可以分批迁移到 `src/pi/`、`src/sakura/workflow/state/` 和 `src/sakura/workflow/plan/`，不会改变用户可见命令、工具名称、配置路径或持久化 JSON 格式。
