# Sakura Pi TUI Subagent Pulse and Complete Results Design

**日期：** 2026-08-13
**状态：** 已批准，待实现
**范围：** 只调整 Sakura 在 Pi TUI 中的 Subagent 运行提示与终态结果布局

## 1. 背景

第一版已经在 Pi TUI 中为自动 `subagents` 和手动 `/subagent` 提供实时进度、耗时、历史结果卡与批次取消。真实验收发现两个展示问题：

1. 运行中的当前动作虽然每秒更新耗时，但视觉变化不够明显，用户仍可能误以为任务停住。
2. 任务完成后，summary 与任务状态挤在同一行并被截断，用户无法直接读到完整处理结果。

本次只改善这两个交互，不改变 Multi-Agent 的角色、权限、调度、预算、模型选择或安全边界。

## 2. 已确认决策

- 每当显示耗时跨过一个整秒，只让运行中任务的当前动作文本闪烁一次。
- 不闪烁状态圆点、耗时数字、任务标识或整行背景。
- 闪烁采用一次短暂高亮后恢复普通颜色，而不是终端 ANSI blink 属性。
- 任务进入完成、失败、超时、取消或阻塞状态后立即停止闪烁。
- 终态默认完整换行显示 summary 或失败原因，不再单行截断。
- `Ctrl+O` 继续负责展开 task、模型、推理等级、用量、选择理由和 evidence。
- 只修改 Pi TUI；不修改 Sakura OpenTUI。

## 3. 运行中心跳动画

### 3.1 视图状态

`MultiAgentTaskView` 增加一个仅用于显示的短暂脉冲字段 `activityPulse: boolean`。该字段不进入子 Agent Session、模型上下文、Trace 或结构化任务结果。

Progress Controller 继续使用现有一秒心跳更新耗时。每次心跳发生且任务仍为 `running` 时：

1. 把该任务的 `activityPulse` 设为 `true` 并发布快照。
2. 启动一个 180ms 的恢复定时器。
3. 恢复定时器把 `activityPulse` 设为 `false` 并再次发布快照。

同一任务只允许存在一个恢复定时器。新心跳到达时先清除旧定时器，再开始下一次脉冲。事件节流仍用于普通高频进度；脉冲开始与恢复必须形成两次可观察的渲染，不能被 250ms 节流合并掉。

### 3.2 渲染规则

只有以下条件同时满足时，Renderer 才高亮当前动作文本：

- 任务状态为 `running`；
- `activityPulse === true`；
- 当前动作文本非空。

普通帧使用现有正文颜色；脉冲帧使用主题的强调色或粗体。不得输出原始 ANSI blink 控制码，避免不同终端不支持、持续闪烁或影响可访问性。

### 3.3 生命周期

以下情况必须清除所有脉冲恢复定时器并把 `activityPulse` 归零：

- 单任务到达任一终态；
- 批次完成、部分完成、失败或取消；
- Progress Controller `fail()`；
- Progress Controller `dispose()`；
- Widget 或 Tool Block 发布器抛出异常后的清理路径。

清理完成后不得继续发布旧批次的动画快照。

## 4. 完整终态结果布局

### 4.1 默认紧凑视图

运行中与排队中的任务仍保持单行：

```text
● Scout · scout-manual  正在分析…  00:10
```

任务到达终态后改为两层布局：

```text
✓ Scout · scout-manual  已完成  00:27
    结果：src/pi/multi-agent-progress.ts 是多智能体批次执行的进度聚合与发布层……
```

第二层使用 Pi TUI 的 `wrapTextWithAnsi` 按当前终端宽度折行。summary 或 reason 必须完整显示，不使用 `truncateToWidth`，同时沿用 Progress Controller 已有的脱敏与长度上限。

多任务批次按任务顺序分别展示终态 summary。运行中任务仍只显示一行，从而避免长结果与实时动作混在同一行。

### 4.2 展开视图

用户按 `Ctrl+O` 后，在默认完整 summary 之后追加：

- 完整任务文本；
- tier、模型与 thinking；
- turns、Token 与耗时；
- 模型选择理由；
- 全部结构化 evidence。

这些字段也使用终端宽度感知的多行折行。不得重新重复 summary，也不得展示隐藏推理、模型流式草稿或原始工具输出。

### 4.3 终态语义

- `completed`：状态行使用成功语义，第二层标签为“结果”。
- `failed`、`timeout`：状态行与完整原因使用错误语义。
- `cancelled`：使用弱化语义，不显示为错误。
- `blocked`：使用警告语义，并完整显示失败依赖 ID。

## 5. 组件与数据流

```text
Child Agent event
  -> safe activity mapper
  -> Progress Controller
       -> 1s heartbeat
       -> pulse=true snapshot
       -> 180ms restore snapshot
  -> automatic Tool Block or manual Widget

Terminal result
  -> Progress Controller finish/fail
  -> pulse timers cleared
  -> shared renderer
       -> status line
       -> fully wrapped summary/reason
       -> Ctrl+O details and evidence
```

自动 Tool Block、手动运行 Widget 与手动历史 Custom Message 继续复用同一个 `MultiAgentView` 和 Renderer。手动 Widget 运行期间只显示单行状态；终态历史卡才显示完整结果。

## 6. 错误处理与安全

- 脉冲定时器失败或重复清理不得影响任务本身的完成路径。
- Renderer 收到极窄宽度时至少保留一列，并保证每行可见宽度不超过终端宽度。
- summary、reason、task、model、selection reason 与 evidence 继续在进入统一视图前脱敏、去控制字符并限制长度。
- 动画状态与 TUI 快照不得写入模型上下文或 Multi-Agent Trace。
- 本次不提高预算，不改变 `light/standard/deep` 上限。

## 7. 测试与验收

### 7.1 自动测试

- 使用可控时钟验证每次整秒心跳产生一次 `activityPulse=true` 快照和一次恢复快照。
- 验证排队和终态任务不闪烁。
- 验证终态、`fail()` 与 `dispose()` 清除恢复定时器，清理后不再发布快照。
- 验证紧凑运行行仍被限制为一行。
- 验证终态 summary 和失败原因在窄终端中完整折成多行，拼接后与原文一致。
- 验证 `Ctrl+O` 展开模型、用量、选择理由与 evidence，且 summary 不重复。
- 验证所有渲染行的可见宽度不超过终端宽度。
- 运行完整 Node、OpenTUI、类型检查与构建回归。

### 7.2 人工验收

1. 使用 `node bin/sakura.js --tui pi` 启动 Sakura。
2. 运行一个持续至少五秒的 `/subagent scout`。
3. 确认只有当前动作文本每秒短暂闪烁，圆点、时间与整行不闪。
4. 确认完成后动画停止，默认视图完整换行显示处理结果。
5. 按 `Ctrl+O`，确认模型、用量、选择理由与全部证据可见。
6. 测试失败、取消和窄终端，确认原因完整且颜色语义正确。

## 8. 非目标

- 不显示子 Agent 隐藏推理或完整原始对话。
- 不改变自动模型选择、预算与调度。
- 不增加 Implementer 或写权限。
- 不修改 Sakura OpenTUI。
- 不增加用户可配置动画速度或开关。
