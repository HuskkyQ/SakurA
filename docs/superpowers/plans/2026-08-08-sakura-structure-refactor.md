# Sakura 代码结构整理实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在不改变 Sakura 用户行为、持久化格式和 Pi 能力的前提下，明确 Pi 适配层、Sakura 工作流层、领域能力层和基础设施层的边界，让入口和大文件只负责组合而不负责全部实现。

**Architecture:** 保留现有能力目录（`git`、`network`、`knowledge`、`memory`、`session`、`review`），新增明确的 `src/pi/` 适配层，并把 `workflow` 中的 Extension 注册、状态持久化和计划逻辑拆成小模块。旧的入口文件保留兼容 re-export，先迁移实现再迁移调用方，确保每一步都能独立构建和测试。

**Tech Stack:** Node.js 22、TypeScript、Pi SDK 0.83.x、pnpm、Node `test`、TypeBox、proper-lockfile。

---

## 目标结构

```text
src/
├── main.ts                         # CLI 入口，只负责参数、初始化和启动
├── pi/                             # Pi SDK 适配层，不承载 Sakura 业务规则
│   ├── extension.ts                # 小型组合根
│   ├── types.ts                    # Extension 运行时依赖接口
│   ├── register-tools.ts           # Pi 工具注册
│   ├── register-commands.ts        # Pi 命令注册
│   └── lifecycle.ts                # Agent Loop 事件、路由、Trace、门禁
├── runtime/                        # Sakura Runtime 和配置边界
│   ├── create-runtime.ts
│   ├── config.ts
│   ├── provider-config.ts
│   ├── model-config.ts
│   ├── model-routing.ts
│   ├── system-prompt.ts
│   └── usage.ts
├── workflow/                       # Sakura 工作流状态机和业务规则
│   ├── coordinator.ts
│   ├── types.ts
│   ├── state/
│   │   ├── store.ts                # 文件锁、CAS、读写
│   │   ├── schema.ts               # 校验、清洗、哈希
│   │   └── index.ts                # 稳定导出
│   ├── plan/
│   │   ├── validation.ts
│   │   ├── update.ts
│   │   ├── render.ts
│   │   ├── factory.ts
│   │   └── index.ts
│   └── ...                         # loop、trace、policy、theme 等小模块
├── requirements/                   # 需求输入、渲染和工具
├── review/                         # Diff、语义影响、检查和 Review
├── git/                            # 受控 Git 服务和工具
├── network/                        # Tavily 和公开 URL 抓取
├── knowledge/                      # RAG 索引、Embedding、重排
├── memory/                         # 项目记忆和用户记忆
├── session/                        # 会话历史查询
└── project-analysis/               # 项目树和符号分析
```

## 模块边界

| 层 | 可以依赖 | 不应依赖 |
| --- | --- | --- |
| `src/main.ts` | `runtime`、`pi`、`workflow` | 具体工具实现细节 |
| `src/pi/` | Pi SDK、`runtime`、各能力模块的注册函数 | 具体需求字段的校验实现 |
| `src/runtime/` | Pi Session 服务、配置和模型接口 | Git、Review、RAG 的业务流程 |
| `src/workflow/` | 状态类型、持久化、计划、策略 | `ExtensionContext` 和终端 UI 细节 |
| `src/review/`、`src/git/` 等能力模块 | 自己的领域类型和基础 Node API | Pi 全局运行时状态 |
| `src/pi/register-tools.ts` | 各能力模块的 `register*Tools` | 直接修改任务状态的实现 |

Pi 依赖方向固定为：

```text
Pi InteractiveMode / Session
          ↓
       src/pi
          ↓
   Sakura workflow + capabilities
          ↓
  filesystem / git / network / index
```

## Task 1: 建立结构基线和架构文档

**Files:**
- Modify: `README.md` 的项目结构章节
- Modify: `docs/sakura-agent-capability-outline.md` 的架构章节
- Create: `docs/architecture/sakura-architecture.md`
- Test: `test/cli.test.ts`、`test/runtime-config.test.ts`（只运行，不改变行为）

- [ ] **Step 1: 记录当前基线**

Run:

```bash
pnpm check
pnpm build
pnpm test
```

Expected: TypeScript 检查、构建成功，所有现有测试通过；把测试总数记录在本次重构提交说明中。

- [ ] **Step 2: 写入架构图和边界表**

在 `docs/architecture/sakura-architecture.md` 中记录本计划的目标结构、启动链路、配置目录、工作区状态存储位置和 Pi/Sakura 边界。文档中的入口必须指向真实文件，例如 `src/main.ts`、`src/runtime/create-runtime.ts` 和 `src/workflow/extension.ts`。

- [ ] **Step 3: 更新 README 的目录说明**

只更新目录和职责描述，不改变安装、命令、配置和安全说明。明确标注 `src/pi/` 是 Pi 适配层，`src/workflow/` 是 Sakura 工作流层。

- [ ] **Step 4: 验证文档没有泄露本机绝对路径**

Run:

```bash
rg -n "/Users/|/home/|\\\\Users\\\\" README.md docs/architecture docs/sakura-agent-capability-outline.md
```

Expected: 无输出。

## Task 2: 抽出 Pi 适配层，缩小 Extension 组合根

**Files:**
- Create: `src/pi/types.ts`
- Create: `src/pi/register-tools.ts`
- Create: `src/pi/register-commands.ts`
- Create: `src/pi/lifecycle.ts`
- Create: `src/pi/extension.ts`
- Modify: `src/runtime/create-runtime.ts`
- Modify: `src/workflow/extension.ts`（改成兼容 re-export，过渡期保留）
- Test: `test/trace-extension.test.ts`、`test/model-routing-extension.test.ts`、`test/theme.test.ts`

- [ ] **Step 1: 先增加适配层类型测试**

把 Extension 所需的外部依赖收敛为一个显式对象，至少包含 `workspace`、`coordinator`、`persistThemeSettings`、`networkAgentDir`、`knowledgeStoreDir`、`traceStore`、`modelController`、`modelRouting` 和 `usageController`。测试只验证缺少可选依赖时不会注册对应能力，不改变工具名称。

- [ ] **Step 2: 创建 `src/pi/types.ts`**

将当前 `src/workflow/extension.ts` 中的 `SakuraExtensionOptions` 和 `SakuraModelController` 移入新文件。保持字段名称和可选性不变，并通过稳定导出供 `runtime/create-runtime.ts` 使用：

```ts
export interface SakuraModelController {
  setModel(model: Model<Api>): Promise<void>;
}

export interface SakuraPiExtensionOptions {
  persistThemeSettings(): Promise<void>;
  persistModelSettings?: () => Promise<void>;
  modelController?: SakuraModelController;
  modelRouting?: SakuraModelRoutingController;
  usageController?: SakuraUsageController;
  providerConfig?: SakuraProviderConfigController;
  sessionHistory?: SakuraSessionHistoryController;
  sessionHistoryDirectory?: string;
  knowledgeStoreDir?: string;
  networkAgentDir?: string;
  loopLimits?: LoopGuardOptions;
  gitService?: GitWorkspaceService;
  traceStore?: TraceStore;
}
```

- [ ] **Step 3: 移动工具注册代码**

将当前 `createSakuraExtension` 中 `registerProjectTool` 到 `registerGitTools` 的顺序移动到 `src/pi/register-tools.ts`，导出一个 `registerSakuraTools(pi, options)`。注册顺序和条件必须保持不变，尤其不能在没有 `knowledgeStoreDir` 或 `sessionHistory` 时注册相应工具。

- [ ] **Step 4: 移动命令注册代码**

将 `/sakura-status`、`/sakura-trace`、`/sakura-resume`、`/sakura-cancel`、`/sakura-usage`、`/theme`、`/sakura-model`、`/sakura-routing`、`/sakura-config` 和 `/sakura-history` 注册逻辑移动到 `src/pi/register-commands.ts`。该文件只接收 `pi`、`coordinator` 和显式 options，不直接读 `process.env`。

- [ ] **Step 5: 移动生命周期处理**

将 `before_agent_start`、`agent_start`、`turn_start`、`agent_end`、`agent_settled`、`model_select`、`input` 和工具门禁相关处理移动到 `src/pi/lifecycle.ts`。生命周期函数通过返回的控制器共享 `loopGuard`、`activeTrace` 和 fallback 状态，不使用模块级可变单例。

- [ ] **Step 6: 保持组合根只有装配代码**

`src/pi/extension.ts` 只完成三件事：创建 workspace-bound 状态、调用 `registerSakuraTools`、调用 `registerSakuraCommands` 和 `registerSakuraLifecycle`。目标是将组合根控制在 200 行以内。

- [ ] **Step 7: 切换 Runtime 入口并保留兼容出口**

将 `src/runtime/create-runtime.ts` 的导入改为：

```ts
import { createSakuraExtension } from "../pi/extension.js";
```

`src/workflow/extension.ts` 暂时只保留：

```ts
export { createSakuraExtension } from "../pi/extension.js";
export type { SakuraModelController, SakuraPiExtensionOptions } from "../pi/types.js";
```

- [ ] **Step 8: 运行适配层回归测试**

Run:

```bash
node --import tsx --test test/trace-extension.test.ts test/model-routing-extension.test.ts test/theme.test.ts
pnpm check
```

Expected: 工具注册数量、命令行为、主题切换、自动路由和 Trace 测试全部通过。

## Task 3: 拆分任务状态存储，保留原有导入兼容性

**Files:**
- Create: `src/workflow/state/schema.ts`
- Create: `src/workflow/state/store.ts`
- Create: `src/workflow/state/index.ts`
- Modify: `src/workflow/task-store.ts`
- Modify: `src/workflow/coordinator.ts`
- Test: `test/task-store.test.ts`、`test/requirements.test.ts`、`test/coordinator.test.ts`

- [ ] **Step 1: 锁定稳定导出列表**

保留以下导出名称不变：`TaskStateConflictError`、`TaskStore`、`sanitizeRequirementDraft`、`sanitizeTaskState`、`assertValidRequirementDraft`、`hashRequirements`、`sanitizeChangeImpactReport` 和 `sanitizeText`。先为这些导出增加现有行为断言，再移动实现。

- [ ] **Step 2: 移动文件读写和锁逻辑**

将 `TaskStore`、`TaskStateConflictError`、路径哈希、proper-lockfile、CAS 写入和临时文件清理移动到 `src/workflow/state/store.ts`。该文件只能处理持久化，不负责需求字段语义校验。

- [ ] **Step 3: 移动校验和清洗逻辑**

将需求、任务状态、Review、Git、影响分析的校验/清洗函数移动到 `src/workflow/state/schema.ts`。该文件不能导入 Node 文件系统模块。

- [ ] **Step 4: 创建稳定状态入口**

在 `src/workflow/state/index.ts` 统一导出状态类型和函数：

```ts
export { TaskStateConflictError, TaskStore } from "./store.js";
export {
  assertValidRequirementDraft,
  hashRequirements,
  sanitizeChangeImpactReport,
  sanitizeRequirementDraft,
  sanitizeTaskState,
  sanitizeText,
} from "./schema.js";
```

- [ ] **Step 5: 将旧文件变成兼容门面**

`src/workflow/task-store.ts` 只 re-export `src/workflow/state/index.ts`，不再包含锁逻辑或长校验实现。这样可以分批更新已有模块和测试，不会因为内部移动导致一次性修改所有 import。

- [ ] **Step 6: 验证并发和安全边界**

Run:

```bash
node --import tsx --test test/task-store.test.ts test/requirements.test.ts test/coordinator.test.ts
pnpm check
```

Expected: CAS 冲突、锁释放失败、秘密清洗、状态篡改、权限和需求版本测试全部通过。

## Task 4: 拆分任务计划实现

**Files:**
- Create: `src/workflow/plan/validation.ts`
- Create: `src/workflow/plan/update.ts`
- Create: `src/workflow/plan/render.ts`
- Create: `src/workflow/plan/factory.ts`
- Create: `src/workflow/plan/index.ts`
- Modify: `src/workflow/plan.ts`
- Modify: `src/workflow/plan-tool.ts`
- Test: `test/plan.test.ts`、`test/coordinator.test.ts`、`test/traceability.test.ts`

- [ ] **Step 1: 固定计划模块的稳定导出**

保留 `TaskPlanUpdate`、`TaskPlanReadinessItem`、`TaskPlanParallelGroup`、`TaskPlanReadiness`、`assertValidTaskPlan`、`isTaskPlan`、`sanitizeTaskPlan`、`updateTaskPlanItem`、`getTaskPlanReadiness`、`renderTaskPlanReadiness`、`renderTaskPlan` 和 `createTaskPlanFromRequirements`。

- [ ] **Step 2: 按职责移动实现**

使用以下唯一归属：

```text
validation.ts  -> assertValidTaskPlan, isTaskPlan, sanitizeTaskPlan
update.ts      -> updateTaskPlanItem, readiness calculation
render.ts      -> renderTaskPlanReadiness, renderTaskPlan
factory.ts     -> createTaskPlanFromRequirements
index.ts       -> 稳定 re-export
```

- [ ] **Step 3: 保留 `plan.ts` 兼容门面**

将原文件改为从 `src/workflow/plan/index.ts` re-export，`coordinator.ts`、`plan-tool.ts` 和测试暂时不需要同时改路径。

- [ ] **Step 4: 运行计划回归测试**

Run:

```bash
node --import tsx --test test/plan.test.ts test/coordinator.test.ts test/traceability.test.ts
pnpm check
```

Expected: 计划验证、依赖排序、并行候选、渲染、Trace 映射和状态更新全部通过。

## Task 5: 清理入口、依赖方向和文档

**Files:**
- Modify: `src/main.ts`
- Modify: `src/runtime/create-runtime.ts`
- Modify: `src/workflow/coordinator.ts`
- Modify: `README.md`
- Modify: `docs/sakura-agent-capability-outline.md`
- Modify: `docs/architecture/sakura-architecture.md`
- Test: `test/cli.test.ts`、`test/runtime-config.test.ts`、`test/system-prompt.test.ts`

- [ ] **Step 1: 统一入口命名**

`src/main.ts` 只保留命令行参数处理、工作区解析、Sakura 目录初始化、Runtime 创建和 `InteractiveMode` 启动；不在入口中注册工具或实现工作流规则。

- [ ] **Step 2: 检查反向依赖**

Run:

```bash
rg -n 'from "\.\./(main|runtime|pi)/|from "\.\./workflow/extension' src
```

Expected: 能够明确列出依赖方向；`workflow` 不得反向导入 `main.ts`，领域模块不得导入 `InteractiveMode`。

- [ ] **Step 3: 更新结构树和架构图**

README 只展示一级模块职责；详细文件映射放在 `docs/architecture/sakura-architecture.md`，避免 README 变成长篇实现文档。

- [ ] **Step 4: 执行完整验证**

Run:

```bash
pnpm check
pnpm build
pnpm test
git diff --check
```

Expected: 全部成功，且现有用户命令、工具名、配置路径、会话目录和持久化 JSON 格式没有变化。

## 不纳入本次整理的内容

- 不把 `git`、`network`、`knowledge`、`memory` 等已经职责清楚的目录继续搬到新的 `domain/` 或 `adapters/` 总目录。
- 不同时升级 Pi 依赖版本；结构重构必须和 `0.83.0 → 0.84.x` 版本升级分开验证。
- 不把代码修改能力抽成新的运行时模块；这会改变当前 Pi 工具门禁和 Extension 生命周期，另立专项设计。
- 不引入新的依赖注入框架、事件总线或自动扫描机制。

## 完成标准

- `src/pi/extension.ts` 只负责装配，工具、命令和生命周期逻辑分别有独立文件。
- `src/workflow/task-store.ts` 和 `src/workflow/plan.ts` 只作为兼容出口，不再承载大段实现。
- Pi 适配层与 Sakura 工作流层的依赖方向可通过源码检查确认。
- 现有 244 个测试（或重构后的等价测试集）全部通过。
- 用户可见命令、工具名称、配置路径和安全门禁行为保持不变。
