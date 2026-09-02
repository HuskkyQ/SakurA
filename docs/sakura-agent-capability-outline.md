# Sakura Coding Agent 能力路线大纲

> 用途：作为 Sakura 后续设计、开发、测试和验收的长期参考清单。
>
> 更新时间：2026-08-31

> 本次同步以当前工作树、源码、测试和 README 为准；当前能力状态是本地工作树的核验结果，不代表已发布 npm 版本。工作树仍有未提交改动。

## 1. 使用方式

每次开发新能力时，先在本文件中确认所属模块、当前状态和完成标准，再补充设计文档、实现计划和测试。

安装后可使用 `sakura` 或简写命令 `skr` 启动同一个 Sakura Agent；在 Sakura 源码目录执行 `sakura updatepi` 或 `skr updatepi` 可将三个 Pi 包更新到最新稳定版本，并自动运行检查、构建和测试。

联网搜索需要配置 `SAKURA_TAVILY_API_KEY`（也兼容 `TAVILY_API_KEY`）；抓取公开 URL 不需要搜索 Key。单次任务默认最多运行 40 个回合、10 分钟，可通过 `SAKURA_MAX_TURNS` 和 `SAKURA_MAX_DURATION_MS` 调整。

模型和认证默认使用 Sakura 独立目录 `~/.sakura/agent`（可通过 `SAKURA_AGENT_DIR` 覆盖）。首次启动只从 Pi 复制 `settings.json`、`models.json`、`models-store.json`、`auth.json` 和 `keybindings.json`，之后不再持续同步。交互中可使用 Pi 内置 `/model`，也可使用 Sakura 专属 `/sakura-model` 或 `/sakura-model provider/model` 手动切换；`/sakura-status` 会显示当前 Provider 和模型。自动路由默认关闭，可使用 `/sakura-routing on|off`，并通过 `/sakura-routing set <任务类型> <provider/model>` 和 `/sakura-routing fallback <provider/model...>` 配置；配置保存在 Sakura 独立目录的 `routing.json`。

从源码工作副本启动时，Sakura 会静默检查 `pi-coding-agent`、`pi-ai` 和 `pi-tui`；有更新才执行更新、检查、构建和测试，成功不写入启动界面，失败只保留一条 Sakura 错误。网络检查失败时继续使用当前版本；全局 npm 安装没有锁文件，不自动改写依赖。手动执行 `sakura updatepi` 才显示完整更新日志。

可选的 RAG Embedding 配置保存在 Sakura 独立目录的 `knowledge.json`，只引用该目录 `models.json` 中已有的 Provider/模型，不把密钥写入知识配置。例如：

```json
{
  "embedding": {
    "provider": "openai",
    "model": "text-embedding-3-small",
    "dimensions": 1536,
    "batchSize": 32
  }
}
```

未配置 `knowledge.json`、模型认证失败、网络请求失败或向量维度不一致时，Sakura 保留关键词检索，不会因为 Embedding 不可用而阻断项目理解。

状态标记：

- `[x]` 已实现并有测试覆盖
- `[~]` 由 Pi 底座提供或仅实现部分能力，Sakura 还没有完整控制
- `[ ]` 尚未实现

完成一项能力至少需要：实现、自动化测试、失败路径、用户可见行为说明和安全边界。

## 2. Agent 参考能力模型

Sakura 以以下组合构成完整 Coding Agent：

```text
模型与路由
  + Agent Loop
  + 工具 / Skills / Extensions
  + 项目理解与代码智能
  + 需求分析与任务规划
  + 编码、测试与 Code Review
  + Git 与交付流程
  + 短期状态、长期记忆与 RAG
  + 安全、权限与人工确认
  + 交互、可观测性与评测
```

### 2.1 当前代码架构

Sakura 的入口和 Pi 适配边界如下：

```text
src/main.ts → src/pi/cli.ts → src/pi/runtime.ts → src/pi/extension.ts
                                           ↓
                 src/sakura/workflow + src/sakura/features/*
```

- `src/pi/` 只负责把 Pi Extension、命令、工具和生命周期事件接到 Sakura 能力模块。
- `src/sakura/runtime/` 负责 Sakura 自己的配置目录、Provider 校验和系统提示；Pi Model/Session 类型适配保留在 `src/pi/`。
- `src/sakura/workflow/` 负责需求确认、任务计划、状态持久化、Trace 和修改门禁，不依赖终端 UI。
- `src/sakura/workflow/state/` 和 `src/sakura/workflow/plan/` 是状态与计划的细分模块。
- `src/sakura/features/` 下的 `review`、`git`、`network`、`knowledge`、`memory`、`session`、`requirements` 和 `project-analysis` 是相对独立的领域能力。

完整目录、依赖方向和持久化边界见 [`docs/architecture/sakura-architecture.md`](architecture/sakura-architecture.md)。

### 2.2 已实现能力与主要实现方式

下面只列当前工作树中已经有源码和测试证据的能力；`[~]` 项表示 Pi 或 Sakura 已提供基础能力，但仍有明确边界，不能按“完整实现”对外描述。

| 模块 | 已实现内容 | 主要实现方式 | 当前边界 |
| --- | --- | --- | --- |
| Pi 运行时与宿主适配 | 独立 Sakura CLI、Pi AgentSession、Sakura 工具和命令 | `src/pi/cli.ts` 解析入口，`src/pi/runtime.ts` 装配 `SettingsManager`、`SessionManager`、Model Runtime 和 inline `sakura-workflow`，`src/pi/extension.ts` 统一注册工具、命令和生命周期 | Agent Loop、流式输出、会话和多模态消息仍由 Pi 提供；Sakura 通过 `src/pi/` 做适配 |
| 配置隔离与启动策略 | Pi 与 Sakura 配置分离，主题只写 Sakura；启动期 Pi 更新和 Pi 自身更新提示静默 | `src/sakura/runtime/config.ts` 使用 `~/.sakura/agent`；首次只复制允许的初始化文件；Pi TUI 运行期间临时设置 `PI_CODING_AGENT_DIR`；`src/pi/runtime.ts` 用内存 override 隐藏 Pi 启动横幅/Changelog；`src/pi/pi-update.ts` + `src/pi/cli.ts` 负责静默检查和更新 | 首次初始化仍可从 Pi 复制配置；自动更新仅适用于带 `pnpm-lock.yaml` 的 Sakura 源码工作副本 |
| 需求、计划与修改门禁 | 需求确认、结构化计划、依赖任务、步骤门禁和 fail-closed 修改 | `submit_requirements`、`suggest_plan`、`submit_plan`、`update_plan`、`task_readiness` 写入 `TaskStore`；`src/sakura/workflow/policy.ts` 和生命周期钩子在每次 `edit`、`write`、`bash` 前检查确认、计划步骤、Git 和 mutation barrier | 模型语义拆解仍是确定性规则与 Agent 配合，不是独立规划模型 |
| 项目理解与代码智能 | 项目扫描、符号查询、相对依赖和静态调用关系 | `src/sakura/features/project-analysis/scan.ts` 做边界扫描；`symbols.ts` / `symbol-tool.ts` 解析 TypeScript/JavaScript 顶层符号、导入和可解析调用边；结果限制路径、文件数、字节数并做会话内增量缓存 | 不支持 LSP、完整类型系统、动态调用和跨进程持久化索引 |
| Review、测试与 Git 交付 | Diff Review、影响分析、相关测试选择、失败诊断、受控分支交付 | `review_changes` 读取受限 Diff；`impact.ts`、`semantic.ts` 比较导入依赖和 AST 导出/签名；`run_checks` 选择脚本并在高风险时升级完整检查；`git/tool.ts` 和 Git service 执行 fetch、`pull --ff-only`、分支、commit、push、PR、merge、rollback 门禁 | 覆盖率、完整冲突自动解决、完整变更日志和 OS 级沙箱未实现 |
| Provider、模型与用量 | Sakura 模型目录、手动切换、任务路由、备用模型和统计 | `models.json` / `auth.json` 由 Pi Model Runtime 读取但目录归 Sakura；`/model`、`/sakura-model` 通过 `src/pi/model-config.ts` 切换；`src/pi/model-routing.ts` 按任务、成本、质量或 balanced 策略选择；`/sakura-usage` 读取 Pi `SessionStats` | 没有自定义 Provider 协议；延迟、成功率、费用预算和限流仍待补充 |
| 知识、项目记忆与用户记忆 | 本地知识索引、可选 Embedding、混合检索、项目/用户记忆 | `knowledge_index` 按规范化工作区对白名单文本做 hash 增量索引；`knowledge_search` 混合关键词/向量并用本地 MMR 重排；`memory_*` 与 `user_memory_*` 分开持久化，写入/删除要求 `confirmed=true` 并拒绝凭据 | 无独立向量数据库、远程重排、自动记忆抽取和多用户隔离 |
| Multi-Agent v1 | 固定只读 Scout、Planner、Reviewer；自动 `subagents` 和手动 `/subagent`；依赖、并发、取消和恢复 | `MultiAgentCoordinator` 获取 durable mutation lease；`SubagentScheduler` 按 DAG 调度最多 3 路任务；`selection.ts` 按用户覆盖 → 角色档位 → 自动难度 → 主模型回退选模型/推理等级；`PiSubagentRunner` 创建内存 Pi Session，只注册只读分析工具；结果经 schema、脱敏和字节限制后返回 | 最多 6 个任务；子 Agent 不能写文件、Shell、联网、批准或递归委派；没有 Implementer、可写工作树或主任务并行执行 |
| 终端交互与可观测性 | Pi TUI、Sakura OpenTUI、工具卡、任务轨道、Multi-Agent 进度和 Trace | OpenTUI 由 Bun 前端 + Node Runtime Host 通过 JSONL 协议通信；Pi TUI 使用 `src/pi/multi-agent-progress.ts` 聚合事件、心跳脉冲和用量，`multi-agent-render.ts` 渲染可展开结果；启动头部由 `src/pi/startup-ui.ts` 显示 Sakura 与 Skills 数量，`Ctrl+O` 展开详情 | Multi-Agent 结果目前只接入 Pi TUI；Web UI、IDE 插件和跨会话任务看板未实现 |

主要测试证据位于 `test/cli.test.ts`、`test/system-prompt.test.ts`、`test/multi-agent-*.test.ts`、`test/pi-startup-ui.test.ts` 和 `test/tui/`；完整核验命令见第 4 节。

## 3. 能力总清单

### 3.1 模型与推理

- [~] Provider 抽象和统一模型接口（由 Pi ModelRuntime 提供，Sakura 已隔离配置但尚未自定义 Provider 协议）
- [x] 多模型手动切换（Pi `/model` 与 Sakura `/sakura-model`）
- [x] 按任务自动选择模型（可配置 coding/review/analysis/general 路由，默认关闭）
- [~] 质量、速度、成本策略（`/sakura-routing strategy cost|quality|balanced` 已按模型目录价格、推理能力、上下文窗口和最大输出做确定性选择；无延迟数据时不推断速度）
- [~] 流式输出（由 Pi 交互运行时提供，Sakura 尚未自定义流式协议）
- [~] 多轮对话（由 Pi Agent Loop 提供）
- [~] 文本、图片等多模态输入（图片需求路径已支持，能力依赖模型）
- [~] 超时、重试、限流和模型降级策略（瞬时错误沿用 Pi 原生重试；确定性 Provider 错误按 Sakura 备用模型顺序重试，细粒度预算和限流待补充）
- [x] Token、费用和上下文窗口统计（`/sakura-usage` 读取 Pi SessionStats，覆盖会话累计 Token、费用和当前上下文占用）

### 3.2 Agent Loop 与任务执行

- [~] 观察 → 工具调用 → 结果处理 → 继续执行（由 Pi 底座提供）
- [~] 结构化任务计划和依赖管理（已支持 `suggest_plan` 确定性拆解、`task_readiness` 就绪任务发现、里程碑、子任务、依赖校验，以及带类型计划的当前实现/测试步骤门禁；模型语义拆解仍待补充）
- [~] 子任务并行预览与执行（`task_readiness` 根据依赖和作用范围给出只读并行候选；Multi-Agent v1 已支持最多 6 个只读任务、最多 3 路并发和 DAG 依赖，主任务实现并行与更细粒度资源配额仍待补充）
- [~] 中断、恢复、重试和循环检测（已增加回合/时间保护、脱敏结构化 Trace、检查点、`/sakura-trace`、`/sakura-resume` 和 `/sakura-cancel`；存在未确认修改时仍需人工检查，自动重放和细粒度步骤重试待补充）
- [~] 最大步数、预算和执行时间限制（已实现回合数和时间限制，费用预算待补充）
- [~] 多 Agent / Subagent 协作（v1 已支持固定 `Scout`、`Planner`、`Reviewer` 只读角色、自动 `subagents` 工具、手动 `/subagent`、难度分级选模、硬预算、取消、Trace 和 durable lease；当前仅 Pi TUI 展示，Implementer、可写工作树和 Sakura OpenTUI 展示仍待补充）
- [x] 需求未确认时阻止修改类操作

### 3.3 工具、Skills 与 Extensions

- [x] 文件读取、搜索、目录分析
- [x] 受策略控制的文件修改和 Bash
- [x] `inspect_project` 项目检查工具
- [x] `submit_requirements` 结构化需求工具
- [x] `review_changes`、`submit_review` 和 `run_checks` 质量闭环工具
- [x] 同时加载共享 `~/.agents/skills` 与 Sakura 专属 `~/.sakura/agent/skills`，同名 Skill 由 Sakura 专属版本覆盖
- [x] 工具路径、命令和输出安全检查
- [~] 仅加载 Sakura 内置工作流扩展
- [ ] 可配置的 Skills 生命周期和版本管理
- [~] HTTP/API 外部工具（已支持 Tavily 搜索和公开 URL 抓取）
- [ ] 工具超时、重试、权限和资源配额

### 3.4 项目理解与代码智能

- [x] 项目类型、清单、入口和 README 初步识别
- [x] 有边界的目录结构树扫描
- [x] 深度、条目数和工作区范围限制
- [x] 符号链接越界和恶意仓库内容防护
- [~] AST 分析（已支持 TypeScript/JavaScript 导入 AST、`inspect_symbols` 符号提取，以及 Review 对 Git 基线和当前代码的导出符号/签名比较；完整类型系统语义仍待补充）
- [~] 依赖图和调用链分析（已支持相对导入依赖图向受影响文件和测试传播，并将语义变化关联到调用方；动态调用、方法分派和完整符号级调用链仍待补充）
- [x] 有边界的符号索引（`inspect_symbols` 支持 TypeScript/JavaScript 顶层函数、类、接口、类型、枚举、变量和导出标记查询）
- [~] 符号索引增量更新（会话内复用未变化文件并清理删除文件，跨进程持久化和更细粒度依赖失效仍待补充）
- [ ] LSP / 类型系统集成
- [~] 测试与实现的关联分析（已支持依赖图传播到受影响测试和脚本选择）
- [ ] 代码结构可视化

### 3.5 需求分析与规划

- [x] 从文本和图片提取需求
- [x] 区分 Bug、功能新增和非功能要求
- [x] 提取验收标准
- [x] 识别不明确内容
- [x] 为不明确问题提供多个合理假设
- [x] 用户确认需求后才允许修改
- [x] 重新提交需求时使旧确认失效
- [~] 需求清单可作为执行边界，并可通过 `suggest_plan` 生成结构化任务计划；未提交计划不得修改代码
- [~] 任务依赖和进度跟踪（已支持依赖顺序、里程碑状态同步、状态持久化和作用范围不冲突的并行预览；实际并行编排仍待补充）
- [x] 变更影响分析（基于 AST 依赖图识别受影响文件，配置/未知变更自动升级为完整检查）
- [x] 需求与代码、测试、提交的追踪关系（`trace_requirements` 提供确定性只读映射和未关联项告警）

### 3.6 编码与修改

- [x] 受确认门禁保护的代码修改
- [x] 修改前持久化 mutation barrier
- [x] Bash 修改也进入持久化 barrier
- [x] 崩溃、重启、失败和旧结果的安全恢复
- [x] 工作区路径限制和符号链接检查
- [ ] 自动格式化和 lint 修复编排
- [ ] 自动补充单元测试
- [ ] 多文件变更计划和冲突检测
- [~] 失败回滚和变更预览（Git 交付提供 commit 预览和受控 revert，完整冲突回滚编排仍待补充）

### 3.7 测试、验证与 Code Review

- [x] 基础自动化测试和类型检查
- [x] 构建验证和依赖安全审计
- [x] 工具结果、异常路径和并发状态测试
- [~] 自动识别新增代码的潜在问题（`review_changes` 对新增行提供凭据字面量、eval、显式 any、调试输出等提示；`run_checks` 另提供导出删除、公共符号签名变化和新增导出的 AST 语义证据，最终语义判断仍由 Agent 完成）
- [x] Diff 级 Code Review（`review_changes` 已覆盖已跟踪和未跟踪文件）
- [x] 严重级别、文件位置和修复建议（`submit_review` 校验并持久化字段）
- [~] 自动运行项目已有 check、test、build 脚本（`run_checks` 支持受控脚本、AST 影响分析、语义高风险变化自动升级完整检查和变更相关测试选择，脚本生态仍有限）
- [x] 回归测试选择（按变更路径匹配 `test:*` 脚本）
- [~] 失败诊断（已覆盖类型、断言、Lint、超时和环境错误的启发式分类）
- [ ] 性能、安全和覆盖率检查
- [x] Review 结果必须经过用户确认才能修改（未解决 Review 通过策略门禁，用户输入“确认修复”后放行）

### 3.8 Git 与交付

- [x] Git 状态和分支状态读取
- [x] pull 最新代码（限定为 fetch + `pull --ff-only`）
- [x] 创建独立开发分支（`sakura/feat/*`、`sakura/fix/*` 或 `sakura/task/*`）
- [x] 保护 `main` / 主分支（交付工具只允许 `sakura/*` 开发分支）
- [x] 生成和审核 commit（任务完成、Review、测试和用户确认门禁）
- [x] push 前检查（工作区干净、分支校验和显式确认）
- [~] Pull Request 创建（GitHub API 已支持，需要配置 GitHub Token）
- [~] 合并前测试和审批（Sakura 侧门禁已支持，仓库保护规则由 GitHub 负责）
- [~] 冲突分析与辅助解决（阻断并报告原因，自动辅助解决仍待补充）
- [~] 合并、回滚和变更日志（GitHub 合并和受控 revert 已支持，完整回滚 PR/变更日志仍待补充）

### 3.9 记忆、持久化与 RAG

- [x] 需求、确认、版本和 changed files 持久化
- [x] CAS 并发保护和跨进程锁
- [x] 崩溃后 fail-closed 恢复
- [~] Pi SessionManager 提供会话管理；Sakura 已支持仅限当前工作区的持久化会话查询和受限时间线回读（`session_search`、`session_read`、`/sakura-history`）
- [~] 完整持久化对话查询（已有受限 JSONL 会话搜索与时间线回读；语义检索、跨会话聚合和完整导出仍待补充）
- [~] 用户长期记忆（已支持独立 `user_memory_status`、`user_memory_search`、`user_memory_save`、`user_memory_delete`；自动抽取和多用户隔离仍待补充）
- [x] 项目长期记忆 MVP（`memory_status`、`memory_search`、`memory_save`、`memory_delete`；本地 JSON、工作区隔离、过期过滤、敏感信息拒绝和显式确认门禁）
- [~] 文档导入、切分和元数据管理（`knowledge_index` 已支持项目级白名单文件、行切分、hash 和来源元数据）
- [~] 向量数据库和 embedding（已支持按 chunk hash 增量生成 Embedding，并在 Sakura `knowledge/` 下以受限权限保存本地向量；暂未引入独立向量数据库）
- [~] 混合检索、重排和来源引用（已支持关键词/向量混合排序、本地 MMR 确定性重排、近重复片段抑制、失败回退、安全的 `pathPrefix` 范围过滤及来源路径、行号和索引更新时间；远程重排模型待补）
- [~] 知识更新、删除、去重和权限隔离（源码索引已支持 hash 增量更新、删除文件清理、过期索引检测和按规范化工作区隔离；项目记忆已支持显式删除和工作区隔离，更细粒度 ACL 待补）

### 3.10 安全与权限

- [x] Prompt Injection 基础防护
- [x] 不可信项目扩展、Skills、Prompt 和上下文隔离
- [x] API Key、Token、密码、私钥和 URL 凭据脱敏
- [x] 文件路径工作区限制
- [x] Git、危险命令和模糊 Shell 语法限制
- [x] 所有修改操作的人机确认门禁
- [x] 工具结果和 `details` 的递归安全处理
- [x] 锁、并发、stale recovery 和 CAS 防护
- [ ] OS 级沙箱
- [~] 网络域名和出站访问控制（已限制为公开 HTTP(S) URL，完整白名单待补充）
- [ ] 完整审计日志和权限策略配置

### 3.11 交互与产品化

- [x] 本地 CLI 交互入口
- [x] 中文系统提示和需求展示
- [x] 确认、阻断和恢复原因提示
- [~] 工具调用过程的可视化（Pi TUI 提供工具块和 Multi-Agent 任务行的流式状态、文本脉冲及结构化结果；Sakura OpenTUI 提供可折叠 Tool Card，Multi-Agent 在 OpenTUI 中尚未接入）
- [x] Pi TUI 启动摘要和 Skills 折叠（默认只显示 Sakura 标识与 Skills 数量，`Ctrl+O` 展开/收起名称；Pi 启动横幅、Changelog 和包更新提示不进入 Sakura 启动界面）
- [~] Diff 预览和审批界面（Sakura OpenTUI 已提供工作区 Diff overlay；统一的跨前端 Diff 审批闭环仍待补充）
- [~] 任务进度和阶段展示（`/sakura-status`、Sakura OpenTUI Task Rail 和 Pi TUI Multi-Agent 进度行均可展示状态；完整跨会话任务看板仍待补充）
- [~] 双终端前端（Pi TUI 与 Sakura OpenTUI；OpenTUI 使用 Bun + Node Runtime Host，并提供对话、工具卡、任务栏、会话抽屉、对话框、图片附件和命令面板）
- [ ] Web UI
- [ ] IDE 插件
- [~] 中断、继续和历史任务管理（Trace MVP 支持活动任务、历史执行事件查看和安全检查点恢复；跨会话完整任务管理待补充）
- [ ] 多用户、角色和权限管理

### 3.12 工程化、观测与评测

- [x] TypeScript 类型检查
- [x] 自动化测试
- [x] 构建和依赖审计
- [x] Sakura 独立配置目录，并在首次启动时复制 Pi 的模型、认证、设置和快捷键配置
- [x] 启动期 Pi 依赖检查与静默更新（源码工作副本自动检查 `pi-coding-agent`、`pi-ai`、`pi-tui`；更新失败停止启动，检查网络失败继续使用当前版本）
- [~] Provider、模型和工具配置管理（Provider/模型从 Sakura `models.json` 加载，认证使用 Sakura `auth.json`，选择结果写入 Sakura `settings.json`；`/sakura-config status|validate` 提供脱敏校验，`migrate` 提供先校验、默认不覆盖的 Pi 配置迁移，交互式编辑器和 JSONC 完整兼容仍待补充）
- [x] 结构化日志和 Trace（本地脱敏 JSONL 事件、任务摘要、检查点和 `/sakura-trace` 查看）
- [~] Token、费用、延迟和成功率指标（Token/费用/上下文已可通过 `/sakura-usage` 查看，延迟、成功率和持久化指标待补充）
- [ ] 失败样本收集和回放
- [ ] Agent 基准评测集
- [ ] 安全回归测试集
- [ ] Docker / 服务化部署
- [ ] npm 或内部包发布
- [ ] 版本迁移和兼容性策略

## 4. Sakura 当前基线

> 2026-08-31 现场核验：`pnpm check`、`pnpm build`、`pnpm test`（387 项）、`pnpm test:tui`（109 项）、`pnpm test:package` 和 `git diff --check` 均通过。以下状态描述的是当前工作树，不是已发布包的兼容承诺。

### 已完成的第一阶段基础能力

- Pi 交互式 Coding Agent 运行时。
- Pi TUI 与 Sakura OpenTUI 双终端前端；Sakura OpenTUI 使用 Bun + Node Runtime Host，提供对话工作台、工具卡、任务栏、会话抽屉、对话框、Diff overlay、图片附件和命令面板。
- CLI 启动参数 `--tui pi|sakura`、`--continue` 和 `--session <id>`；`/tui` 可保存下一次启动的前端偏好。
- 启动期静默检查和更新三个 Pi 包；Pi 版本检查、Changelog、包更新提示和 Pi 启动资源列表不会进入 Sakura 启动界面，失败时只显示一条 Sakura 错误。
- 项目扫描、项目结构树和受限只读分析。
- 文本/图片需求拆解、Bug/功能/NFR 分类和假设问题。
- 需求提交、用户确认和确认版本失效机制。
- 文件、Bash、工作区路径和不可信资源安全门禁。
- 受控 Git 工作区和交付：检查脏工作区、fetch 远端、识别默认分支、`pull --ff-only`、创建独立开发分支；支持状态、commit 预览、commit、开发分支 push、GitHub PR 创建/合并和受控 revert，并在交付前强制 Review、测试及用户确认；失败时 fail-closed。
- 持久化任务状态、CAS 并发保护和崩溃后 fail-closed。
- 工具结果和敏感信息递归脱敏。
- 只读联网搜索、公开 URL 抓取和 Agent Loop 回合/时间保护。
- 需求确认后的结构化任务计划、`suggest_plan` 确定性拆解、里程碑/子任务依赖校验和进度持久化。
- `task_readiness` 串行任务就绪发现，展示当前任务、下一任务、可执行任务、依赖阻塞原因和作用范围不冲突的并行预览（仅只读，不自动并发）。
- `trace_requirements` 需求追踪工具，将需求映射到任务、变更文件、Review、回归测试和 Git 交付状态。
- `inspect_symbols` 受边界限制的 TypeScript/JavaScript 符号、相对导入关系和静态调用边索引，支持路径、名称、文件数量、单文件字节数和刷新选项。
- Sakura 使用独立的 `~/.sakura/agent` 配置和会话目录，首次启动只复制允许的 Pi 配置文件；Pi 的 `~/.pi/agent/settings.json` 不会被写回，主题和模型选择写入 Sakura 配置；Skill 同时支持共享目录和 Sakura 专属目录，并使用轻量索引启动、按变化刷新。
- Sakura 使用独立 Provider/模型目录，支持 `/model` 和 `/sakura-model` 手动切换，`/sakura-status` 显示当前选择；`/sakura-routing` 支持按任务类型自动选模型、配置备用模型并在确定性 Provider 错误后重试。
- `user_memory_*` 提供独立于项目的用户偏好/工作习惯记忆，保存和删除均需 `confirmed=true`，不自动抽取且拒绝凭据。
- Multi-Agent v1：自动 `subagents` 工具和手动 `/subagent` 均可运行固定的只读 `Scout`、`Planner`、`Reviewer`，最多 6 个任务、3 路并发，支持 DAG 依赖、难度分级选模、硬超时/Token/结果上限、取消、结构化 Trace、stale lease 恢复和 durable mutation lease；Pi TUI 会流式展示任务状态、活动脉冲、模型/推理/用量和结构化结果。
- 387 项 Node 自动化测试 + 109 项 Bun/OpenTUI 测试（覆盖上述工作流、配置隔离、Pi TUI 启动摘要、Multi-Agent 调度与进度、Sakura OpenTUI Host/协议/工作台），以及类型检查、构建、打包冒烟和空白检查。

### 当前明确缺口

1. Provider 配置文件的交互式编辑、JSONC 完整兼容，以及更细粒度的自动路由/预算策略。
2. 更完整的自动 Code Review 与测试验证（当前已完成 Diff、导入依赖影响分析、导出符号/签名语义 Review、相关测试选择、报告持久化、硬确认和启发式诊断；覆盖率和更精确的失败归因仍待补充）。
3. Git 完整回滚 PR、冲突辅助解决和变更日志自动生成。
4. 完整持久化对话和跨会话语义检索（当前已有受限会话搜索/回读、项目与用户记忆 MVP、关键词 + 可选 Embedding 混合检索及本地重排；独立向量数据库、远程重排、自动记忆抽取和多用户隔离仍待补）。
5. LSP、类型系统语义、动态调用链和跨进程增量索引等深度代码理解。
6. 主任务的真正并行执行、Implementer 子 Agent、可写工作树隔离和 Sakura OpenTUI 的 Multi-Agent 展示（当前 Multi-Agent v1 仅只读且仅 Pi TUI）。
7. Token/费用的延迟/成功率指标、评测集和服务化部署。

## 5. 后续开发阶段建议

### Phase 2：Code Review 与验证闭环

目标：每次代码变更后自动发现问题，并用测试验证。

当前增量已落地：`review_changes` 在工作区固定范围内读取受限 Git Diff（包括未跟踪文件），并对新增行给出凭据字面量、eval、显式 any、调试输出等候选提示；`run_checks` 使用 TypeScript/JavaScript 导入 AST 构建反向依赖图，比较 Git 基线和当前 AST，识别导出符号移除、公共函数/方法/类型签名变化和新增导出，关联调用方文件与测试，并在高风险语义变化、配置或未知变更时自动回退完整检查；语法解析不完整或动态模块引用会标记低置信度并给出人工确认警告，同时保存影响分析、语义证据和失败诊断；`submit_review` 持久化结构化报告并在有未解决发现时触发硬门禁。静态提示和语义证据仍必须由 Agent 结合上下文复核，后续重点是覆盖率和更精确的失败归因。

完成标准：

- 能读取当前 diff 并按严重级别输出问题。
- 每条问题包含文件、位置、原因、影响和建议。
- 能区分真实问题、风格建议和不确定项。
- 能自动运行项目已有的检查/测试命令。
- 测试失败时不会自动宣称完成。
- Review 和修复都经过用户确认。

### Phase 3：受控 Git 工作流

目标：所有代码交付都在开发分支完成，不直接破坏主分支。

当前增量已落地：Git 准备工具会检查工作区、fetch 远端、识别默认分支并执行 `pull --ff-only`，再创建规范化的 Sakura 开发分支；交付工具提供 `git_status`、`git_commit_preview`、`git_commit`、`git_push`、`git_create_pr`、`git_merge_pr` 和 `git_rollback`，按需求、计划、Review、测试和用户确认顺序推进，Git 状态按需求版本持久化，失败时 fail-closed。中文标题无法生成安全 ASCII slug 时使用需求编号和短哈希回退。GitHub PR 操作需要 `SAKURA_GITHUB_TOKEN`、`GITHUB_TOKEN` 或 `GH_TOKEN`。

完成标准：

- pull 前检查本地未提交修改。
- 自动创建规范化开发分支。
- commit 前展示 diff、测试结果和提交说明。
- push 前再次验证，不允许直接写入主分支。
- 合并前必须通过 Review、测试和用户审批。
- 冲突、失败和回滚都有明确状态。

### Phase 4：模型与 Provider 能力

目标：让 Sakura 能按任务选择模型，并在失败时降级。

当前增量已落地：Sakura 使用独立的 `models.json`、`auth.json`、`settings.json` 和 `routing.json`；首次启动从 Pi 复制一次模型/认证/设置，之后隔离运行。Pi 内置 `/model` 和 Sakura `/sakura-model` 都基于 Sakura 的可用 Provider/模型目录切换，切换结果持久化到 Sakura 配置；`/sakura-config status|validate` 对 Provider、模型、URL、输入类型、费用和重复 id 做脱敏校验，`/sakura-config migrate <Pi agent 目录>` 只迁移校验通过且 Sakura 目标不存在的 `models.json`；`/sakura-routing` 可开启默认关闭的 coding/review/analysis/general 路由，配置备用模型，或使用 `strategy cost|quality|balanced` 按模型目录元数据做确定性选择，并在确定性 Provider 错误后将原请求排队到下一个模型；`/sakura-usage` 展示会话累计 Token、费用、消息/工具数量和上下文窗口占用；不存在或未认证的模型不会替换当前模型。

完成标准：

- Provider 和模型配置不写死在业务逻辑中。
- 支持手动切换和基于任务的自动路由（已完成基础版本，默认关闭）。
- 瞬时错误沿用 Pi 原生重试；确定性错误按备用模型顺序重试并展示原因。
- 展示当前模型、会话 Token、费用和上下文窗口占用（已完成基础版本）。
- 展示模型、Token、费用和失败原因。
- 具备超时、重试、限流和降级策略。

### Phase 5：记忆与 RAG

目标：让 Sakura 能持续理解用户、项目和团队知识。

当前增量已落地：`knowledge_status`、`knowledge_index` 与 `knowledge_search` 组成一个可观察且具备过期保护的本地 RAG 基础闭环；`session_search` 可在 Sakura 持久化 JSONL 会话中按当前规范化工作区检索，`session_read` 和 `/sakura-history read <sessionId>` 可在同一边界内回读受限时间线，限制会话数量、文件大小、结果数和消息数，跳过符号链接与其他工作区，并对消息片段做脱敏。项目记忆与用户记忆分开保存：项目记忆通过 `memory_*` 按规范化工作区隔离，用户记忆通过 `user_memory_*` 保存在 Sakura 独立 agent 目录，只允许用户明确确认的非敏感偏好或工作习惯，保存和删除均需 `confirmed=true`。索引保存在 Sakura 独立目录的 `knowledge/` 下，按规范化工作区生成隔离键；只读取受支持的源码、文档和配置文本，跳过依赖目录、构建产物、凭据文件和二进制内容；文件使用 SHA-256 做增量复用，状态展示文件数、分块数、更新时间和过期路径，检索使用关键词匹配，已知目录时可用安全相对 `pathPrefix` 限定范围，并返回相对路径、行号范围、片段和索引更新时间；检测到源文件变更或删除时跳过旧片段并要求重新索引。可选 `knowledge.json` 会从 Sakura 自己的 Provider/模型目录解析 OpenAI-compatible Embedding，按 chunk hash 增量生成并以 `0600` 保存本地向量；`knowledge_search` 在向量可用时混合关键词和余弦相似度排序，再用本地 MMR 抑制近重复片段并增加来源多样性，结果返回 rank 与 `rerankStrategy`；Embedding 未配置或失败时明确回退关键词检索。当前仍不引入独立向量数据库、远程重排服务或自动记忆写入，避免把外部网络、费用和复杂迁移带入基础索引。

完成标准：

- 对话、任务、项目记忆和用户记忆分层存储；项目记忆与用户记忆 MVP 已落地，完整对话时间线/语义查询和自动记忆抽取待补。
- 文档导入、切分、索引和删除可追踪。
- 检索结果包含来源和更新时间。
- 权限隔离，不能把其他项目知识带入当前项目。
- 用户可以查看、搜索和删除项目记忆；保存和删除必须显式确认，直接修改既有记忆暂不支持。

### Phase 6：需求拆解与任务编排

目标：把已确认的需求转成可检查、可追踪、按依赖推进的执行计划。

当前增量已落地：需求提交后，`suggest_plan` 生成确定性的“理解 → 实现 → 验证 → Review”任务图；每条需求对应检查、实现和验证子任务，计划包含里程碑、作用范围、验收标准和依赖关系。`task_readiness` 根据依赖和状态返回当前任务、下一可执行任务、其他就绪任务及阻塞原因，并按规范化作用范围生成只读并行候选，遇到空范围、父子路径或通配范围时保持串行；带类型的计划要求文件修改处于 `implement` 当前步骤、项目命令处于 `implement` 或 `test` 当前步骤。`trace_requirements` 可进一步把需求、任务、变更文件、Review、回归测试和 Git 交付状态串起来，并报告未关联文件或 Review。提交计划时校验需求引用、任务引用、重复分配、依赖环和里程碑状态；更新子任务时同步里程碑状态，并继续保持单任务串行执行。当前新增 `inspect_symbols`，在安全工作区边界内索引 TypeScript/JavaScript 顶层符号、相对导入边和可解析的静态调用边，并支持确定性过滤、截断、刷新和会话内增量缓存。Multi-Agent v1 已补充固定只读角色、最多 3 路并发、DAG 依赖、自动难度选模、硬预算、取消、Trace、stale lease 恢复和 Pi TUI 流式进度；主任务并行执行、Implementer/可写工作树、LSP、动态调用/方法分派、跨进程索引持久化和更强的模型语义拆解仍待补充。

完成标准：

- 能在需求确认后预览拆解结果，用户确认后再提交计划。
- Bug 与功能需求都能映射到检查、实现、验证和 Review 子任务。
- 每个子任务都有需求引用、范围、验收标准和依赖。
- 里程碑状态与子任务进度一致，非法映射会被拒绝。
- 能追踪需求对应的变更文件、回归测试、Review 和 Git 交付状态，并明确展示未关联项。
- 能根据依赖状态找出当前任务、下一任务和阻塞原因，不越过未完成依赖。
- 并行执行和多 Agent 协作有独立的资源、失败和人工确认边界。

### Phase 7：深度代码理解

目标：从“目录扫描”升级到“理解代码关系”。

完成标准：

- 提供符号、依赖、调用链和测试关联查询。
- 重要结论能回溯到文件和代码位置。
- 增量更新索引，不必每次全量扫描。
- 遇到不支持的语言时明确说明能力边界。

### Phase 8：产品化与可观测性

目标：让 Sakura 可稳定地被个人和团队使用。

完成标准：

- CLI 状态、Diff、审批和任务历史清晰可见。
- 有结构化日志、Trace、费用和延迟指标。
- 有安全回归集和 Agent 评测集。
- 支持稳定安装、版本升级和故障诊断。

## 6. 每次开发前的检查模板

```text
本次目标：

所属能力模块：

当前状态：[x] / [~] / [ ]

用户价值：

输入与输出：

涉及工具、模型、状态或记忆：

安全边界：

失败与恢复路径：

自动化测试：

用户确认点：

完成判定：
```

## 7. 当前不应混淆的边界

- 项目结构扫描不是 RAG，也不是完整代码理解。
- Pi 的流式输出或会话管理不等于 Sakura 自己已经实现模型路由和长期记忆。
- 需求确认门禁不等于完整任务规划。
- 能运行 Bash 不等于已经具备自动测试和质量闭环。
- 能读取 Git 库文件不等于已经实现安全的 Git 交付流程。
- 有安全拦截不等于具备 OS 级沙箱。
- Multi-Agent v1 的只读 Scout/Planner/Reviewer 和 Pi TUI 进度展示，不等于 Implementer、可写工作树、主任务并行执行或 Sakura OpenTUI 的 Multi-Agent 展示。
