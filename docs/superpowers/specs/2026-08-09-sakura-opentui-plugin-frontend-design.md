# Sakura OpenTUI 可插拔前端设计

**状态：** 已确认，待实现计划
**日期：** 2026-08-09
**目标平台：** macOS、Linux
**范围：** Sakura 的可选 OpenTUI 前端、Bun–Node 运行时桥接、Pi TUI 兼容路径、质量与发布门槛。

## 1. 背景与目标

Sakura 当前以 Pi 的 `InteractiveMode` 和 Pi TUI 作为唯一交互层。Pi 负责成熟的
`AgentSession`、Agent Loop、会话、流式输出、工具执行和扩展生命周期；Sakura 在其上提供
需求、任务、Review、Git、检索和记忆等能力。

本设计新增一个独立的 Sakura TUI：它使用 Bun 与 OpenTUI 渲染终端，但不复制或替换 Pi
Agent Loop。用户能够在 Pi TUI 与 Sakura TUI 之间选择；Sakura TUI 使用单列对话为主的混合
式工作区，借助任务状态条、可折叠工具卡片和覆盖层表达 Sakura 的工作流。

最终验收标准是：Sakura TUI 覆盖 Pi 的**内建**交互能力。实现可以分阶段，但不能把某一阶段
误称为完整对齐。

## 2. 已确认的产品决策

1. 默认前端为 Sakura TUI；Pi TUI 始终可通过显式选择使用。
2. 前端选择采用“持久化偏好 + 单次 CLI 覆盖”。
3. Sakura TUI 使用 Bun + OpenTUI；Pi Runtime 继续由真实 Node.js 进程承载。
4. Bun 前端与 Node Runtime Host 通过版本化 JSON Lines 协议通信，不直接共享进程内存。
5. Pi Agent Loop、会话、模型和工具执行不替换；只替换终端交互层。
6. 首期 Sakura TUI 只承诺 Sakura 自有命令、工具和工作流。依赖 Pi 专属 UI 组件的第三方
   扩展继续在 Pi TUI 中使用。
7. 现有 20 套 Sakura/Pi TUI themes 首期保持 Pi TUI 专用；Sakura TUI 采用独立默认视觉。
   跨 TUI theme token 映射是后续独立工作，不包含在本设计。
8. 首期支持 macOS 与 Linux。Windows 的 `--tui sakura` 需明确说明尚未支持；
   `--tui pi` 不受该限制。
9. Sakura TUI 缺少或不兼容 Bun 时必须明确报错，不能静默切换为 Pi TUI。

## 3. 非目标

- 不 fork Pi，不重写 Pi Agent Loop、工具协议或会话格式。
- 不让 Bun 直接加载并承载 Pi Runtime，以免把 Bun/Node 兼容风险带入核心 Agent 路径。
- 不传递 Pi TUI 的组件对象、回调、`custom()` 工厂或自定义编辑器组件到 Sakura TUI。
- 不在本设计中实现 Windows 支持、跨 TUI 主题同步或任意第三方 Pi UI 扩展兼容。
- 不在 Runtime Host 崩溃后自动重放工具调用、Git 操作或模型请求。

## 4. 用户入口与前端偏好

### 4.1 CLI

支持的语法为：

```text
sakura [--tui pi|sakura] [--continue | --session <id>]
skr    [--tui pi|sakura] [--continue | --session <id>]
```

- `--tui` 与会话参数可以任意顺序组合。
- 重复 `--tui`、重复会话选择或未知参数均报错，不猜测用户意图。
- `--tui pi` 启动现有 Pi `InteractiveMode` 路径，不检查 Bun。
- `--tui sakura` 启动 Bun/OpenTUI 前端，并由其启动 Node Runtime Host。
- CLI 参数只覆盖本次启动，不修改用户偏好。

### 4.2 持久化偏好

Sakura 新增自身拥有的配置文件：`$SAKURA_AGENT_DIR/tui.json`。

```json
{
  "version": 1,
  "frontend": "sakura"
}
```

- 首次缺失时等价于 `frontend: "sakura"`，并以用户私有文件权限写入。
- 该文件不从 Pi 复制，也不写入 Pi 目录或 Pi 的 `settings.json`。
- 在任一前端输入 `/tui pi` 或 `/tui sakura` 可更新该偏好，并显示“已保存，重启 Sakura 后生效”。
- 前端不支持热切换；当前 TUI 保持运行，下一次启动才读取新偏好。

### 4.3 主题行为

- `sakura --tui pi` 保持现有 `/theme` 和 20 套主题行为。
- `sakura --tui sakura` 首期使用 Sakura OpenTUI 内置默认 token；其 `/theme` 明确说明
  “现有主题仅在 Pi TUI 可用，请使用 `sakura --tui pi`”，不显示无法应用的选择器。

## 5. 进程与模块架构

```text
bin/sakura.js
  └─ Node CLI launcher
       ├─ frontend = pi
       │    └─ 当前 src/pi/cli.ts → Pi InteractiveMode → Pi TUI
       └─ frontend = sakura
            └─ Bun OpenTUI frontend
                 ├─ 唯一持有真实终端、raw mode、鼠标、键盘与 renderer
                 └─ 启动 Node Sakura Runtime Host
                       ├─ src/pi/runtime.ts 的 createSakuraRuntime()
                       ├─ Pi AgentSession / Agent Loop
                       ├─ Sakura Extension、工作流与工具
                       └─ Sakura UI bridge
```

建议目录边界如下：

```text
src/
├── pi/                              # Pi SDK 与当前 Pi TUI 适配，继续保留
│   ├── cli.ts                       # 参数解析与前端分发
│   ├── runtime.ts                   # Pi Runtime 装配
│   └── ...
└── sakura/
    └── tui/
        ├── preference.ts            # tui.json 的读写和前端选择
        ├── protocol/                # JSONL schema、版本和共享消息类型
        ├── host/                    # Node Runtime Host、内建命令控制器与 Pi ExtensionUI bridge
        └── opentui/                 # Bun-only renderer、状态、组件与快捷键
```

`src/sakura/tui/protocol/` 不导入 Pi、OpenTUI 或终端实现；它仅定义可序列化的消息契约。
`src/sakura/tui/opentui/` 不导入 Pi 包；它只消费协议状态。`src/sakura/tui/host/` 是唯一把
Pi 的 `AgentSession` / `ExtensionUIContext` 映射到 Sakura UI 协议的位置。

Pi 的 `InteractiveMode` 自身承载许多内建 Slash 命令的 UI 编排，Sakura TUI 路径不能实例化它。
因此 Host 增加一个内建命令控制器：Sakura 扩展命令、技能和 prompt template 仍通过
`session.prompt()` 处理；Pi 内建命令由控制器按公开的 Session/Runtime/Settings API 编排成协议
事件。P3 建立一张完整命令登记表，将每一个 Pi 内建交互归为 `session`、`runtime` 或 `host-ui`
实现，并在回归测试中验证行为；第三方 Pi custom UI 是唯一允许排除的类别。

## 6. Bun–Node JSON Lines 协议

### 6.1 传输规则

- Bun 前端以参数数组启动 Node Host，不经 shell 拼接命令。
- Host 的 `stdin` 接收前端命令，`stdout` **只**输出一行一个 JSON 的协议事件。
- Host 的 `stderr` 承载日志、诊断和堆栈；它绝不进入协议解析器。
- 所有协议消息必须通过 TypeBox schema 校验；未知版本、未知必填字段或非法消息直接终止桥接。
- 每一条消息包含 `protocol: 1`、`type` 和单调递增的 `eventId` 或 `requestId`。
- 单帧最大 1 MiB。超过该大小的工具输出、Diff 或图片信息拆分为多个事件，或写成
  工作区相对的受控 artifact 引用；不把秘密、认证内容或任意绝对本机路径写入协议。

### 6.2 握手

```text
Node Host → host_hello      { protocol, hostVersion, capabilities }
Bun UI    → frontend_ready  { protocol, uiVersion, terminalCapabilities }
Node Host → runtime_ready   { session, model, workspaceLabel, initialState }
```

Host 在收到兼容的 `frontend_ready` 前不得创建 `AgentSession`。因此协议版本不匹配时没有
模型调用、工具调用或会话副作用。

### 6.3 UI 到 Host 的命令

最小命令集合为：

```text
prompt, steer, follow_up, abort,
command, new_session, switch_session, fork_session, navigate_tree,
set_model, set_thinking, set_tools_expanded,
ui_response, ui_cancel, shutdown
```

`command` 负责内建 Slash 命令和 Sakura 命令。Sakura 扩展命令通过 `session.prompt()` 执行，
Pi 内建命令由 Host 的命令控制器执行；前端只负责输入、补全展示和结果呈现。

### 6.4 Host 到 UI 的事件

最小事件集合为：

```text
assistant_delta, message_final,
tool_start, tool_update, tool_end,
queue_changed, status_changed, notification,
session_changed, model_changed, usage_changed,
ui_request, ui_cancelled, diagnostic, shutdown_complete
```

`assistant_delta` 保持顺序并可增量渲染。工具卡片默认折叠；用户展开后才渲染完整结果。

### 6.5 Extension UI bridge

Pi `ExtensionUIContext` 中下列能力映射为普通 JSON：

```text
select, confirm, input, editor,
notify, setStatus, setWorkingMessage, setWorkingVisible,
setWorkingIndicator
```

`select`、`confirm`、`input`、`editor` 转为：

```text
ui_request { requestId, kind, title, payload }
ui_response { requestId, status: "ok" | "cancelled", value }
```

- 同一时刻只显示一个阻塞式交互请求；后续请求按顺序排队。
- 取消、超时、会话切换、Host shutdown 和前端断开均发送 `ui_cancel` 并解析对应 Promise，
  防止 Agent Loop 永久等待。
- `setHeader`、`setFooter`、`setWidget` 当前没有 Sakura 使用方，且其 Pi 形式接收不可序列化的
  组件工厂；首期不桥接。将来确有 Sakura 能力需要时，先定义纯 JSON 的 Sakura widget descriptor，
  再把它加入协议，不能传递 Pi 组件。
- `custom()`、自定义 editor component 和直接的 Pi `Theme` 实例返回“当前 Sakura TUI 不支持，
  请使用 `sakura --tui pi`”的受控错误，不尝试跨进程传递组件。

## 7. 交互体验与能力分期

### P0：桥接基础

- `--tui` 参数、`tui.json` 偏好、Bun/TTY/平台检查。
- Bun 前端启动 Node Host、版本握手、JSONL 解析、stderr 诊断和有序 shutdown。
- 基础 UI 请求队列、协议 schema、消息大小限制与错误页。

### P1：可日常使用的对话核心

- 多行编辑、Slash 补全、命令提交、普通文本粘贴和消息历史。
- 流式 Markdown、代码块、链接、状态栏、工作中指示器和通知。
- 默认折叠的工具卡片、工具展开、停止、follow-up 排队与队列恢复。
- `select`、`confirm`、`input`、`editor` 的 Sakura 原生覆盖层。

### P2：可完成编码任务的 Sakura 工作台

- Sakura 混合布局：单列转录、紧凑任务状态条、工具卡片、命令面板以及按需打开的抽屉/覆盖层。
- 代码与 Diff 查看、Markdown/代码选择、工作区相对文件引用。
- 图片附件和图片消息呈现，包含剪贴板失败时的明确文本降级。
- 会话新建、继续、选择、树导航、分叉、模型选择、thinking 设置和工具展示控制。
- Sakura 的需求、计划、Trace、Review、Git 和回归测试状态可从任务条或详情面板读取。

### P3：Pi 内建交互对齐验收

- 补全 Pi 内建命令、选择器、快捷键和关键盘行为的对齐表。
- 对齐会话树、重试、压缩、错误、队列和模型切换的反馈。
- 对齐终端 resize、鼠标、文本选择、剪贴板、低能力终端提示和无障碍可读性。
- 仅排除本设计第 3 节已经声明的 Pi 专属第三方自定义 UI 能力。

### 键盘与退出语义

Sakura TUI 对齐 Pi 的可观察语义：

- `Escape`：流式运行时请求 abort；Bash 运行时中止 Bash；空编辑器时保留 Pi 设置中的双击
  Escape 行为。
- `Ctrl+C`：第一次清空编辑器；500ms 内再次触发时退出。
- 空编辑器的 `Ctrl+D`：退出。
- `/quit`：有序退出。
- `SIGTERM` / `SIGHUP`：停止前端输入、让 Host 释放会话资源，再恢复终端状态。

## 8. 生命周期与故障恢复

### 8.1 正常退出

1. Bun UI 接收退出动作，暂停新输入并发送 `shutdown`。
2. Node Host 停止接收新命令，取消未完成 UI 请求，释放 Pi Runtime 并刷新可刷新状态。
3. Host 发送 `shutdown_complete` 后关闭协议流。
4. Bun UI 先 `renderer.destroy()` 恢复鼠标、光标、raw mode 和屏幕，再以 Host 的退出码退出。

### 8.2 失败策略

| 场景 | 行为 |
| --- | --- |
| Bun 缺失或版本不满足受测范围 | 不回退；显示安装指引和 `sakura --tui pi`。 |
| 非 macOS/Linux | `--tui sakura` 直接说明不支持；`--tui pi` 可照常选择。 |
| 协议握手失败 | 退出且不创建 AgentSession。 |
| Host 初始化失败 | UI 显示脱敏诊断并退出；不启动部分可用会话。 |
| Host 运行中崩溃 | UI 显示退出状态和 `sakura --continue` / `sakura --session <id>` 恢复方式；不自动重放任何工具。 |
| Bun 前端崩溃或被关闭 | 启动器请求 Host 有序退出；超时后终止 Host，避免孤儿进程。 |
| Pi 专属 custom UI | 提示转用 `sakura --tui pi`。 |
| 协议帧非法或过大 | 断开桥接并写 stderr 诊断；不把原始秘密或环境变量回显给用户。 |

会话恢复只恢复已经持久化的会话状态，不恢复中断时尚未确认完成的外部副作用。Git、文件写入和
网络工具必须由用户在恢复后重新确认或重新触发。

## 9. 测试与发布标准

### 9.1 测试层次

1. **协议单测**：schema、版本、requestId、顺序、取消、未知消息、截断、1 MiB 限制和脱敏。
2. **Host 集成测试**：真实 Pi `AgentSession` 的流式、工具、abort、排队、会话切换与 UI 请求。
3. **OpenTUI 视图测试**：输入、焦点、快捷键、抽屉、工具折叠、Markdown、Diff 和状态条。
4. **PTY 端到端测试**：macOS 与 Linux 上的启动、提交、流式、Ctrl+C、Ctrl+D、恢复、resize、
   崩溃清理与 Host 退出。
5. **双前端回归**：`--tui pi` 必须继续通过现有主题、会话、配置和包冒烟测试。

### 9.2 发布门槛

Sakura TUI 发布前至少满足：

```text
pnpm check
pnpm test
pnpm build
pnpm test:tui
pnpm test:package
```

- `test:tui` 必须在 macOS 和 Linux 的受测 Bun 版本上通过。
- `test:package` 必须在从 npm 归档安装的环境中验证 `sakura`、`skr`、Pi TUI 和 Sakura TUI
  的入口、资源与错误提示。
- 包中必须包含 `dist` 内的 Bun 前端入口；Bun 本身是用户明确安装的运行时，不被 npm 包静默下载。
- README 必须说明 Node 版本、受测 Bun 版本范围、macOS/Linux 支持、前端选择、缺 Bun 的处理和
  Pi TUI 回退命令。
- 现有 20 套 Pi TUI themes 继续通过现有主题测试。

## 10. 实施完成定义

以下条件同时满足时，Sakura OpenTUI 前端才可标为完成：

1. 用户可以持久化选择并通过 `--tui` 单次覆盖 Pi / Sakura 前端。
2. Sakura TUI 在 macOS 与 Linux 的受测环境中能用 Bun 启动真实 Node Pi Runtime Host。
3. 协议只使用 JSONL，stdout 不被日志污染，交互请求不会死锁或在取消后悬挂。
4. Pi Agent Loop、模型、会话、工具和 Sakura 工作流在 Sakura TUI 路径中实际运行，未被替换为
   独立模拟逻辑。
5. P3 的 Pi 内建交互对齐清单全部通过，且 Pi TUI 路径没有回归。
6. Host 崩溃不会重复外部副作用，终端退出后不会遗留 raw mode 或孤儿进程。
7. 所有发布门槛在 macOS 与 Linux 上有可复现的通过记录。
