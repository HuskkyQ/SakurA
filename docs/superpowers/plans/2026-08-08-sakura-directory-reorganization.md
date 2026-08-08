# Sakura 目录结构重组实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**目标：** 在不改变 Sakura 当前 Agent Loop、CLI 行为和已实现能力的前提下，将 Pi 依赖集中到 `src/pi/`，将 Sakura 自有工作流与领域能力集中到 `src/sakura/`，形成清晰、可替换的宿主适配边界。

**架构：** `src/main.ts` 仅作为 CLI 入口；`src/pi/` 负责 Pi SDK、InteractiveMode、Extension 和 Pi 类型适配；`src/sakura/` 负责端口、工作流、需求拆解、Review、Git、联网、知识、记忆和配置策略。第一阶段只迁移已有职责，不创建空的预留服务目录，也不替换 Pi Agent Loop。

**技术栈：** TypeScript、Pi SDK、pnpm、Vitest、现有 Sakura Tool Port。

---

## 任务 1：建立迁移后的目录边界测试

- [x] 更新 `test/architecture-boundary.test.ts`，让测试扫描 `src/sakura/` 下的 Sakura 代码，并断言这些文件不直接导入 Pi 包。
- [x] 增加对 `src/pi/` 宿主目录和 `src/main.ts` 入口边界的断言。
- [x] 先运行边界测试，记录迁移前的预期失败，确保测试确实能约束目标结构。

## 任务 2：迁移 Sakura 核心、工作流和领域能力

- [x] 创建 `src/sakura/core/ports/`、`src/sakura/workflow/`、`src/sakura/features/` 目录。
- [x] 将 `src/core/ports/` 移到 `src/sakura/core/ports/`。
- [x] 将 `src/workflow/`（不含 Pi 适配兼容文件）移到 `src/sakura/workflow/`，保留现有 plan/state 子目录层级。
- [x] 将 `src/requirements/`、`src/project-analysis/`、`src/review/`、`src/git/`、`src/network/`、`src/knowledge/`、`src/memory/`、`src/session/` 移到 `src/sakura/features/` 下对应目录。
- [x] 修正源代码、测试和辅助文件中的相对导入路径；不改变运行时逻辑。

## 任务 3：收敛运行时与 CLI 的 Pi 依赖

- [x] 将纯 Sakura 运行时文件 `config.ts`、`provider-config.ts`、`system-prompt.ts` 移到 `src/sakura/runtime/`。
- [x] 将 Pi 耦合的 `create-runtime.ts`、`model-config.ts`、`model-routing.ts`、`usage.ts` 归入 `src/pi/`，并只调整其对 Sakura 配置和能力的导入路径。
- [x] 将当前 CLI 启动实现移到 `src/pi/cli.ts`，使 `src/main.ts` 仅转发 `main` 与 CLI 类型导出。
- [x] 将旧的 `src/workflow/extension.ts` 兼容导出整理为 `src/pi/compatibility.ts`，并更新所有测试与内部导入。

## 任务 4：注册层、文档与测试路径同步

- [x] 更新 `src/pi/register-tools.ts`、`register-commands.ts`、`extension.ts`、`context.ts`、`lifecycle.ts`、`types.ts` 和适配器中的新路径。
- [x] 更新 `README.md` 与 `docs/architecture/sakura-architecture.md` 的目录树、模块边界和示例路径，移除旧的 `src/workflow/theme-selector.ts` 表述。
- [x] 更新所有测试导入路径，并补充至少一个跨目录组合测试，覆盖 CLI 入口仍能创建 Sakura Runtime。
- [x] 检查 `src/sakura/` 不含 Pi import，Pi import 仅出现在 `src/pi/` 与入口转发文件允许的位置。

## 任务 5：回归验证并整理迁移结果

- [x] 运行 `pnpm check`，修复类型与 lint 错误。
- [x] 运行 `pnpm build`，确认 `dist/main.js` 和 bin 入口仍可生成。
- [x] 运行 `pnpm test` 与 `pnpm test:package`，确认现有能力和打包冒烟测试通过。
- [x] 运行 `git diff --check`，确认无空白错误；检查 `git status`，确保只保留本次迁移及此前已有的未提交改动，不执行提交或推送。

## 完成标准

- Pi 依赖与 Pi 宿主实现集中在 `src/pi/`，Sakura 业务代码集中在 `src/sakura/`。
- `src/main.ts` 不再直接依赖 Pi SDK；现有 `sakura`/`skr` 启动方式保持不变。
- `pnpm check`、`pnpm build`、`pnpm test`、`pnpm test:package` 全部通过。
- 本次迁移不改变 Agent Loop，不引入 `onlypi`，也不提交或推送远端。
