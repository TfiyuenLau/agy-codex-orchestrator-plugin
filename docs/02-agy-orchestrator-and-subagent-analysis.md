# Antigravity Orchestrator 与原生 Subagent 机制深度分析及 `/codex` 移植矩阵

> [!NOTE]
> 本文档基于 Antigravity（AGY）内置技能规范文档与官方公开文档（`antigravity.google/docs/*`）撰写，系统拆解 AGY 原生 **Orchestrator-Executor 两阶段协同模型**、**原生 Subagent 与 `run_workflow` 编排原语**、**高缓存/低 Token 消耗/高可用工程原则**，并给出一套可直接落地的 **`/codex` 移植矩阵（Transplant Matrix）**，说明 `/codex` 如何有机组合 AGY 原生 Gemini Subagent 与 `codex-bridge` MCP Worker。

---

## 1. AGY Orchestrator-Executor 两阶段协同模型深度解析

与传统的“入口意图分类路由器（Router）”不同，Antigravity 的 **Orchestrator** 并非在收到提示词时将整条请求一次性静态分发给某个单一模型，而是在**同一会话线程、同一次响应流内**，由一个高推理深度的 **Planner（Orchestrator Model）** 与一个高速、低成本的 **Executor Model** 动态交替持有控制权，围绕“探索规划 → 执行验证 → 遇阻回退 → 进度审阅”形成闭环。

### 1.1 双角色定位与模型配对机制

依据 AGY 官方文档（[`models.md`](https://antigravity.google/docs/models.md)、[`features.md`](https://antigravity.google/docs/features.md) 与 [`changelog.md`](https://antigravity.google/docs/changelog.md)）：

| 角色 | 核心职责 | 支持模型与默认配置（App / CLI） | 适用边界与特殊行为 |
| :--- | :--- | :--- | :--- |
| **Orchestrator Model（Planner）** | 只读探索代码库、消解需求歧义、撰写具体实现计划、定义重规划触发条件、在遇阻或阶段完成时审阅进度 | **Gemini 4 Neon**（默认）、**Gemini 4 Carbon**、**Claude Opus 5.5**；Enterprise 固定为 **Gemini 4 Carbon (`High`)** | 思考档位默认起始于 `High`（若支持）；遇到纯问答/审阅类请求时直接作答，不唤醒 Executor |
| **Executor Model** | 执行文件检索、编辑代码、运行构建与测试命令、对照计划验证结果，并在完成阶段或遇阻时向 Planner 汇报 | **Gemini 4 Hydrogen**（默认）、**Gemini 4 Neon**、**Claude Sonnet 5.5**；Enterprise 固定为 **Gemini 4 Hydrogen (`High`)** | 承担高频工具调用与代码落地，显著降低每轮等待延迟与高阶模型额度消耗 |
| **同模型同档位退化机制** | 当用户在自定义设置中将 Planner 与 Executor 设为**相同模型且相同思考档位**（如均选 Neon Medium） | 单一选定模型直跑 | AGY 自动跳过双模型交接，直接以单模型代理运行（若同一模型设不同档位，如 Neon `High` + Neon `Low`，仍按两阶段交接运行） |

### 1.2 自适应规划深度（Adaptive Planning Depth）

AGY Orchestrator 的每条用户消息都从**只读规划阶段（read-only planning phase）**开始，但 Planner 并非教条式地为所有任务编写冗长文档，而是按任务复杂度**自适应调节规划深度**：

1. **零执行直答（Direct Answer）**：若用户消息属于纯提问、代码解释或只读审阅，无需修改工作区，Planner 在规划阶段直接输出结论并结束本轮，零 Executor 唤醒。
2. **轻量快切（Short Handoff）**：对于步骤已经明确的小型后续改动（small follow-ups），Planner 只生成极简行动计划并立即把控制权交给 Executor，避免冗长前置思考拖慢日常节奏。
3. **深度规划与人机对齐（Deep Plan / `/plan` + `/grill-me`）**：面对跨模块重构、高风险迁移或需求存在多解的复杂任务，Planner 先进行只读代码库探测，或由用户显式通过 `/plan`（配合 `/grill-me` 先做苏格拉底式澄清访谈）产出结构化的 **Implementation Plan Artifact**，待用户行内批注并点击 **Proceed** 后再进入执行。

### 1.3 显式交接契约与 `"Re-plan if:"` 升级触发器

Planner 向 Executor 移交控制权时，交付的不是一句模糊口令，而是带有硬边界与异常处理预案的**结构化交接计划（Concrete Implementation Plan）**，其核心要素包括：

* **目标范围与具体修改步骤**：明确拟触达的文件、模块接口及预期代码变动；
* **客观验证标准（Verification Loop）**：锚定可执行的编译、单测或 `/browser` 检查命令；
* **显式重规划触发条件（`"Re-plan if:"` / Conditions that trigger re-planning）**：Planner 在计划中预先声明“若发生何种偏离或前提失效，Executor 必须停止硬试并交还控制权”，从而防止快模型在错误假设上盲目循环试错。

### 1.4 遇阻自动回退（Automatic Step-Back on Friction）与闭环流转

当 Executor 在执行过程中碰到**预期外摩擦（Friction）**时，AGY 运行时不会让 Executor 无休止地猜测修补，而是自动触发控制权回退（Hand-back to Planner）：

* **典型回退触发场景**（见 `models.md`）：
  1. **连续验证失败**：某项验证步骤连续失败两次（*"a verification step that fails twice"*）；
  2. **接口行为背离预期**：实际 API、依赖或运行时返回与计划假设不一致；
  3. **未决设计分支**：推进过程中遇到计划未曾拍板的架构/设计抉择。
* **中途进度审阅与用户插话接管**：在长链路任务中，以及用户在 Executor 运行期间发送补充消息时，Executor 会先向 Planner 汇报当前已完成的增量状态；Planner 对照原计划评估后，决定**直接收尾**、**继续剩余步骤**或**局部修补计划后再次派发**。

```mermaid
stateDiagram-v2
    [*] --> ReadOnlyPlanning: 用户发送消息
    ReadOnlyPlanning --> DirectReply: 纯问答/审阅（无需改文件）
    DirectReply --> [*]

    ReadOnlyPlanning --> ExecutorRun: 下发自适应计划\n(含目标/验证命令/"Re-plan if:"触发条件)
    note right of ReadOnlyPlanning
        高阶 Planner (Neon / Carbon / Opus)
        轻量跟进 -> 简短计划快切
        复杂任务 -> 深度探索 / Plan Artifact
    end note

    ExecutorRun --> PlannerReview: 阶段/全部步骤执行完毕\n或用户在运行期追加消息
    ExecutorRun --> PlannerRepair: 遇阻自动回退 (Step-Back on Friction)\n1. 验证步骤连续失败 2 次\n2. 接口/依赖行为不符预期\n3. 遇到计划未覆盖的设计抉择
    note left of ExecutorRun
        高速 Executor (Hydrogen / Sonnet / Neon Low)
        搜索 / 改文件 / 构建 / 跑测
    end note

    PlannerRepair --> ExecutorRun: 修复或重定计划后重新派发
    PlannerReview --> ExecutorRun: 仍有剩余步骤或需微调继续
    PlannerReview --> [*]: 全部验收通过，汇总交付
```

> [!TIP]
> **对多代理系统设计的启示**：AGY Orchestrator 之所以能在“省 Token、低延迟”与“高智商不翻车”之间取得平衡，关键不在于单纯把模型分大小，而在于**把“只读探索 + 条件式边界声明”留在 Planner，把“试错上限（失败 2 次即回退）”硬编码在交接契约中**。

---

## 2. AGY 原生 Subagent 与 `run_workflow` 编排机制剖析

当任务从“单个主线程内分脑协同”升级为“并发执行或上下文严格隔离的多任务拆解”时，AGY 提供了两套互补的原生编排原语：**原生 Subagent（`define_subagent` / `invoke_subagent` / `send_message`）** 与 **动态工作流（`run_workflow`）**。

### 2.1 原生 Subagent 的定义、调用与通信原语

依据 [`subagents.md`](https://antigravity.google/docs/subagents.md)、[`cli/commands/agents.md`](https://antigravity.google/docs/cli/commands/agents.md)、[`sdk/subagents.md`](https://antigravity.google/docs/sdk/subagents.md) 及运行时系统约定：

1. **三类来源形态**：
   * **内置 Subagent**：`research`（专注只读代码库搜索与结构探索）、`browser`（在内置浏览器或 Chrome DevTools MCP 中点击页面、抓控制台/网络日志与截图）、`self`（克隆主代理的系统指令与工具集）。
   * **静态声明式自定义 Subagent**：位于工作区 `.agents/agents/<name>.md`（或 `<name>/agent.md`）、全局 `~/.gemini/config/agents/` 或插件 `plugins/<name>/agents/`。通过 YAML frontmatter 精确声明：
     * `name`、`description`（供主代理判断是否委派）
     * `tools`（最小权限工具白名单，如仅开放 `read_file`、`run_command`、`send_message`）
     * `model`（`inherit` / `flash` / `pro`）
     * `subagent` / `mainAgent`（控制是否可被 `invoke_subagent` 调用或作为主对话入口）
     * `commandExecutionPolicy`（`off` / `auto` / `eager` / `sandbox`）
     * `skills` / `plugins` / `mcpServers`（在 Python SDK 中进一步细化为 `SubagentInheritSkillsConfig`、`SubagentOverrideSkillsConfig` 与 `SubagentNoneSkillsConfig` 三种隔离策略）。
   * **动态运行时定义（`define_subagent`）**：当任务需要临时特化角色而无预设 `.md` 文件时，父代理可在当前会话中动态定义临时 Subagent 配置（角色指令、允许工具、模型分层），再通过 `invoke_subagent` 实例化执行。
2. **上下文绝对隔离的并发拉起（`invoke_subagent`）**：
   * 父代理调用 `invoke_subagent` 启动并发子会话时，子代理**不继承父代理既有对话历史（Clean Slate）**，仅接收任务提示词与自身系统定义；所有中间检索、冗长终端日志与局部调试过程均封闭在子会话窗口内，防止污染主上下文。
   * 原生界面自动渲染感知：**Antigravity App** 在侧栏 `Overview > Subagents` 呈现子代理实时状态卡并支持点击追踪对话；**Antigravity CLI** 在 `/agents` 面板展示实时状态（`running` / `done` / `error` / `killed`），并支持 `Alt+J` 跳转审批与 `Ctrl+K` 就地放行。
3. **基于会话 ID 的点对点通信（`send_message`）**：
   * 父代理与子代理（或已知会话 ID 的同级代理）通过唯一 Conversation ID 互发消息。
   * 向处于 `Idle` 状态的 Subagent 发送消息会**自动将其重新唤醒（Auto-wake）**至 `Running` 状态，且保留其先前已积累的局部上下文（Warm Context），非常适合“审核员指出缺陷 → 修复完成 → 原审核员复检”的多轮跟进。

### 2.2 响应式唤醒（Reactive Wakeup）与三态生命周期

AGY 原生 Subagent 与外部同步工具调用的本质差异在于其**事件驱动的响应式唤醒机制（Reactive Wakeup Without Polling）**：

* **零轮询（Zero Polling）**：父代理在调用 `invoke_subagent` 后，**不需要**像传统任务队列那样用 `sleep` 或定时轮询查状态；父代理可继续并行推进其他工作，或在无事可做时直接结束工具调用进入等待。
* **系统级唤醒投递**：一旦子代理完成任务发回消息，或后台任务产生通知，AGY 运行时自动唤醒父代理并将完整消息直接注入上下文。
* **三态生命周期与嵌套保护**：
  * **`Running`**：正在推理或调用工具；父级或用户可随时中止（停止子代理会级联终止其派生的嵌套子代理与后台任务）。
  * **`Idle`**：已完成当前任务并向父代理回报结果，暂停运行且不再烧 Token；收到 `send_message` 或用户在 UI 中 `@subagent` 追问时即时重醒。
  * **`Killed`**：永久终止，不可再唤醒；其绑定的临时 Git worktree 自动清理，仅 JSONL 对话记录保留供审计。
  * **10 层深度硬限制**：运行时强制限制最大 10 层嵌套深度，防止递归派发失控；同时继承父级的命令前缀白名单、文件访问范围与沙箱边界，需用户确认的操作自动冒泡至主界面。

### 2.3 模型分层（Model Tiering）与工作区隔离（Workspace Isolation）

| 机制维度 | 支持选项 | 工程意图与适用场景 |
| :--- | :--- | :--- |
| **模型分层 (`model`)** | `inherit`（继承父级）、`flash_lite` / `flash`（`run_workflow` 与自定义代理）、`pro` | **成本与速度分层**：跨多目录只读检索、大规模文件扫描使用轻量级 `flash` / `flash_lite`；复杂架构审计、高难前端/代码生成使用 `pro` 或前沿推理模型，避免高价模型消耗在机械浏览上 |
| **工作区隔离 (`workspace`)** | `inherit`：直接复用父工作区<br>`branch`：创建独立 Git worktree / 隔离克隆<br>`share`：创建共享底层对象库的新工作副本 | **防并发写冲突**：只读调研、互不重叠文件的轻任务用 `inherit` 实现零克隆开销；多个并发写入者可能触及关联目录或运行构建测试时，用 `branch` / `share` 物理隔离，失败可直接销毁而不脏化主分支 |

### 2.4 `run_workflow` 动态脚本编排模式对比

依据 [`run-workflow/SKILL.md`](C:\Users\tfiyuen_lau\.gemini\antigravity\builtin\skills\run-workflow\SKILL.md) 与 [`dynamic-workflows.md`](https://antigravity.google/docs/dynamic-workflows.md)，`run_workflow` 在独立 `python3`（>=3.8）进程中运行编排脚本，用代码控制流取代对话流中的反复推理调度：

* **核心原语**：
  * `phase(name)` 与 `log(*args)`：结构化分阶段进度树与 UI 日志聚合；
  * `agent(prompt, schema, role, type_name, workspace, model)`：支持两种调用语义——`await agent(...)` **单次即弃**，或 `a = agent(...); await a(...)` **多轮保上下文**；
  * `parallel(items, fn)` 与 `pipeline(items, fn)`：并发扇出（任一失败则取消同组其余协程，并按入参顺序返回）与顺序流水线；
  * `await trajectory(...)`：回溯本 `run_workflow` 启动前的历史步骤（含按 `tools` / `types` / `min_index` 过滤），只把精炼片段（如失败报错）喂给子代理（注意：已被内存驱逐为 `CLEARED` 的旧输出需读取 `transcript.jsonl`）；
  * `call_tool(name, **args)`：在脚本层直接调用受允许的本地工具，避免为纯机械工具调用付出 LLM 推理成本。
* **结构化输出契约（`schema` + `finish`）**：每个 Workflow 代理必须调用 `finish` 工具返回严格匹配 JSON Schema 的结果（否则视为失败），彻底截断中间过程膨胀。
* **重要架构边界**：`run_workflow` 启动的是隐藏的 **Main Agents**（而非 Subagent），它们彼此不可见、无共享留言板，也无法向用户弹出中间交互审批（未提前授权的操作会被直接拒绝），且每次动态生成的脚本在非全自动权限下需用户先审阅放行。

#### AGY 多代理编排模式全景对照

| 编排形态 | 拓扑与通信方式 | 状态/隔离机制 | 最佳适用边界 |
| :--- | :--- | :--- | :--- |
| **Orchestrator（单会话双模型）** | 单线程内 Planner ↔ Executor 串行交替 | 共享同一上下文与工作区 | 日常开发、需求含不确定性需快速修补计划 |
| **原生 Subagent（`invoke_subagent`）** | 主从树形，通过 `send_message` 私有汇报 + 响应式唤醒 | 独立干净上下文；`inherit` / `branch` / `share` | 并行只读调研、独立模块/前端协同、浏览器验证 |
| **Dynamic Workflows（`/run-workflow`）** | Python 脚本确定性控制 `parallel()` / `pipeline()` | 独立隐藏 Main Agent；JSON Schema 强制收敛 | 大批量同构文件遍历审查、固定多阶段流水线 |
| **Swarm（`/swarm`）** | 协调者 + 命名 Worker + `@verifier` 共享留言板广播/`@mention` | `swarm_wait` 零开销休眠；`inherit` / `share` / `branch` | 3+ 角色需横向直接沟通接口与交叉校验的广度重构 |

---

## 3. 高缓存、低 Token 消耗、高可用工程原则

综合 AGY 文档（[`rules.md`](https://antigravity.google/docs/rules.md)、[`skills.md`](https://antigravity.google/docs/skills.md)、[`hooks.md`](https://antigravity.google/docs/hooks.md)、[`mcp.md`](https://antigravity.google/docs/mcp.md)、[`context-and-tokens.md`](https://antigravity.google/docs/learn/context-and-tokens.md)）中的硬性配额与运行时机制，可提炼出四条可直接指导插件与编排器工程化的核心原则：

### 3.1 渐进式披露与双轨预算隔离（Progressive Disclosure & Budget Isolation）

AGY 在运行时对规则（Rules）与扩展能力（Skills / Subagents / MCP）实施了**物理分离的硬预算控制**：

| 维度 | AGY 硬性阈值与机制 | 工程启示 |
| :--- | :--- | :--- |
| **Rules 预算与触发分级** | 单文件上限 **24 KB（24,000 bytes）**；所有常驻与全局规则共享 **20,000 tokens** 预算（内置插件除外），超限后从最大文件起降级为路径指针；支持 `always_on`、`model_decision`、`glob`、`manual` 四种 `trigger` | 绝不把特定模式的操作 SOP 写进无条件的 `AGENTS.md` / `always_on` 规则，否则每轮普通对话都要白白买单并挤占项目规则预算 |
| **Customization 独立预算** | Skills、自定义 Subagents、Workflows 与 MCP 工具共享 **20,000 tokens** 预算；超限时优先驱逐体积最大的条目（Skill 退化为仅剩名称、丢失描述） | 保持 Skill `description` 精炼（官方推荐 `<= 1,024 chars`、`name <= 64 chars`、正文 `< 500` 行）并附带 `"Don't use for..."` 负向触发词；重型文档拆进 `references/`，脚本放 `scripts/` 黑盒调用 |
| **Skill 读取与预加载封顶** | 按需读文件单次上限 **800 行 / 45 KiB（46,080 bytes）**；预加载正文上限 **24 KB** | 核心 SOP 必须控制在单次读取完整可见的体量内，避免主控漏读尾部约束 |
| **MCP 工具默认懒加载** | 默认按需展开工具参数 Schema（仅保留工具名/轻量索引），仅显式标记 `"eager": true` 时全量常驻 | 只暴露极少数（如 4~5 个）正交、简洁的模型侧工具；纯 UI 交互数据接口全部隐藏，绝不占用模型侧预算 |

### 3.2 静态前缀卫生（Static Prefix Hygiene）

现代大模型推理后端（包括 Gemini 与 Codex）的 Prompt Cache（KV Cache）均遵循**从 Token 0 开始的严格左向连续匹配**：

1. **前缀不可变性**：System Prompt、常驻 Rules、工具清单、基础系统前缀必须作为绝对静态的前缀块；哪怕前缀头部变动一个时间戳、轮次编号、动态状态摘要或随机 ID，都会导致整段对话与工具定义区的 KV Cache 归零，被迫全量冷重算（Cold Prefill）。
2. **动态数据严禁前插**：运行时变化的状态、用户选区、历史增量摘要与每轮提示只能追加在对话尾部（Dynamic Suffix）或通过工具按需读取。
3. **1-Hop 拓扑优势**：与多层代理互相广播或反复修改共享系统提示不同，单主控（1-Hop）固定提示 + 子代理各自固定前缀（如 Codex 侧复用同一 `scopeKey` 线程与恒定前缀），可使两端同时维持极高的 Prefix Cache 命中率。

### 3.3 Hook 生命周期确定性门禁（Hook Lifecycle Gating）

AGY 的 `hooks.json` 提供了不依赖模型自觉性的**确定性控制面**（支持 `SessionStart`、`PreInvocation`、`PreToolUse`、`PostToolUse`、`PostInvocation`、`Stop`）：

* **确定性安全与模式隔离（`PreInvocation` + `PreToolUse`）**：
  * 模型可能遗忘 Prompt 里的“不要在普通模式调用某工具”指令，但 `PreToolUse` 可对未解锁会话的特定工具（如正则匹配 `call_mcp_tool|mcp_.*`）直接返回 `{"decision": "deny"}`，或通过 `overwrite` 做顶层参数浅重写。
  * `PreInvocation` 支持注入 `injectSteps`（含 `systemMessage` 与 `errorMessage`）以及 `terminationBehavior: "terminate"` 直接阻断非法触发。
* **零模型上下文占用的用户内联提示（`metadata.user_markdown`）**：
  * 在 `injectSteps` 中设置 `systemMessage` 的 `metadata.user_markdown` 时，UI 会直接内联渲染给用户看，而模型只读取 `systemMessage` 文本（设为 `""` 则模型**0 Token 感知**），这是向用户透传状态提示而不污染模型上下文的利器。
* **防死循环 `Stop` 守卫与同步性能红线**：
  * `Stop` Hook 若需阻止代理过早结束（返回 `{"decision": "continue", "reason": "..."}`），必须核对 `terminationReason`（如仅限 `NO_TOOL_CALL`）以及 `continuationActive`（防止陷入无限续跑循环）与 `fullyIdle`。
  * 由于 AGY 当前仅支持**同步阻塞式** `type: "command"` Hook，非目标会话必须做到毫秒级短路空返 `{}`。

### 3.4 有界上下文传递与压缩（Bounded Context Passing & Compaction）

* **指针优于复制（Pointers Over Copying）**：AGY 官方指南强调把上下文当内存（RAM）而非硬盘（Disk）——用 `@-mentions` 传递文件路径、用 **Quote** 引用精准行号范围，而不是把整文件贴进提示词。
* **旁路隔离与结构化收敛**：高频检索和冗长日志留在 `Subagent`、`run_workflow`（`schema` + `finish`）或 `/btw` 只读旁路标签页中，主控只接收精炼摘要或失败诊断；测试命令配合单文件或 `--bail` 截断无关通过日志。
* **主动压缩与止损回滚**：阶段探索完成后使用 `/compact <focus>` 锚定保留关键路径与结论；走入死胡同时用 `/rewind` / **Revert** 丢弃错误试错轨迹，避免陈旧假设（Stale Assumptions）继续误导后续推理。

---

## 4. 面向 `/codex` 的移植矩阵（Transplant Matrix）

本移植矩阵明确定义如何将 AGY **Orchestrator-Executor** 与 **原生 Subagent / 高缓存机制** 精准映射到 `/codex` 架构中（对应 [codex_orchestrator_blueprint.md](../codex_orchestrator_blueprint.md) v4.1 及异构扩展设计），同时说明哪些机制应刻意舍弃以守住 `/codex` 的 **1-Hop 低损耗边界**。

### 4.1 整体协同定位：单模型总指挥编排双家族异构执行器

在 `/codex` 模式下，AGY 单模型（如 Neon / Carbon / Opus）不直接和原生 Orchestrator 或 `/swarm` 混用，而是自身升级为**单一控制面（Master）**，把 AGY Orchestrator 的“分层规划-执行”思想移植为**跨异构执行器的 1-Hop 调度**：

* **Planner / Reviewer / 集成总控**：由当前单模型总指挥亲自担任（保持用户交互唯一入口与最终验收权）。
* **AGY 原生 Gemini Subagent 族**（零 MCP 开销，消耗 Gemini AI Pro 额度，原生 `await subagent` 卡片 UX）：
  * **轻量调研子代理**（`research` 或基于 `flash` / `flash_lite` 的自定义只读 Subagent）：负责多目录调用链摸底、未知接口排查，取代主控亲自刷屏 `read_file`；
  * **前端 / UI / 交互子代理**（`define_subagent` / `invoke_subagent` 挂载 Neon / Pro）：负责组件样式、CSS、前端交互、MCP App 页面或需联网/调用 AGY 工具链与 `/browser` 验证的任务。
* **Codex 离线子代理族**（via `codex-bridge` Stdio MCP，消耗 ChatGPT Plus 额度，离线 `workspace-write` / `read-only` 沙箱）：
  * **重型后端与算法力工**（`codex_dispatch` / `codex_run`，GPT Sol 6.2 `effort="medium"`/`"low"`）：负责 `>=2` 文件或 `>50 LOC` 的后端业务、数据结构、机械跨文件重构、离线单元测试编写与自愈；
  * **高危只读交叉终审**（`codex_review`，`effort="high"`, `read-only`）：仅对权限、状态持久化或核心架构 diff 做最多 1~2 轮独立审计。

```mermaid
flowchart TB
    U["用户（单模型对话输入 /codex）"] --> M["AGY 单模型总指挥（Neon / Carbon / Opus）\n移植 Orchestrator 的 Planner + Reviewer 职责"]

    subgraph PLAN["自适应规划与契约边界（借鉴 AGY Orchestrator）"]
        P1["问答 / <40 LOC 小改 -> 主控直办"]
        P2["多模块复杂任务 -> 简明执行单 + Closed-World 契约\n(objective / targetFiles / nonGoals / verifyCommand / replanIf)"]
    end

    M --> PLAN

    PLAN -->|"只读代码库摸底 / 前端UI / 需联网或AGY工具\n(零 MCP 开销 · 原生 await subagent · 响应式唤醒)"| GEM["AGY 原生 Gemini Subagent 族\ndefine_subagent / invoke_subagent / send_message"]
    PLAN -->|"重后端 / 算法 / 多文件重构 / 离线单测 / 只读终审\n(Stdio MCP · Worktree 隔离 · 45s有界等待)"| CDX["Codex 离线 Worker 族 (Sol 6.2)\ncodex_dispatch / codex_run / codex_review"]

    GEM -->|"idle 自动休眠 / <=3.5KB 摘要回传"| M
    CDX -->|"全量日志落盘 / <=3.5KB Receipt + 心跳"| M

    GEM -.->|"连续2次验证失败 / 接口不符 / 触发 replanIf"| ESC["遇阻自动回退主控 (Step-Back)"]
    CDX -.->|"no_op_refusal / 2轮止损 ESCALATE_TO_MASTER / BLOCKER"| ESC
    ESC --> M
```

### 4.2 逐项移植映射矩阵（Transplant Matrix）

| 来源机制（AGY 原生能力） | 核心原理摘要 | `/codex` 中的目标映射与落地形态 | 组合方式与关键裁剪决策（为什么这么改） |
| :--- | :--- | :--- | :--- |
| **Orchestrator 双模型职责拆分** | Planner 只读探索、定计划、审结果；Executor 专职搜改跑测 | **主控 = Planner/Reviewer；Gemini Subagent + Codex = 双家族 Executor** | 不启用 AGY 原生 Orchestrator 模式，而是在单模型会话内由 `/codex` Skill 接管编排，避免双层 Planner 互相抢控制权 |
| **自适应规划深度** | 纯问答直答；轻量改快切；复杂改先出计划并支持人工放行 | **`SKILL.md` 三档分流**：问答/小改（`<40 LOC`）主控直办；常规中改简报即干；复杂跨端任务输出极简执行单（边界/分工/验收命令）待拍板 | 保留 AGY 的“不搞一刀切重规划”，砍掉冗长多轮访谈文档，契合 `/codex` 极速 1-Hop 节奏 |
| **显式交接契约 & `"Re-plan if:"`** | 下发清晰目标、验收命令与重规划条件，禁止模糊指令 | **Closed-World 闭环契约**：统一向 Gemini Subagent 与 `codex_*` 下发 `{ objective, targetFiles, interfaceContract, nonGoals, verifyCommand, replanIf }` | 无论对内（Gemini）还是对外（Codex），只传路径/行号与接口契约，严禁粘贴大段源码；`replanIf` 显式授权子执行者遇偏差立刻停手 |
| **遇阻自动回退（Step-Back on Friction）** | 验证失败两次、接口行为异常或未决设计自动退回 Planner | **双家族统一熔断与升级**：<br>1. Codex：`no_op_refusal` 强推最多 1 次；**单任务 2 轮止损（`ESCALATE_TO_MASTER`）**；缺依赖立即返 `BLOCKER:`；`429` 熔断自动切 Gemini/主控<br>2. Gemini Subagent：契约规定连续 2 次验证失败即停手回传阻塞点 | 把 AGY 隐式的“失败两次回退”显式制度化为硬代码策略（`guard-policy.mjs`）+ 子代理契约红线，彻底消灭乒乓烧额度 |
| **原生 Subagent 定义与调用**（`define_subagent` / `invoke_subagent`） | 干净上下文隔离、工具白名单、直接渲染原生 Subagent 状态卡 | **专责 Gemini 子代理路由**：<br>• 调研类：只读工具集 + `flash`/`flash_lite`<br>• 前端/UI 类：Neon/Pro + 专属 `targetFiles` 或 `share`/`branch` | 原生获得 AGY `await subagent` 实时卡片与 `Overview > Subagents` 入口，零 MCP 桥接延迟；通过 `PreToolUse` / 契约严禁 Gemini 子代理调 `codex_*`，守住 1-Hop |
| **响应式唤醒 & Warm Follow-up**（`send_message`） | 零轮询等待，Idle 状态不耗 Token，发消息自动唤醒续跑 | **分层通信**：<br>• Gemini 子代理：原生 `invoke_subagent` + `send_message` 零轮询唤醒与多轮复核<br>• Codex Worker：`<=45s` 有界等待 + `~150B` 心跳 + `scopeKey` 复用 `threadId`（6 轮 / 30m 轮转） | MCP 协议缺少 AGY 原生进程内推送原语，因此对 Codex 保留短有界等待 + 极小字长心跳 + MCP App 侧栏 3s 轮询（仅在有 Running 任务时开启） |
| **模型分层（Model Tiering）** | `flash_lite` / `flash` / `pro` 按难度分级调度 | **跨订阅双维分层**：<br>• Pro 额度池：主控（Neon/Opus）+ 前端（Neon）+ 只读调研（Flash/Flash-Lite）<br>• Plus 额度池：Codex 重构（`low`）、实现/单测（`medium`）、高危终审（`high`） | 既省 AGY 高阶 Pro 额度，又通过 Plus 侧 `effort` 分档控制 Sol 6.2 思考耗时与限流风险 |
| **工作区隔离（`inherit` / `branch` / `share`）** | 按写冲突风险选择共享或隔离 Git worktree | **双轨严格分区**：<br>• 非重叠写 / 只读：Gemini 用 `inherit` + 独占 `targetFiles`；Codex 用 `isolated=false`（`git stash create` 快照）<br>• 并发写 / 高危：Gemini 用 `share`/`branch`；Codex 用 `isolated=true`（`$PLUGIN_DATA/worktrees/<jobId>` + `git apply --3way`） | 确保“前端 Gemini + 后端 Codex”真正并发推进时物理零文件踩踏，且合入前均经过主控审阅 |
| **渐进式披露 & 双 20K 预算保护** | Rules / Customization 独立 20K 预算；Skill 按需加载；MCP 懒加载 | **0 常驻 Rules + 极简 Skill + App 隐藏工具**：<br>• 彻底删除 `rules/AGENTS.md`（常态 0 Token）<br>• 仅留 ~40 tokens `codex` Skill 描述，激活后加载 `SKILL.md`<br>• 仅暴露 5 个模型侧 MCP 工具，UI 交互全用 `visibility: ["app"]` | 非 `/codex` 会话（日常、Orchestrator、`/swarm`）做到近乎 **0 上下文与缓存干扰** |
| **Hook 生命周期门禁**（`PreInvocation` / `PreToolUse` / `Stop`） | 确定性拦截、参数重写、用户内联提示与防漏收尾 | **`hooks.json` 四件套**：<br>• `PreInvocation`：识别 `/codex` / `/codex-off` 写会话锁，**物理排斥 Orchestrator 与 `/swarm`**<br>• `PreToolUse`：未解锁物理 `deny` 模型侧 `codex_*`（放行 UI 工具）并校验路径在 `workspacePaths` 内<br>• `Stop`：校验 `continuationActive === false` 后拦截未回收 `active-jobs` | 用系统确定性代码兜底模型纪律；非激活会话 `< 5~10ms` 短路退出，零性能拖累 |
| **有界上下文传递 & 压缩** | `@` 传路径、日志隔离、Schema 截断回传 | **三层压缩 + 统一回执**：过程细节留子进程/全量日志落盘（`$PLUGIN_DATA/runs/<jobId>.log`），无论 Codex 还是 Gemini Subagent 返回主控均收敛为 **<= 3.5KB Receipt** | 保证主控在多轮双家族协同后依然保持清爽上下文与高 Prefix Cache 命中率 |

### 4.3 明确不移植 / 物理隔离的机制（Intentional Omissions）

为避免架构复杂度失控与缓存击穿，`/codex` 明确**不移植**或**物理拦截**以下 AGY 机制：

1. **禁止在原生 Orchestrator 模式下嵌套激活 `/codex`**：
   * 原生 Orchestrator 已自带一层 Planner→Executor 内部切换；若再叠加 `/codex` 的主控→Codex/Subagent 调度，会导致 **Planner 调主控 → 主控调 Codex** 的双层代理套娃、思考档位与上下文前缀混乱。由 `session-gate.mjs` 在 `PreInvocation` 检测 `modelName` 硬性拦截。
2. **不将 `run_workflow` 作为 `/codex` 默认日常编排主干**：
   * `run_workflow` 每次需要生成并等待用户审批一段 Python 脚本，启动的是隐藏 Main Agent 而非轻量 Subagent，且不支持交互中途审批。`/codex` 常规开发坚持“主控直接 1-Hop 调度 Gemini Subagent + Codex MCP”；仅在需要对几十个同构文件做一次性纯 AGY 侧批处理扫描时，由用户或主控按需单独调用 `/run-workflow`。
3. **绝不引入 `/swarm` 共享留言板与自由多跳互 `@`**：
   * 本项目文档 `01-agy-swarm-analysis.md` 已分析 `/swarm` 的广播语义；`/codex` 严格锁死 **1-Hop 星型拓扑**，Gemini Subagent 与 Codex Worker 之间**禁止直接通信**，所有接口协调与合入均经由主控中转，彻底杜绝广播污染与跨子代理前缀缓存失效。
4. **不在 `always_on` Rules 中注入动态状态**：
   * 所有运行状态（活跃任务、额度、缓存命中率、线程轮次）只存 `$PLUGIN_DATA` 原子状态文件并呈现在 `aux_pane` MCP App 侧栏，或仅在工具调用结果中作为后缀返回，绝不污染系统提示静态前缀。

---

## 5. 小结：面向实现的 4 条关键落地约束

结合前文分析与矩阵映射，后续实施 `codex-orchestrator` 插件（`skills/codex/SKILL.md`、`hooks.json` 与 `bridge/`）时应严格锁定以下 4 条核心约束：

1. **模式正交与物理门禁先行**：零 `rules/AGENTS.md` + `PreInvocation` 排斥 Orchestrator/`/swarm` + `PreToolUse` 锁定未激活会话不得调用模型侧 `codex_*`，且禁止 Gemini Subagent 嵌套调用 `codex_*`。
2. **双家族执行器统一 Closed-World 契约**：`objective`、`targetFiles`、`interfaceContract`、`nonGoals`、`verifyCommand`、`replanIf` 六要素同时约束 Codex Worker 与 Gemini Subagent；双方回传主控均严格收敛至 `<= 3.5KB` 结构化回执。
3. **失败即止损的确定性回退**：将 AGY Orchestrator 的“失败 2 次自动 Step-Back”固化为 Codex 侧 `no_op_refusal` 拦截与 2 轮 `ESCALATE_TO_MASTER` 硬止损，以及 Gemini Subagent 契约中的遇阻停手条款，在 `429`/异常时支持双订阅无缝互备。
4. **双端前缀缓存与零轮询交互兼顾**：Gemini Subagent 利用 AGY 原生 `invoke_subagent` 实现真异步响应式唤醒与原生卡片；Codex Worker 通过 `scopeKey` 复用 + 恒定反防御前缀护航 Plus 缓存，同时以 `<=45s` 有界等待 + `Stop` Hook 防忘收尾 + MCP App `aux_pane` 弥补后台可观测性。
