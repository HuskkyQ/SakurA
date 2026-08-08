# Sakura 目录结构收敛设计

## 决策

不把多个领域强行合并成少数超大文件，而是按照“宿主适配层”和“Sakura 业务层”收敛目录：

- `src/pi/` 集中所有 Pi SDK、Pi Runtime、Pi Extension、Pi TUI 和 Pi 类型适配代码。
- `src/sakura/` 集中 Sakura 自有端口、工作流、领域能力、配置和服务。
- `src/main.ts` 只保留 CLI 入口和调用关系，不直接承载 Pi 适配细节。
- 保留模块级小文件，避免把需求、Review、Git、RAG 等不相关职责合并到一个大文件。

## 目标结构

```text
src/
├── main.ts                         # CLI 入口，调用 Sakura/Pi 组合根
│
├── pi/                             # Pi 宿主和适配层
│   ├── cli.ts                      # Pi InteractiveMode 启动适配
│   ├── runtime.ts                  # Pi AgentSession Runtime 装配
│   ├── extension.ts                # Pi Extension 组合根
│   ├── context.ts                  # Pi ExtensionContext 适配
│   ├── types.ts                    # Pi 适配层类型
│   ├── tool-adapter.ts             # Sakura Tool Port → Pi ToolDefinition
│   ├── register-tools.ts           # Pi 工具注册
│   ├── register-commands.ts        # Pi 命令注册
│   ├── lifecycle.ts                # Pi 事件 → Sakura 生命周期策略
│   ├── model-adapter.ts            # Pi Model/ModelRegistry 适配
│   ├── session-adapter.ts          # Pi Session/SessionStats 适配
│   ├── theme-selector.ts           # Pi TUI 主题选择器
│   └── compatibility.ts            # 暂时保留的旧导出兼容层
│
└── sakura/                         # Sakura 自有代码
    ├── core/
    │   ├── ports/                  # Tool、Command、UI、Model、Session 契约
    │   ├── state/                  # Sakura 状态、Trace、检查点
    │   └── policy/                 # 门禁、循环限制和安全策略
    │
    ├── workflow/                   # 需求、计划、任务协调和追踪
    │   ├── plan/
    │   └── state/
    │
    ├── features/                   # 面向用户的领域能力
    │   ├── requirements/
    │   ├── project-analysis/
    │   ├── review/
    │   ├── git/
    │   ├── network/
    │   ├── knowledge/
    │   ├── memory/
    │   └── session/
    │
    ├── runtime/                    # Sakura 配置和策略
    │   ├── config.ts
    │   ├── provider-config.ts
    │   └── system-prompt.ts
    │
    └── services/                   # 跨领域但不依赖 Pi 的基础服务
        ├── filesystem/
        ├── persistence/
        └── security/
```

## 当前文件迁移原则

### 直接归入 `src/sakura/`

- `src/core/ports/*` → `src/sakura/core/ports/*`
- `src/workflow/*` → `src/sakura/workflow/*`
- `src/requirements/*`、`src/review/*`、`src/git/*`、`src/knowledge/*`、`src/memory/*`
- `src/network/*`、`src/session/*`、`src/project-analysis/*`
- `src/runtime/config.ts`、`provider-config.ts`、`system-prompt.ts`

### 需要拆分后归位

- `src/runtime/create-runtime.ts`
  - Sakura 服务初始化保留在 `src/sakura/runtime/`。
  - Pi Session Runtime 装配移动到 `src/pi/runtime.ts`。
- `src/runtime/model-config.ts`、`usage.ts`
  - Pi Model 和 Session 类型适配移动到 `src/pi/`。
  - 当前 `model-routing.ts` 也保留在 `src/pi/`，因为其公开控制器仍使用 Pi Model 类型；后续可在建立 Model Port 后再拆出纯策略。
- `src/workflow/extension.ts`
  - 旧导出迁移到 `src/pi/compatibility.ts`。
  - 新代码只从 `src/pi/extension.ts` 导入。
- `src/workflow/loop-guard.ts`
  - 当前仍位于 `src/sakura/workflow/`，因为它只承载工作流限制策略；待策略目录稳定后再归入 `src/sakura/core/policy/`。

## 依赖规则

```text
src/main.ts
      ↓
src/pi/  ───────────────→ pi-coding-agent / pi-ai / pi-tui
      ↓
src/sakura/core/ports/
      ↓
src/sakura/workflow/ + src/sakura/features/
      ↓
filesystem / git / network / local index
```

规则：

1. `src/sakura/` 不直接导入 Pi SDK。
2. `src/pi/` 可以导入 `src/sakura/` 的 Port、领域服务和 Runtime 服务。
3. `src/sakura/features/` 不负责 Pi 注册，只定义工具和领域能力。
4. `src/pi/register-tools.ts` 是工具注册组合点。
5. `src/pi/runtime.ts` 是 Pi Session Runtime 唯一装配点。
6. 不创建 Sakura Agent Loop；Agent Loop 永远由 Pi 提供。

## 迁移阶段

1. 建立 `src/sakura/` 目录并迁移不含 Pi 依赖的模块。
2. 调整相对导入和测试导入，保持工具名称、Schema 和持久化格式不变。
3. 拆分 `create-runtime.ts`，将 Pi Runtime 装配移入 `src/pi/runtime.ts`。
4. 将 Pi Model、Session、TUI 类型集中到 `src/pi/`。
5. 增加源码边界测试，禁止 `src/sakura/` 引入 Pi 包。
6. 运行 `pnpm check`、`pnpm build`、`pnpm test` 和 `pnpm test:package`。

本次迁移已落地的目录是 `src/pi/`、`src/sakura/core/ports/`、`src/sakura/workflow/`、
`src/sakura/features/` 和 `src/sakura/runtime/`。`core/state`、`core/policy` 及 `services/*`
仍是后续可插拔化的预留边界，本次不创建空目录，也不改变现有职责。

每个阶段都保持默认启动行为不变，不实现 `onlypi`，不改变 Agent Loop。

## 不采用的方案

- 不把需求、Review、Git、RAG 和记忆合并成一个 `sakura.ts`。
- 不把所有 Pi 代码复制到 `src/sakura/`。
- 不在所有模块中加入 `isPi` 或 `isSakura` 条件分支。
- 不在本次目录整理中重写 Agent Loop 或 Session 核心。
