# Sakura 复用 Pi Coding Agent 宿主扩展设计

## 决策

Sakura 复用 `@earendil-works/pi-coding-agent` 作为固定的 Agent Host，不替换 Pi
Agent Loop，也不复制或修改 Pi 的底层实现。Sakura 通过 Pi 的公开 SDK、ExtensionAPI、
Runtime Service 注入和生命周期 Hook 增加 Coding Agent 工作流能力。

目标是形成清晰的“机制与策略”边界：

```text
Pi：Agent Loop、Provider 调用、Session 基础机制、Tool Call、TUI 基础能力
Sakura：需求、计划、门禁、Review、测试、Git、RAG、记忆、Trace 和中文交互
```

## 目标

- 继续使用 Pi 的 `AgentSession`、`AgentSessionRuntime` 和 Agent Loop。
- 继续使用 Pi 的 `pi-ai` 模型协议和 Provider 流式调用。
- 继续使用 Pi 的基础 Session、Model Runtime、内置 Coding Tools 和 `pi-tui` 组件。
- 让 Sakura 通过 ExtensionAPI 注册自己的工具、命令和生命周期处理器。
- 让 Sakura 使用自己的配置、模型目录、Skills、Session 路径、Trace 和知识索引。
- 让 Sakura 领域代码不直接依赖 Pi 的 `ExtensionContext`、`InteractiveMode` 或 UI 类型。
- 只为真实存在的替换点定义 Sakura Port，不引入通用的 Agent Loop 替换抽象。

## 非目标

- 不实现 `onlypi` 或其他运行模式切换。
- 不替换、复制或 fork `pi-agent-core` 的 Agent Loop。
- 不修改 `node_modules` 中的 Pi 源码。
- 不重新实现 Provider 流式协议、Tool Call 协议或基础 Session 树。
- 不一次性重命名所有现有目录；先收紧边界，再按风险逐步移动文件。

## 目标结构

```text
src/
├── main.ts                         # CLI 启动和工作区解析
├── core/                           # Sakura 核心契约与工作流策略
│   └── ports/                      # Tool、Command、UI、Model 等必要端口
├── runtime/                        # Sakura 配置、Provider 策略和服务组装
├── pi/                             # Pi 宿主适配层和组合根
│   ├── extension.ts                # 创建 Sakura Extension
│   ├── tool-adapter.ts             # Sakura Tool Port → Pi ToolDefinition
│   ├── register-tools.ts           # 注册 Sakura 能力工具
│   ├── register-commands.ts        # Pi 命令注册适配
│   ├── lifecycle.ts                # Pi 生命周期 → Sakura 策略
│   └── theme-selector.ts            # Pi TUI 适配组件
├── workflow/                       # 需求、计划、状态、门禁和 Trace
├── requirements/                   # 需求拆解领域能力
├── review/                         # Review、影响分析和回归检查
├── git/                            # 受控 Git 交付
├── knowledge/                      # RAG 索引和检索
├── memory/                         # 项目和用户记忆
├── network/                        # Tavily 和公开 URL
├── session/                        # Sakura 会话查询能力
└── project-analysis/               # 项目理解能力
```

Pi Agent Loop 不在 Sakura 目录中复制，运行时链路固定为：

```text
src/main.ts
  → Sakura 配置和服务初始化
  → pi-coding-agent.createAgentSessionRuntime()
  → createSakuraExtension()
  → Pi AgentSession / Agent Loop
  → Sakura Tools + Lifecycle Policies
```

## 模块职责

### Pi 保留的机制

| 模块 | 责任 |
| --- | --- |
| `pi-ai` | Model、Message、Stream、Usage 和 Provider 协议 |
| `pi-agent-core` | Agent Loop、多轮执行、队列、中断和 Tool Call |
| `pi-coding-agent` Session | AgentSession、Session 树、Compaction 和恢复基础机制 |
| `pi-coding-agent` Runtime | Model Runtime、Resource Loader、Settings Manager 和 Extension Runtime |
| Pi 内置 Tools | read、write、edit、bash、grep、find 的通用执行能力 |
| `pi-tui` | 终端输入、组件、选择器和基础渲染 |

### Sakura 扩展的策略

| 模块 | Sakura 责任 | 主要接入点 |
| --- | --- | --- |
| 需求和计划 | 需求分类、确认、里程碑和依赖 | Sakura Tools |
| 修改门禁 | 需求、计划、Git、Review、测试前置条件 | `before_tool_call` |
| Review 和测试 | 影响分析、检查选择、失败诊断和证据 | Sakura Tools + lifecycle |
| Git 交付 | 开发分支、提交、推送、PR、合并和回滚 | Sakura Tools |
| RAG 和记忆 | 索引、检索、Embedding、记忆和脱敏 | Sakura Tools + Sakura Storage |
| Trace | Agent、Turn、Tool、Checkpoint 事件 | Agent lifecycle hooks |
| 模型策略 | Sakura 配置、任务路由和备用模型 | Runtime 注入 + lifecycle |
| 配置资源 | Sakura agent 目录、Skills、Prompt、主题 | Runtime Service 注入 |
| 中文交互 | Sakura 命令、状态、错误和主题 | Command/UI Port |

## 端口策略

已实现：

- `SakuraToolRegistry`
- `SakuraToolExecutionContext`
- `SakuraToolUiPort`
- `SakuraToolEmbeddingPort`
- `src/pi/tool-adapter.ts`

下一步只增加实际需要的端口：

- `SakuraCommandRegistry`：让命令处理逻辑不依赖 Pi command context。
- `SakuraUiPort`：抽象通知、输入、选择和主题应用。
- `SakuraModelPort`：抽象模型列表、当前模型和 Sakura 路由策略。
- `SakuraSessionPort`：只抽象 Sakura 需要的会话查询和消息操作。

明确不增加：

- `SakuraAgentLoopPort`：Agent Loop 固定使用 Pi，不建立第二套循环实现。

## 运行时数据流

```text
用户输入
  → Pi InteractiveMode
  → Pi AgentSession / Agent Loop
  → Pi ExtensionAPI 生命周期
  → Sakura Policy / TaskCoordinator
  → Sakura Tool Port
  → Pi Tool Adapter
  → 文件、Git、网络、知识索引
  → Sakura Trace / State 持久化
  → Pi Tool Result / 流式 UI
```

Sakura 的任务状态不写入 Pi 的 Session 消息格式，而是独立保存：

```text
~/.sakura/agent/
├── models.json / auth.json / settings.json
├── network.json
├── skills/
├── runs/
├── knowledge/
└── sessions/
```

## 实施顺序

1. 保持当前 Tool Port 和 Pi Tool Adapter，继续迁移能力工具。
2. 将命令逻辑与 Pi command context 分离，增加 Command Port。
3. 将 UI 通知、输入、选择和主题操作分离，增加 UI Port。
4. 拆分 `create-runtime.ts`，将 Sakura 服务组装和 Pi Runtime 装配分开。
5. 将 Model Runtime 的 Sakura 配置和路由策略收敛到 Sakura 服务层。
6. 保留 Pi Agent Loop 不变，使用生命周期 Hook 完成门禁、Trace 和恢复策略。
7. 最后再评估是否需要独立 Sakura TUI；不影响当前 Pi Agent Loop。

## 验证标准

- Sakura 业务模块只依赖 Sakura 类型、领域服务和必要的 Port。
- Pi 依赖集中在 `src/pi/`、`src/main.ts` 和 Pi Runtime 装配处。
- 默认启动行为、工具名称、Schema、用户命令和持久化格式不变。
- `pnpm check`、`pnpm build`、`pnpm test` 和包 smoke test 全部通过。
- 不出现第二套 Agent Loop，也不通过条件分支复制 Pi 内部流程。
