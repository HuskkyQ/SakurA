# Sakura 工具端口解耦实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 Sakura 能力工具通过宿主无关的工具端口运行，由 Pi 适配器负责 ExtensionAPI 注册和上下文转换。

**Architecture:** 新增 `src/core/ports/tool.ts` 定义工具注册、执行上下文、UI 和 Embedding 端口。所有能力目录的 `tool.ts` 只依赖该端口；`src/pi/tool-adapter.ts` 是唯一的 Pi 工具注册适配器，保留现有工具名、Schema、注册顺序和运行时行为。

**Tech Stack:** Node.js 22、TypeScript、TypeBox、Pi Coding Agent SDK 0.83.0、Node test runner、tsx。

---

### Task 1: 建立工具端口和 Fake Registry 契约

**Files:**
- Create: `src/core/ports/tool.ts`
- Create: `src/core/ports/index.ts`
- Create: `test/tool-port.test.ts`

- [x] **Step 1: 写 Fake Registry 的失败测试**

测试注册一个只使用 `SakuraToolRegistry` 的工具，验证无 Pi 依赖时可以注册并通过 `{ toolCallId, params, context }` 执行，且 UI/Embedding 端口可被调用。

- [x] **Step 2: 运行测试确认端口尚不存在**

运行：`node --import tsx --test test/tool-port.test.ts`

预期：因 `src/core/ports/tool.ts` 尚不存在而失败。

- [x] **Step 3: 实现最小端口类型**

增加 `SakuraToolRegistry`、`SakuraToolDefinition`、`SakuraToolResult`、`SakuraToolExecutionContext`、`SakuraToolUiPort` 和 `SakuraToolEmbeddingPort`，并从 `src/core/ports/index.ts` 导出。

- [x] **Step 4: 运行契约测试确认通过**

运行：`node --import tsx --test test/tool-port.test.ts`

预期：测试通过。

### Task 2: 实现 Pi Tool Adapter

**Files:**
- Create: `src/pi/tool-adapter.ts`
- Modify: `test/tool-port.test.ts`

- [x] **Step 1: 增加 Pi Adapter 的失败测试**

用最小 Fake `ExtensionAPI` 验证 Adapter 会注册工具，并把 Pi `ctx.ui` 转换为 Sakura UI 端口；没有 UI 时 `hasUI` 为 false。

- [x] **Step 2: 运行测试确认 Adapter 尚不存在**

运行：`node --import tsx --test test/tool-port.test.ts`

预期：因 `src/pi/tool-adapter.ts` 尚不存在而失败。

- [x] **Step 3: 实现 Pi Adapter**

实现 `createPiToolRegistry(pi, ports)`，只负责 Schema/元数据透传和执行上下文转换。把 Embedding resolver 和 UI 能力作为显式参数传入，不从模块级单例或 `process.env` 读取。

- [x] **Step 4: 运行 Adapter 测试确认通过**

运行：`node --import tsx --test test/tool-port.test.ts`

预期：Fake Registry 和 Pi Adapter 测试全部通过。

### Task 3: 迁移只读和工作流工具注册

**Files:**
- Modify: `src/project-analysis/tool.ts`
- Modify: `src/project-analysis/symbol-tool.ts`
- Modify: `src/requirements/tool.ts`
- Modify: `src/workflow/plan-tool.ts`
- Modify: `src/workflow/traceability-tool.ts`
- Modify: `src/workflow/task-readiness-tool.ts`
- Modify: `src/session/tool.ts`
- Modify: `src/pi/register-tools.ts`
- Test: `test/project-scan.test.ts`, `test/symbols.test.ts`, `test/requirements.test.ts`, `test/plan.test.ts`

- [x] **Step 1: 将注册函数参数改为 `SakuraToolRegistry`**

仅替换宿主注册类型和 `execute` 参数形状，保持业务调用、Schema 和返回值不变。

- [x] **Step 2: 让 `src/pi/register-tools.ts` 创建并传入 Pi Registry**

所有现有注册顺序和条件保持不变。

- [x] **Step 3: 运行迁移范围测试**

运行：`node --import tsx --test test/project-scan.test.ts test/symbols.test.ts test/requirements.test.ts test/plan.test.ts`

预期：迁移范围测试通过。

### Task 4: 迁移 Review、Git、网络、知识和记忆工具

**Files:**
- Modify: `src/review/tool.ts`
- Modify: `src/git/tool.ts`
- Modify: `src/network/tool.ts`
- Modify: `src/knowledge/tool.ts`
- Modify: `src/memory/tool.ts`
- Modify: `src/pi/register-tools.ts`
- Test: `test/review.test.ts`, `test/git-service.test.ts`, `test/network.test.ts`, `test/knowledge-tool.test.ts`, `test/memory.test.ts`

- [x] **Step 1: 先迁移无需宿主上下文的工具**

Review、Git、记忆和 URL 抓取只使用 `SakuraToolRegistry`，保持原有 coordinator 和 service 依赖。

- [x] **Step 2: 将网络提示改为 `context.ui`**

Tavily 缺 Key 时通过 Sakura UI 端口提示和输入；非交互模式继续不提示并返回配置指导。

- [x] **Step 3: 将知识库 Embedding 改为 `context.embeddings.resolve()`**

Embedding 未配置时继续走关键词检索，错误继续转换为现有 fallback 行为。

- [x] **Step 4: 运行领域测试**

运行：`node --import tsx --test test/review.test.ts test/git-service.test.ts test/network.test.ts test/knowledge-tool.test.ts test/memory.test.ts`

预期：所有领域测试通过。

### Task 5: 接入 Runtime 并完成架构门禁

**Files:**
- Modify: `src/pi/register-tools.ts`
- Modify: `docs/architecture/sakura-architecture.md`
- Modify: `README.md`
- Test: `test/architecture-boundary.test.ts`, `test/trace-extension.test.ts`, `test/runtime-config.test.ts`, `test/cli.test.ts`

- [x] **Step 1: 从 Runtime Context 提供 UI/Embedding 端口**

Pi Adapter 从 ExtensionContext 生成 UI 端口，从模型注册表生成 Embedding resolver；能力模块不再接触 Pi Context。

- [x] **Step 2: 增加源码边界检查**

增加 `test/architecture-boundary.test.ts`，检查能力目录中的 `tool.ts` 不包含 `@earendil-works/pi-coding-agent`、`@earendil-works/pi-ai` 或 `@earendil-works/pi-tui` 的导入；Pi 依赖只能位于适配层和运行时装配处。

- [x] **Step 3: 更新架构文档和适配层目录**

记录 Tool Port、Pi Adapter 和未来 Sakura TUI Adapter 的依赖方向，明确本阶段尚未替换 `InteractiveMode`；将 Pi TUI 主题选择器放入 `src/pi/`，不让 `src/workflow/` 承载终端组件。

- [x] **Step 4: 完整验证**

运行：

```bash
pnpm check
pnpm build
pnpm test
git diff --check
```

结果：248 个测试全部通过，源码边界检查无违规导入。
