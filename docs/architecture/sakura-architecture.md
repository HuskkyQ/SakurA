# Sakura 架构说明

本文描述 Sakura 当前重构后的边界，重点说明 Sakura 业务规则与 Pi 运行时之间的适配关系。入口、配置和状态路径均使用逻辑路径，不记录任何本机绝对路径。

## 启动链路

```text
src/main.ts
  ├─ 解析 CLI 参数与当前工作区
  ├─ 初始化 ~/.sakura/agent（或 SAKURA_AGENT_DIR）
  └─ 调用 src/runtime/create-runtime.ts
       ├─ 创建 Sakura Provider、路由、会话和 Trace 控制器
       ├─ 创建 Pi Session Runtime
       └─ 注入 src/pi/extension.ts
            ├─ 注册 Sakura 工具
            ├─ 注册 Sakura 命令
            └─ 注册 Agent Loop 生命周期与安全门禁
```

## 目标目录职责

```text
src/
├── main.ts                         # CLI 参数、工作区和 InteractiveMode 启动
├── pi/                             # Pi SDK 适配层
│   ├── extension.ts                # 组合根
│   ├── types.ts                    # 适配层依赖接口
│   ├── register-tools.ts           # 工具注册
│   ├── register-commands.ts        # 命令注册
│   └── lifecycle.ts                # Agent Loop、Trace、路径和门禁
├── runtime/                        # Sakura Runtime、Provider 和模型边界
├── workflow/                       # 需求、计划、状态机和工作流策略
│   ├── state/                      # 状态校验、清洗、锁和 CAS 持久化
│   └── plan/                       # 计划验证、更新、渲染和工厂
├── requirements/                   # 需求输入与渲染
├── review/                         # Diff、语义影响、回归检查和 Review
├── git/                            # 受控 Git 服务和交付
├── network/                        # Tavily 搜索和公开 URL 抓取
├── knowledge/                      # 本地 RAG 索引、Embedding 和重排
├── memory/                         # 项目记忆和用户记忆
├── session/                        # 当前工作区会话查询
└── project-analysis/               # 项目树、符号和依赖分析
```

## 依赖方向

| 层 | 允许依赖 | 不应依赖 |
| --- | --- | --- |
| `main.ts` | `runtime`、`pi`、`workflow` | 具体工具实现和领域校验细节 |
| `pi/` | Pi SDK、`runtime`、能力模块的注册函数 | 具体需求字段校验实现 |
| `runtime/` | Pi Session 服务、Provider/模型配置 | Git、Review、RAG 工作流 |
| `workflow/` | 状态、计划、策略和持久化接口 | `ExtensionContext`、`InteractiveMode` 和终端 UI |
| 能力目录 | 自己的领域类型和 Node API | Pi 全局运行时状态 |

Pi 只通过 `src/pi/` 进入 Sakura：

```text
Pi InteractiveMode / Session
          ↓
       src/pi/
          ↓
 Sakura workflow + capabilities
          ↓
 filesystem / git / network / index
```

## 配置与状态边界

- Sakura 配置根目录默认为 `~/.sakura/agent`，可由 `SAKURA_AGENT_DIR` 覆盖。
- Provider、认证、主题和模型选择只写入 Sakura 目录；Pi 配置仅在首次初始化时作为复制源。
- 项目任务状态由 `TaskStore` 写入 `~/.sakura/tasks`，使用文件锁、临时文件和 CAS 保护并发更新。
- 任务 Trace 写入 Sakura 目录的 `runs/`，事件和检查点脱敏后保存为私有 JSONL/JSON 文件。
- 知识索引写入 Sakura 目录的 `knowledge/`，按规范化工作区隔离。

## 可插拔边界

当前 `src/pi/` 仍使用 Pi SDK 作为交互适配器，但 Sakura 业务模块不应直接导入 `InteractiveMode` 或 Pi UI。后续替换 TUI 时，只需实现相同的 Session/Extension 适配接口，并替换 `src/pi/` 的组合根；`workflow/`、`review/`、`git/` 和 `knowledge/` 不需要感知具体终端实现。

## 兼容策略

`src/workflow/extension.ts`、`src/workflow/task-store.ts` 和 `src/workflow/plan.ts` 在重构期间保留稳定导出，作为兼容门面。调用方可以分批迁移到 `src/pi/`、`src/workflow/state/` 和 `src/workflow/plan/`，不会改变用户可见命令、工具名称、配置路径或持久化 JSON 格式。
