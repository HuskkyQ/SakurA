# Sakura updatepi Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 增加 `sakura updatepi` / `skr updatepi`，在 Sakura 源码根目录直接将三个 Pi 依赖更新到最新稳定版本，并自动验证更新结果。

**Architecture:** CLI 只负责识别命令并调用 Sakura Runtime 中的更新服务。更新服务定位带有 `package.json` 和 `pnpm-lock.yaml` 的 Sakura 源码根目录，使用参数数组调用 pnpm，依次运行依赖更新、类型检查、构建和完整测试；已安装的 npm 包因没有锁文件而明确拒绝执行。

**Tech Stack:** Node.js 22、TypeScript、pnpm、Node `child_process`、Node Test Runner。

---

### Task 1: 锁定更新服务和 CLI 分发行为

**Files:**
- Create: `src/pi/pi-update.ts`
- Modify: `src/pi/cli.ts`
- Test: `test/pi-update.test.ts`, `test/cli.test.ts`

- [x] **Step 1: 写失败测试**
  - 使用临时 Sakura 根目录和 fake command runner，验证更新服务依次执行 `pnpm update --latest`、`pnpm check`、`pnpm build`、`pnpm test`。
  - 验证三个包名均被传入，且更新命令失败时不会继续执行验证命令。
  - 验证缺少 `pnpm-lock.yaml` 时返回中文提示且不执行外部命令。
  - 验证 `main(["updatepi"])` 调用更新服务，`main(["--version"])` 和未知参数行为保持不变。

- [x] **Step 2: 实现最小更新服务**
  - 导出 `updateSakuraPiPackages(io, options?)` 和 `SAKURA_PI_PACKAGES`。
  - 使用 `execFile` 参数数组调用 `pnpm`，不拼接 shell 字符串。
  - 从当前模块向上查找 Sakura `package.json` 与 `pnpm-lock.yaml`；找不到时返回失败码。

- [x] **Step 3: 接入 CLI**
  - 在 `main` 的工作区初始化前识别唯一命令 `updatepi`。
  - 更新服务返回 `0` 或 `1`，不进入 InteractiveMode。

### Task 2: 文档和用户可见错误

**Files:**
- Modify: `README.md`
- Modify: `docs/sakura-agent-capability-outline.md`

- [x] **Step 1: 增加命令说明**
  - 说明 `sakura updatepi` 和 `skr updatepi` 更新三个 Pi 包到最新稳定版本。
  - 说明该命令必须在 Sakura 源码目录运行，npm 全局安装目录不作为更新目标。
  - 说明更新后会自动执行 check、build、test。

### Task 3: 验证

**Files:**
- Test: `test/pi-update.test.ts`, `test/cli.test.ts`

- [x] **Step 1: 运行定向测试**
  - `node --import tsx --test test/pi-update.test.ts test/cli.test.ts`
- [x] **Step 2: 运行项目验证**
  - `pnpm check`
  - `pnpm build`
  - `pnpm test`
  - `pnpm test:package`
  - `git diff --check`
