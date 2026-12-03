# `/codex` v4.1 → v5.0 架构综合蓝图与移植演进方案

> [!NOTE]
> 本文档是对本项目四份专项分析报告的顶层综合与演进收敛，严格对照 [`codex_orchestrator_blueprint.md`](file:///D:/Project/agy-codex-orchestrator-plugin/codex_orchestrator_blueprint.md)（v4.1 基线）与 [`plugin.json`](file:///D:/Project/agy-codex-orchestrator-plugin/plugin.json) 撰写：
> * [`01-agy-swarm-analysis.md`](file:///D:/Project/agy-codex-orchestrator-plugin/docs/01-agy-swarm-analysis.md) — AGY 原生 `/swarm` 多代理协议、状态机、频道分区与 `swarm_board` Sidecar 源码解构
> * [`02-agy-orchestrator-and-subagent-analysis.md`](file:///D:/Project/agy-codex-orchestrator-plugin/docs/02-agy-orchestrator-and-subagent-analysis.md) — AGY 原生 Orchestrator-Executor 两阶段协同、原生 Subagent / `run_workflow` 与高缓存原则
> * [`03-agy-ui-and-subagent-ux-analysis.md`](file:///D:/Project/agy-codex-orchestrator-plugin/docs/03-agy-ui-and-subagent-ux-analysis.md) — Sidecar vs MCP App 对比、原生 `"await subagent"` 能力边界与五层可观测升级方案
> * [`04-heterogeneous-subagent-architecture.md`](file:///D:/Project/agy-codex-orchestrator-plugin/docs/04-heterogeneous-subagent-architecture.md) — GPT Sol / Codex 与 Gemini 原生子代理异构协同、隔离与双额度架构

---

## 1. 演进总览：从 v4.1 双核模式走向 v5.0 异构单跳编排平面

在 v4.1 蓝图中，`/codex` 已确立与 Antigravity（AGY）原生 **Orchestrator**、原生 **`/swarm`** 并列的**第三独立工作模式**：平时 **0 常驻 Rules Token**，通过 `hooks.json` 物理隔离，仅在单模型主控下输入 `/codex` 解锁。然而 v4.1 将前端 UI、跨目录只读调研与后端开发以外的工作几乎全部压在主控单模型自身串行处理，尚未释放 AGY 原生子代理体系与 MCP App 实时可观测能力的全部潜力。

**v5.0 架构升级目标**是在**绝不破坏“1-Hop 低损耗边界、零常驻 Rules、零端口零后台守护”三大基石**的前提下，完成三项核心跃迁：

1. **编排器基因吸收（Orchestrator + `/swarm` 精准移植）**：吸收原生 Orchestrator 的“自适应规划深度 + `"Re-plan if:"` + 失败 2 次回退”与 `/swarm` 的“协调者不做重活 + 自包含契约 + Author/Verifier 写权分离 + 引用卸载 + 暖线程延续”，同时**坚决砍掉多方留言板、频道广播与常驻守护 Agent**。
2. **异构子代理协同（Codex CLI + Gemini Native Subagents）**：主控以单一 1-Hop 星型拓扑统一调度 **Codex 离线执行族**（GPT Sol 6.2 · ChatGPT Plus 额度，重后端/算法/重构/离线单测/高危终审）与 **Gemini 原生子代理族**（Neon/Pro 前端 UI/交互 + Flash/Flash-Lite 只读调研 · Gemini AI Pro 额度）。
3. **原生级 `"await subagent"` UX + MCP App（`aux_pane`）实时可视化**：Gemini 子代理天然获得原生 Subagent 状态卡与响应式唤醒；Codex MCP Worker 通过“五层官方原语混合路径”实现对话内 0 Token 污染进度提示与侧栏 Shimmer 实时动作流、`[Diff]` / `[Log]` 原生 `fileView` 一键直达。

```mermaid
flowchart TB
    U["用户 (单模型对话输入 /codex · 右侧栏打开 Codex 面板)"]

    subgraph CTRL["AGY 单模型控制面 (Master · Neon / Carbon / Opus · Gemini AI Pro)"]
        M["单模型总指挥\n移植 Orchestrator Planner/Reviewer + Swarm 不做重活律\n(澄清 / 自适应规划 / 写集互斥拆单 / 审阅合入)"]
        SK["skills/codex/SKILL.md\n(平时 0 常驻 Rules · 激活按需加载三向路由契约)"]
        HG["Hooks 确定性门禁 (hooks.json)\nPreInvocation: /codex 锁 & 排斥 Orchestrator/Swarm\nPreToolUse: 物理限制 codex_* 仅主控解锁调用\nPostInvocation: user_markdown 0 Token 内联进度\nStop: 校验 active-jobs 防忘收尾"]
        NUX["对话流原生反馈\n原生 Subagent 卡片 + update_focus + update_steps"]
        M -.->|"按需加载"| SK
        M -.-> HG
        M -.-> NUX
    end

    subgraph GEM["Gemini 原生子代理族 (零 MCP 开销 · Gemini AI Pro)"]
        G_UI["前端 / UI / 交互子代理\n(Neon/Pro · 专属 targetFiles 或 share/branch)"]
        G_RES["只读调研子代理\n(Flash/Flash-Lite · inherit 只读契约)"]
        G_UX["原生 await subagent 卡片\n+ send_message 零轮询响应式唤醒"]
        G_UI --- G_UX
        G_RES --- G_UX
    end

    subgraph CDX["GPT Sol / Codex 离线子代理族 (codex-bridge MCP · ChatGPT Plus)"]
        MCP["Stdio MCP Proxy (零端口/零守护)\n模型侧 5 工具 + app_* visibility=['app']"]
        GP["Guard & Pacing\n(恒定前缀 / no_op_refusal / 2轮止损 / 429熔断)"]
        WT["Worktree Manager\n(git stash create / worktree / 3way merge)"]
        SUM["Log Offloader & Summarizer\n(全量日志 .log/.diff + <=3.5KB Receipt + ~150B 心跳)"]
        DRV["CodexDriver (app-server 主 / exec --json 备)\n离线 workspace-write / read-only"]
        MCP --> GP --> WT --> DRV --> SUM
    end

    UI["MCP App 侧栏 (aux_pane · ui://codex/console.html)\n单次 app_get_state 聚合 + Shimmer 实时动作 + fileView [Diff]/[Log]"]

    U <-->|"1-Hop 纯净主会话"| M
    M <-->|"define/invoke_subagent\n(<=3.5KB Receipt)"| GEM
    M <-->|"Stdio MCP\n(<=3.5KB Receipt / <=45s 等待)"| MCP
    U <-->|"0 主模型 Token 侧栏直控"| UI
    UI <-->|"postMessage -> app_* 工具"| MCP
    UI -.->|"toggle-aux-pane (fileView)"| U
```

---

## 2. 统一移植矩阵：AGY Orchestrator 与 `/swarm` 的取舍边界

综合 [`01-agy-swarm-analysis.md`](file:///D:/Project/agy-codex-orchestrator-plugin/docs/01-agy-swarm-analysis.md) 与 [`02-agy-orchestrator-and-subagent-analysis.md`](file:///D:/Project/agy-codex-orchestrator-plugin/docs/02-agy-orchestrator-and-subagent-analysis.md)，`/codex` 并非简单模仿某一套原生模式，而是把两种原生架构中最契合“单主控 + 多异构执行器”的机制抽取出来，同时精准剔除会破坏 1-Hop 前缀缓存的广播与长链组件。

### 2.1 采纳与工程化升级清单（Adopt & Harden）

| 源系统 | 原生机制 | v5.0 `/codex` 移植形态 | 缓存 / 低耗 / 高可用收益 |
| :--- | :--- | :--- | :--- |
| **`/swarm`** | 协调者“不做重活”（只读、判、派，短回合保活） | **量化三向分工律**：Master 只管澄清、规划、`<40 LOC` 小改、热点边界文件、终审与合入；调研/UI 派 Gemini；`>=2` 文件/`>50 LOC`/后端/重构/单测派 Codex | 防止主控在海量读盘与长链试错中膨胀上下文 |
| **Orchestrator** | 自适应规划深度（直答 / 快切 / 深度计划） | **`SKILL.md` 三档规划流**：问答与小改直办；中改简报即派；复杂跨端任务输出极简执行单（边界/分工/验收命令）待拍板 | 避免轻量任务被冗长文档拖慢，兼顾复杂任务边界对齐 |
| **`/swarm` + Orchestrator** | 自包含公开 Brief + 显式交接契约 + `"Re-plan if:"` | **统一 Closed-World 契约**（含 `targetFiles`、`interfaceContract`、`nonGoals`、`verifyCommand`、`replanIf`），强制路径+行号指针代替贴源码 | 零隐式上下文假设，降低冷启动臆测与返工 |
| **Orchestrator** | 遇阻自动回退（连续验证失败 2 次 / 接口背离 / 未决设计） | **确定性熔断与 2 轮止损**：`guard-policy.mjs` 拦截 `no_op_refusal`（最多 1 次轻推）与 2 轮 `ESCALATE_TO_MASTER`；Gemini 契约约定连续 2 次失败停手回传 | 彻底消灭无效乒乓重试导致的 Plus/Pro 双额度空烧 |
| **`/swarm`** | Author / Verifier 写权分离与三态工作区隔离（`inherit`/`share`/`branch`） | **写集互斥 + 物理隔离**：并行写要求 `WriteSet(W_i) ∩ WriteSet(W_j) = ∅`；Codex `isolated=true` 走独立 Worktree + `git apply --3way`；高危改动按需 `codex_review`（`read-only`, `high`） | 物理杜绝并发改写冲突，保证主分支先审后合 |
| **`/swarm` + Subagent** | `#seq` 指针引用 + 洁净上下文隔离 + 双 20K 预算保护 | **三层日志卸荷 + 0 常驻 Rules**：全量细节留子会话或 `$PLUGIN_DATA/runs/<jobId>.log`；双家族回执硬上限 **`<= 3.5KB`**；彻底删除 `rules/AGENTS.md` | 平时 0 规则 Token 干扰；主控多轮调度后前缀缓存依然稳定 |
| **`/swarm` + Subagent** | `fork` 暖上下文、`swarm{action:"model"}` 保历史切模、`send_message` 续跑 | **双端线程/会话延续**：Codex 按 `workspaceHash + scopeKey` 复用 `threadId`（6 轮 / 30m 轮转 + `<=10` 行交接卡，切模自动无损轮转）；Gemini 同域微调走 `send_message` | 吃满双端 Prefix Cache（Codex 70%~85%+），避免频繁冷启动 |
| **AGY Runtime** | Hooks 生命周期确定性门禁（`PreInvocation` / `PreToolUse` / `PostInvocation` / `Stop`） | **四件套 Hook 物理隔离**：未输入 `/codex` 物理 `deny` 模型侧 `codex_*`；排斥 Orchestrator/`/swarm`；锁定激活态绑定 Master `conversationId`；`Stop` 防漏收尾 | 不依赖模型记忆自觉性，非 `/codex` 对话 `<5~10ms` 空返零损耗 |
| **`swarm_board`** | 0 Emoji 单色视觉、`tabular-nums`、墙钟相位 Shimmer、`fileView` 直达 | **MCP App `aux_pane` 工业级控制台**：继承 SEP-1865 `--color-*` 变量、6px 状态点、单行 Shimmer、`toggle-aux-pane` 一键开 `.diff`/`.log` | 无需第二套 HTTP 进程即获得与 AGY 原生侧栏一致的视觉质感 |

### 2.2 刻意舍弃与物理拦截清单（Intentional Omissions）

| 舍弃/拦截对象 | 原生所属 | 为什么在 `/codex` v5.0 中必须裁剪 | 替代保障方案 |
| :--- | :--- | :--- | :--- |
| **嵌套激活原生 Orchestrator** | Orchestrator | 原生 Orchestrator 已自带 Planner→Executor 内部切换；叠加 `/codex` 会导致双层调度套娃与思考档位/缓存前缀错乱 | `session-gate.mjs` 在 `PreInvocation` 检测 `modelName` 硬拦截 |
| **嵌套激活 `/swarm` 与子代理二次派发 `codex_*`** | `/swarm` & Subagent | 会破坏 1-Hop 星型拓扑，引发跨 Worker 缓存失效、留言板串扰与 `scopeKey` 竞态 | `session-gate.mjs` 检测 `/swarm` 拒绝解锁；`pre-guard.mjs` 仅认 Master `conversationId`，物理阻断 Gemini 子代理调 `codex_*` |
| **共享留言板 `board.jsonl`、Channels 与 `@mention` 总线** | `/swarm` | 多对多自由发言会造成中间状态序列化膨胀、跨代理广播唤醒成本与前缀缓存击穿 | Master 单向星型调度 + 静态切分非重叠 `targetFiles` + 独立 `scopeKey` |
| **常驻 `swarm_monitor` Cron 与独立 `swarm_narrator` LLM** | `/swarm` | 额外挂起两个常驻 LLM 会话消耗大量推理与上下文配额，1-Hop 拓扑下完全冗余 | Codex 用 `<=45s` 有界等待 + `Stop` Hook；Gemini 用原生响应式唤醒；侧栏直接用 `app_get_state` 读 `$PLUGIN_DATA`（0 主模型 Token） |
| **`run_workflow` 作为日常默认主干** | AGY Workflows | 每次需生成脚本待用户审批、启动隐藏 Main Agent 且不支持中途交互放行 | 日常开发坚持 Master 直接 1-Hop 调度；仅大批量同构静态文件扫描按需单独使用 |
| **HTTP Sidecar 独立进程 & `remote_board` 多机聚合** | `swarm_board` | 需要额外监听端口、重启守护与跨源写权限胶水，违背跨平台零端口原则 | MCP App 复用现有 Stdio `codex-bridge` 进程，通过 `visibility: ["app"]` 完成读写闭环 |

---

## 3. 异构子代理编排总结：Codex 离线家族 × Gemini 原生家族

基于 [`04-heterogeneous-subagent-architecture.md`](file:///D:/Project/agy-codex-orchestrator-plugin/docs/04-heterogeneous-subagent-architecture.md) 与 [`02-agy-orchestrator-and-subagent-analysis.md`](file:///D:/Project/agy-codex-orchestrator-plugin/docs/02-agy-orchestrator-and-subagent-analysis.md)，v5.0 把所有子代理抽象为同构契约驱动的两大执行族，由单模型 Master 统一按“任务属性 × 沙箱边界 × 双订阅配额”路由：

### 3.1 统一路由与双家族特征对照

| 路由维度 | Master 主控直办 | Gemini 原生子代理族（AGY Native） | Codex 离线子代理族（`codex-bridge` MCP） |
| :--- | :--- | :--- | :--- |
| **代表角色 / 模型** | 当前单模型（Neon / Carbon / Opus） | **调研**：`research` / Flash / Flash-Lite<br>**前端/架构**：Neon / Pro（`define_subagent` 或静态 `agents/*.md`） | **实现/重构/单测**：GPT Sol 6.2（`low`/`medium`）<br>**终审**：Sol 6.2（`high`, `read-only`） |
| **额度归属** | Gemini AI Pro | Gemini AI Pro（按模型分层节流） | ChatGPT Plus（官方 `@openai/codex` OAuth） |
| **适用任务边界** | 需求澄清、任务拆解、单文件 `<40 LOC`、热点边界文件（`package.json` / 共享类型）、装包/外部服务、Git 提交、最终审阅合入 | 跨目录只读代码库探索、前端 UI / CSS / 交互组件、MCP App 页面、需联网或 `/browser` / AGY 原生工具链验证 | `>=2` 文件或 `>50 LOC`、后端业务逻辑、核心算法、数据层、机械跨文件重构、离线单测编写与自愈、高危只读交叉终审 |
| **通信与等待机制** | 单会话主线程直出 | `invoke_subagent` / `send_message`，**原生 `await subagent` 卡片 + 零轮询响应式唤醒** | `codex_dispatch` / `codex_run` / `codex_collect`（`<=45s` 有界等待 + `~150B` 心跳）+ `codex_review` + `codex_manage` |
| **隔离与合入策略** | 直接操作主工作区（改动前可留底） | 只读或不重叠前端目录用 `workspace: "inherit"`；并发写冲突风险用 `"share"` / `"branch"` | 无冲突 `isolated=false`（`git stash create`）；并行/高危 `isolated=true`（`$PLUGIN_DATA/worktrees/<jobId>` + 先审后 `git apply --3way`） |
| **回执与止损红线** | 直接汇报用户 | **契约约束回执 `<= 3.5KB`**；连续 2 次验证失败或触发 `replanIf` 立即停手回报 | **`summarizer.mjs` 硬截断 `<= 3.5KB`** + 全量落盘 `.log`；`no_op_refusal` 最多 1 次轻推 + **2 轮 `ESCALATE_TO_MASTER`** |

### 3.2 统一 Closed-World 任务契约（v5.0 收敛规范）

综合 `02` 与 `04`，v5.0 向下游（无论 Codex MCP 还是 Gemini Subagent）派单均采用统一的 11 字段契约结构：

```text
{
  family: "codex" | "gemini",
  roleOrScopeKey: string,       // Codex 为 scopeKey；Gemini 为角色名 (如 neon-ui / repo-researcher)
  objective: string,            // 1~3 句可验证目标
  targetFiles: string[],        // 写集白名单（只读代理锁定不可写；并行任务两两不相交）
  interfaceContract: string,    // 冻结的类型/API 契约（路径 + 行号指针，禁贴大段源码）
  nonGoals: string[],           // 禁止越界修改范围（Gemini 显式禁止调 codex_*）
  verifyCommand: string,        // 验收命令（只读填 "none (read-only)"）
  replanIf: string[],           // 源自 Orchestrator：触发停手回退的边界条件
  isolation: string,            // Codex: isolated(true|false)；Gemini: inherit|share|branch
  budget: string,               // Codex: effort(low|medium|high)；Gemini: modelTier
  receiptLimitChars: 3500       // 硬上限 <= 3,500 字符，对齐统一 Receipt Schema
}
```

### 3.3 双订阅配速与三端 Prompt Cache 协同

* **双订阅动态互备**：
  * ChatGPT Plus 侧通过 `app-server` 遥测 `rate_limits` 与 `circuit-state.json` 感知限流；触发 429 进入 `CODEX_COOLDOWN_SEC=1200` 冷却或 `ESCALATE_TO_MASTER` 时，不死磕重试，立即切由 Gemini Pro 原生子代理或 Master 接管。
  * Gemini AI Pro 侧通过“只读调研下放 Flash/Flash-Lite、重后端与单测卸载给 Codex、双端回执统一 `<=3.5KB`”控制主控上下文膨胀。
* **三端前缀缓存（Prompt Cache）保护**：
  1. **Master 端**：0 常驻 Rules + 仅 5 个静态模型侧 MCP 工具（`app_*` 对模型隐藏）+ 0 轮询回合（Gemini 响应式唤醒 / Codex 有界等待）+ 仅收 `<=3.5KB` 回执。
  2. **Codex 端**：字节级恒定反防御前缀 + `workspaceHash + scopeKey` 线程复用（6 轮 / 30m 附 `<=10` 行交接卡轮转）+ 切模自动无损轮转。
  3. **Gemini 子代理端**：静态 `agents/<role>.md` 前缀 + 同模块迭代用 `send_message` 续跑保活缓存 + 一次性调研用完即抛不污染长寿前端角色。

---

## 4. 原生级 `"await subagent"` UX 与 MCP App（`aux_pane`）可观测路线图

基于 [`03-agy-ui-and-subagent-ux-analysis.md`](file:///D:/Project/agy-codex-orchestrator-plugin/docs/03-agy-ui-and-subagent-ux-analysis.md) 对 AGY 运行时与 MCP Apps（SEP-1865）的源码核验，v5.0 明确区分**原生可直得能力**与**需混合原语弥补的封闭边界**，并给出可立即落地的侧栏与对话流升级路线。

### 4.1 能力边界与五层混合可观测架构

| 交互层 | Gemini 原生子代理 | Codex MCP Worker（五层混合原语路径） | 机制与零污染保证 |
| :--- | :--- | :--- | :--- |
| **L1：实时焦点短语** | 原生卡片自动覆盖 | 主控在 `codex_dispatch` / `codex_collect` 并行调用 **`update_focus`** | 即刻刷新对话折叠区顶部短语（3–8 词现在分词），0 额外回合 |
| **L2：步骤进度清单** | 原生卡片 + 可选汇总进 Checklist | 多阶段任务同步调用 **`update_steps`**（置 Codex 子任务为 `in_progress`） | 直观标明正处于“等待子代理执行”阶段 |
| **L3：对话流内联进度** | 原生 `await subagent` 折叠卡片 | **`PostInvocation` Hook 注入 `metadata.user_markdown`**（`systemMessage: ""`） | 对主模型 **0 Token 感知**、不伤缓存；仅在 `codex_dispatch`/心跳/`codex_manage` 轮次边界触发，普通调用 `<5ms` 空返 |
| **L4：秒级内部动作流** | AGY `Overview > Subagents` | **MCP App `aux_pane`**（有 `Running` 任务时每 **3s** 调单次 `app_get_state`） | 从 `app-server` 事件流提取 `liveActivity`，用 `1900ms` 墙钟相位对齐的 `.animate-shimmer-text` 连续渲染（0 主模型 Token） |
| **L5：原生文件直达** | 点击原生子代理对话 | 侧栏 `[Diff]` / `[Log]` / `Recent` 整行调用 **`com.google.antigravity/toggle-aux-pane`**（`fileView`） | 直接在右侧栏原生只读页签高亮打开 `.diff` 与 `.log`（不支持 `-32601` 时降级复制路径） |

### 4.2 v4.1 → v4.1+ / v5.0 侧栏 UI 规范五项精炼升级

针对 v4.1 蓝图第 4 节，[`03-agy-ui-and-subagent-ux-analysis.md`](file:///D:/Project/agy-codex-orchestrator-plugin/docs/03-agy-ui-and-subagent-ux-analysis.md#L275-L359) 核验并补强了五项关键工程升级：

1. **补齐 SEP-1865 Token 与必选 Fallback**：在已有变量基础上补全 `--color-ring-{primary,info,danger,success,warning}` 与 `--color-background-info` / `--color-text-info`，所有样式强制写为 `var(--color-*, <fallback>)`（配合 `applyDocumentTheme` 兼容明暗双色），严格执行 **0 Emoji 单色规范**（仅 6px 圆点 + 16px 线性 SVG + `tabular-nums`）。
2. **遵守 4 并发上限，合并为单次聚合查询**：AGY 限制每个 MCP App 最多 4 个在途 `callServerTool`，所有只读态（auth、driver、models、quota、cache、activeJobs、pendingWorktrees、threads、recentRuns）必须收敛进单次 `app_get_state()`，并加 in-flight 防重入锁。
3. **Active 区补强 Shimmer 实时动作行 + `[Diff]`/`[Log]` 双直达**：每个运行中任务下附 12px 单行省略 + `.animate-shimmer-text` 动作流；待回合 Worktree 同行提供 `[Diff]`、`[Log]` 与丢弃按钮（同步写 `$PLUGIN_DATA/runs/<jobId>.diff`）。
4. **移除非 MCP App 假设与能力门控**：启动检查 `app.getHostCapabilities()`（无 `openLinks` 时将 `Sign in with ChatGPT` 降级为 URL + 设备码复制）；**严禁生成 `sidecar://` 链接**；保持模型/档位变更**即时调用 `app_set_preferences` 落盘**（AGY 销毁 iframe 不发 `ui/resource-teardown`，且隔离 origin 下 `localStorage` 不可依赖）；异常/冷却态顶栏右侧统一显 `[Reset]`（调用 `app_control({ action: "clear_cooldown" })`）。
5. **混编最小可读标示**：Active 面板主焦点服务 Codex，可附轻量引擎标签（如 `Codex · isolated`），与主对话流原生 Gemini Subagent 卡片职责互补、互不重复。

---

## 5. v4.1 → v5.0 蓝图演进实施清单（Evolution Checklist）

下表将四份分析报告的全部增量要求映射为面向 [`codex_orchestrator_blueprint.md`](file:///D:/Project/agy-codex-orchestrator-plugin/codex_orchestrator_blueprint.md) 与未来插件实现的具体变更清单：

| 演进域 | 目标文件 / 构件 | v4.1 基线状态 | v5.0 必选升级动作 | 来源依据 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 插件清单** | `plugin.json` | 单核 + Codex 描述 | **已完成**：更新 `description` 覆盖异构离线 Codex CLI 与原生 Gemini Subagent 编排，保持 `"name": "codex-orchestrator"` | `04` §8 |
| **2. 编排技能** | `skills/codex/SKILL.md` | Master 与 `codex_*` 二分路由；5 要素契约 | 1. 升级为**三向路由矩阵**（Master 直办 vs Gemini 原生子代理 vs Codex 离线执行）<br>2. 扩展统一 Closed-World 契约（合入 `family`、`replanIf`、`isolation`、`budget`、`receiptLimitChars: 3500`）<br>3. 增加**写集互斥校验**（`WriteSet` 不相交）与先后端后前端顺序合入律<br>4. 强制要求在 `codex_dispatch`/`codex_collect` 时并行调用 `update_focus` / `update_steps`；同域 Gemini 迭代走 `send_message` | `02` §4<br>`03` §2.3<br>`04` §3~7 |
| **3. 静态子代理** | `agents/*.md`（可选新增） | 无 `agents/` 目录 | 新增 1~2 个轻量静态子代理定义（只读调研 `flash`/`flash_lite` 与前端 UI `neon`/`pro`），硬性约束**禁止调用 `codex_*`** 与 **`<= 3.5KB` 回执格式**（同时保留 `define_subagent` 动态定制能力） | `02` §2.1<br>`04` §3.4, §8 |
| **4. Hook 门禁** | `hooks.json` & `bridge/hooks/` | 含 `PreInvocation` / `PreToolUse` / `PostToolUse` / `Stop` | 1. **新增 `PostInvocation` Hook**：仅在 `codex_dispatch` / 运行心跳 / `codex_manage` 轮次注入 `systemMessage: ""` + `metadata.user_markdown` 内联进度，其余 `<5ms` 空返<br>2. 确认 `pre-guard.mjs` 会话锁严格绑定 Master `conversationId`，天然拦截 Gemini 子代理越权调 `codex_*` | `02` §3.3<br>`03` §2.3<br>`04` §3.4 |
| **5. 代理服务层** | `bridge/server.mjs` & `summarizer.mjs` | 输出 `runs/<jobId>.log`，`app_get_state` 返回基础字段 | 1. 同步生成 `runs/<jobId>.diff` 并在 `activeJobs` / `pendingWorktrees` 返回 `diffUri`、`logUri` 与 `liveActivity`（从 `app-server` 事件流提取最近工具/命令摘要）<br>2. 将 `app_get_state` 收敛为单次全量聚合接口 | `03` §3.2 |
| **6. 侧栏 UI** | `bridge/ui/src/` → `dist/console.html` | 基础 `--color-*` 变量与线框草图 | 1. 补全 `--color-ring-*`、`--color-background-info` 与内联 fallback<br>2. 严格 0 Emoji 单色规范 + `tabular-nums` + 4px 栅格<br>3. Active 区增加 12px `1900ms` 墙钟同步 `.animate-shimmer-text` 动作行与 `[Diff]`/`[Log]` 双 `fileView` 按钮<br>4. 加入 `app.getHostCapabilities()` 门控、`in-flight` 轮询锁与 `[Reset]` 冷却恢复键；禁止出现任何 `sidecar://` 引用 | `01` §4.1<br>`03` §1, §3.2 |
| **7. 实机核验** | 落地前技术前提（蓝图 §6） | 6 项待核验前提 | 在原 6 项实机前提上新增 **第 7 项**：验证 `PostInvocation` 注入 `metadata.user_markdown` 在桌面端/VS Code 中的渲染效果，以及 `pre-guard.mjs` 对 `invoke_subagent` 子会话 ID 的隔离拦截 | `02` §3.3<br>`03` §2.3<br>`04` §3.4 |
