# `/codex` 异构子代理（Heterogeneous Subagents）协同架构设计

> [!IMPORTANT]
> 本文档是对 [codex_orchestrator_blueprint.md](../codex_orchestrator_blueprint.md)（v4.1）的架构扩展设计，旨在解决一个核心诉求：**`/codex` 模式下的子代理不能局限于 GPT Sol 6.2（Codex CLI）后端力工，而必须由单模型总指挥按任务属性统一调度两类异构子代理**——即通过 `codex-bridge` MCP 驱动的 **GPT Sol / Codex 离线子代理**，与通过 Antigravity（AGY）原生 `define_subagent` / `invoke_subagent` 驱动的 **Gemini 原生子代理**（如前端/UI/架构向的 Neon 或轻量只读调研模型）。

---

## 1. 为什么 `/codex` 需要异构子代理架构

在 v4.1 蓝图中，`/codex` 建立了「AGY 单模型主控（Gemini AI Pro）+ 离线 Codex CLI（ChatGPT Plus）」的双核分工模型，但将非后端工作几乎全部压在主控单模型自身串行消化，存在三类结构性瓶颈：

1. **前端/UI 与代码库调研仍会撑爆主控上下文**：大型前端界面迭代、CSS/组件重构、多目录只读代码调研或跨文件接口摸底，若全由主控亲自连续读盘并编辑，仍会产生大量中间文件读取与试错 Token，稀释主控自身的系统提示与对话前缀缓存。
2. **模型能力与额度结构互补未充分释放**：
   * **GPT Sol / Codex（ChatGPT Plus 额度）** 擅长离线状态下的后端业务逻辑、算法实现、数据管道、机械性跨文件重构、离线单测自愈及只读高危交叉终审；但受限于 `workspace-write` 离线沙箱（无外网、无浏览器调试、无 AGY 原生 UI 预览）与保守拒写倾向（需反防御前缀与 2 轮止损驯服）。
   * **Gemini 原生子代理（Gemini AI Pro 额度）** 运行在 AGY 原生运行时内，**零 MCP 代理开销**、天然具备 AGY 原生 `await subagent` 交互卡片与响应式唤醒（无需轮询）、可直接调用 AGY 原生工具生态，且可按任务复杂度做**模型分层**（如用 **Neon / Pro** 处理前端 UI/CSS/交互与系统设计，用更轻量的 **Flash / Flash-Lite** 承担只读代码库搜索与架构调研）。
3. **单跳（1-Hop）拓扑必须守住**：`/codex` 的低损耗优势来自「主控 → 子代理」的一跳直连，绝不退化为 `/swarm` 的多人广播留言板，也不允许子代理再嵌套调用 `codex_*` 造成双层编排与 `scopeKey` 踩踏。

因此，升级后的 `/codex` 定位为：**单模型总指挥统一编排“Codex 离线执行族”与“Gemini 原生子代理族”的异构单跳调度平面（Heterogeneous 1-Hop Orchestration Plane）**。

---

## 2. 双子代理家族能力边界与统一抽象

### 2.1 两类子代理的能力与运行时对比

| 维度 | Codex 离线子代理族（GPT Sol / Codex） | Gemini 原生子代理族（Neon / Pro / 轻量 Gemini） |
| :--- | :--- | :--- |
| **底层模型与额度池** | ChatGPT Plus OAuth 订阅（官方 `@openai/codex`，如 Sol 6.2） | Gemini AI Pro 订阅（AGY 原生模型分层：Neon / Pro / Flash / Flash-Lite） |
| **调用通道与开销** | `codex-bridge` Stdio MCP（`codex_run` / `codex_dispatch` / `codex_collect` / `codex_review` / `codex_manage`） | AGY 原生子代理原语（`define_subagent` / `invoke_subagent` / `send_message` 或插件内置 `agents/<role>.md`），**零 MCP 开销** |
| **核心擅长领域** | 后端架构实现、核心算法、数据处理、多文件机械重构、离线单元测试编写与修复、只读安全/架构终审 | 前端 UI/CSS/交互组件、设计系统对齐、跨目录只读代码库调研（Research）、接口/依赖排查、需联网或 AGY 原生工具协同的任务 |
| **沙箱与权限边界** | 严格离线 `workspace-write` 或 `read-only`；不联网、不装包、不 `git commit/push` | 继承 AGY 宿主环境权限与工具策略（只读调研可约束为无写操作，前端/构建任务可使用 AGY 原生工具链） |
| **隔离原语** | `isolated=false`（`git stash create` 快照）或 `isolated=true`（`$PLUGIN_DATA/worktrees/<jobId>` 临时 `git worktree` + `git apply --3way`） | `workspace: "inherit"`（严格只读或互不重叠 `targetFiles`）或隔离工作区（`"share"` / `"branch"`，用于并发写场景） |
| **等待与进度 UX** | `<= 45s` 有界等待 + `~150B` 心跳；辅以 `update_focus` / `update_steps` 与 MCP App `aux_pane` 实时面板 | **AGY 原生 `await subagent` 状态卡与响应式唤醒**（无需轮询，主控结束回合或等待期间零空转成本） |
| **Hook 门禁约束** | 受 `PreToolUse`（`pre-guard.mjs`）物理拦截，仅 `/codex` 会话主控可调用；未回收任务受 `Stop` Hook 保护 | 不触发 `codex_*` MCP 门禁；但**严禁 Gemini 子代理调用 `codex_*`**，保证单跳拓扑与状态唯一主权 |

### 2.2 异构协同总体架构图

```mermaid
flowchart LR
    U["用户 (单模型对话输入 /codex)"]

    subgraph MASTER["AGY 单模型控制面 (Master · Gemini AI Pro)"]
        M["单模型总指挥\n澄清需求 / 任务拆解 / 统一路由 / 验收合入"]
        SK["skills/codex/SKILL.md\n(按需加载统一路由与契约规范)"]
        HG["Hooks 门禁 (hooks.json)\nPreInvocation: /codex 会话锁\nPreToolUse: 物理限制 codex_* 仅主控解锁调用\nStop: 校验活跃 Codex/Subagent 收尾"]
        UX["AGY 原生交互面\n原生 await subagent 卡片 + update_focus/steps"]
        M -.->|"激活加载"| SK
        M -.-> HG
        M -.-> UX
    end

    subgraph GEMINI["Gemini 原生子代理族 (零 MCP 开销 · Gemini AI Pro 额度)"]
        G_UI["前端 / UI / 架构子代理\n(例如 Neon · define_subagent / invoke_subagent)"]
        G_RES["只读代码调研子代理\n(轻量 Flash/Flash-Lite · 只读检索与摘要)"]
        G_WS["工作区形态\ninherit (只读/不重叠写集) | share/branch (隔离副本)"]
        G_UI <--> G_WS
        G_RES <--> G_WS
    end

    subgraph CODEX["GPT Sol / Codex 子代理族 (codex-bridge MCP · ChatGPT Plus 额度)"]
        MCP["Stdio MCP Proxy\n(5 个模型侧工具 + app_* UI 隐藏工具)"]
        WT["Worktree Manager\n($PLUGIN_DATA/worktrees/<jobId> + 3way 合入)"]
        DRV["CodexDriver (app-server / exec --json)\n离线 workspace-write / read-only"]
        SUM["Log Offloader & Summarizer\n(全量日志落盘 + <=3.5KB 回执)"]
        MCP --> WT --> DRV --> SUM
    end

    UI_APP["MCP App 侧栏面板 (aux_pane)\nPlus 额度 / Cache 命中率 / Worktree / 日志直达"]

    U <-->|"1 跳纯净主会话"| M
    M <-->|"原生 define/invoke_subagent\n(<=3.5KB 结构化回执 · 响应式唤醒)"| GEMINI
    M <-->|"Stdio MCP\n(Closed-World 契约 · <=3.5KB 回执)"| MCP
    U <-->|"侧栏直控 (0 主模型 Token)"| UI_APP
    UI_APP <-->|"visibility=['app']"| MCP
```

---

## 3. 统一调度与路由契约（Unified Dispatch & Routing Contract）

### 3.1 任务路由决策矩阵

主控在接到用户任务后，不先入为主地把一切外包给 Codex，而是按**任务性质、沙箱需求、文件规模、并发写冲突风险与双额度余量**路由到最合适的执行者：

| 任务类别 | 典型特征 | 首选路由目标 | 型号 / 档位建议 | 隔离策略 |
| :--- | :--- | :--- | :--- | :--- |
| **极小改动 / 澄清 / 最终合入** | 单文件 `< 40 LOC`、需求澄清、Git Commit/Push、包安装与外部服务启动 | **Master 主控直办** | 当前主控模型 | 主工作区直接执行 |
| **只读代码库探索与上下文收集** | 跨多个目录检索调用链、梳理未知 API/类型定义、汇总现有架构（无需改文件） | **Gemini 原生调研子代理** | 轻量 Gemini（如 Flash / Flash-Lite） | `workspace: "inherit"`（契约锁定只读） |
| **前端 UI / CSS / 交互 / 设计对齐** | 组件样式、响应式布局、MCP App / Web 前端交互、视觉细节调优 | **Gemini 原生前端子代理** | Neon / Pro | 无并发写时 `inherit` + 专属 `targetFiles`；与后端并发或跨文件大改时使用隔离工作区（`share` / `branch`） |
| **重后端 / 算法 / 多文件实现** | `>= 2` 个文件或 `> 50 LOC`、状态机、解析器、并发同步、数据层逻辑 | **Codex 离线子代理**（`codex_dispatch` / `codex_run`） | Sol 6.2（默认 `effort="medium"`） | 单任务无重叠写可 `isolated=false`；并发或高风险强制 `isolated=true`（`git worktree`） |
| **机械重构与离线单测自愈** | 批量重命名/类型迁移、补全单元测试并反复跑通离线测试套件 | **Codex 离线子代理** | Sol 6.2（重构 `low`，单测 `medium`） | `isolated=true` 或 `git stash create` 基线 |
| **核心架构 / 安全高危交叉终审** | 权限校验、持久化状态、并发合并前的高风险 diff 审计 | **Codex 只读交叉审阅**（`codex_review`） | Sol 6.2（`effort="high"`, `read-only`） | 只读沙箱，最多 1~2 轮 |

### 3.2 统一路由决策流（Mermaid）

```mermaid
flowchart TD
    IN["主控接收子任务"] --> Q1{"是否属于澄清、小改 <40 LOC、\n装包/外部服务、Git 提交或最终验收?"}
    Q1 -- "是" --> DIRECT["Master 主控直接处理"]
    Q1 -- "否" --> Q2{"是否涉及前端 UI/CSS/交互、\n多目录只读调研，或需联网/AGY 工具?"}

    Q2 -- "只读代码库调研" --> GEM_RO["路由至 Gemini 轻量调研子代理\n(invoke_subagent · 只读契约 · inherit)"]
    Q2 -- "前端/UI/架构协同" --> Q_QUOTA_G{"Gemini AI Pro 额度是否充裕?"}
    Q_QUOTA_G -- "是" --> GEM_FE["路由至 Gemini Neon/Pro 子代理\n(define_subagent / invoke_subagent)"]
    Q_QUOTA_G -- "紧张" --> DIRECT_OR_CODEX["由 Master 自办或降级拆分纯离线逻辑给 Codex"]

    Q2 -- "否 (后端/算法/重重构/离线单测/终审)" --> Q_QUOTA_C{"ChatGPT Plus 是否处于\n429 冷却或已触发 2 轮止损?"}
    Q_QUOTA_C -- "正常可用" --> CODEX_DO["路由至 Codex 离线子代理\n(codex_dispatch / codex_run / codex_review)"]
    Q_QUOTA_C -- "冷却/止损熔断" --> FALLBACK["无缝切换至 Gemini Pro 子代理或 Master 接管\n(保持同一 Closed-World 契约)"]

    GEM_RO --> RCPT["统一收敛为 <=3.5KB Receipt"]
    GEM_FE --> RCPT
    CODEX_DO --> RCPT
    FALLBACK --> RCPT
    RCPT --> VERIFY["Master 审阅摘要 -> 顺序合入 -> 集成验证"]
```

### 3.3 统一闭环任务契约（Unified Closed-World Task Contract）

无论是调用 `codex_dispatch` / `codex_run`，还是通过 `define_subagent` / `invoke_subagent` 派发 Gemini 子代理，主控都必须下发同构的**闭环任务契约**，禁止粘贴整段源码或模糊指令：

| 契约字段 | 必填 | 面向 Codex 家族的映射 | 面向 Gemini 原生子代理的映射 | 约束与目的 |
| :--- | :---: | :--- | :--- | :--- |
| `family` | 是 | `"codex"` | `"gemini"` | 主控内部路由标记，决定走 MCP 还是 `invoke_subagent` |
| `role` / `scopeKey` | 是 | `scopeKey`（如 `backend-sync`） | 子代理命名角色（如 `neon-ui`、`repo-researcher`） | 绑定语义工作域，用于复用上下文与缓存保护 |
| `objective` | 是 | 注入 `contract.objective` | 写入子代理任务首段目标 | 1~3 句明确可验证目标 |
| `targetFiles` | 是 | 允许修改/读取的文件或目录白名单 | 严格限定读写边界（只读子代理显式声明禁止写任何文件） | **写集互斥（Disjoint Write-Set）** 静态校验依据 |
| `interfaceContract` | 条件 | 类型签名、API 契约、事件格式（路径+行号引用） | 同左；前端与后端并行时强制冻结共用接口契约 | 避免并行开发的后端与前端接口漂移 |
| `nonGoals` | 是 | 显式禁止触碰的模块/重构范围 | 显式禁止越权改后端/禁止调用 `codex_*` | 防止越界修改与双层编排 |
| `verifyCommand` | 条件 | 离线校验命令（如 `npm test -- sync`） | 构建/类型/单测命令（只读调研填 `"none (read-only)"`） | 子代理交差前必须自证通过 |
| `isolation` | 是 | `isolated: true \| false` | `workspace: "inherit" \| "share" \| "branch"` | 按并发写冲突风险自动选择 |
| `budget` | 推荐 | `effort: "low" \| "medium" \| "high"` | `modelTier`（`neon` / `pro` / `flash` / `flash_lite`） | 匹配双额度配速与任务复杂度 |
| `receiptLimitChars` | 是 | 硬上限 `3500`（`summarizer.mjs` 强制截断） | Prompt 契约硬约束最终回复 `<= 3500` 字符 | 保护 Master 上下文与前缀缓存 |

### 3.4 单跳边界与 Hook 协同守则

为保持与 v4.1 `hooks.json` 的物理隔离完全一致，异构模式下增加三条硬约束：

1. **子代理禁止调用 `codex_*`**：Plugin 的 `agents/<role>.md` 与 `define_subagent` 系统提示词中显式声明禁止调用任何 `codex_*` 工具；同时 `pre-guard.mjs` 基于当前主会话 `$PLUGIN_DATA/sessions/<conversationId>.json` 鉴权，**绝不向 Gemini 子代理会话传递 `/codex` 激活锁**，从而从物理上杜绝「Master → Gemini Subagent → Codex」的二跳套娃。
2. **`Stop` Hook 仅守卫未回收异步状态**：主控调用 Gemini 原生 `invoke_subagent` 时，借助 AGY 原生消息/唤醒机制异步返回；主控仍在等待或未收尾 `active-jobs/<conversationId>.json` 中的 Codex 任务时，由 `stop-check.mjs` 防止主控遗漏 `codex_collect` 或未合并的 Worktree。
3. **预打包静态角色与动态定义结合**：在 `plugins/codex-orchestrator/agents/` 下可按需沉淀高频只读/前端子代理模板（如静态只读调研、前端 UI 专精），也可由主控在会话内通过 `define_subagent` 按项目技术栈动态定制；静态角色描述保持稳定，减少重复定义开销。

---

## 4. 非重叠文件与工作区隔离模型

并发执行的最大风险是**多代理同时改写同一文件或同时触发构建锁冲突**。`/codex` 异构架构采用「**先静态写集划分、再按风险选择物理隔离、最后由 Master 顺序审阅合入**」的三段式隔离策略。

### 4.1 双家族隔离模式映射表

| 并发拓扑场景 | Codex 家族隔离模式 | Gemini 子代理隔离模式 | 冲突防护与合入方式 |
| :--- | :--- | :--- | :--- |
| **场景 A：Codex 写后端 + Gemini 只读调研** | `isolated=false`（`git stash create` 留底）或 `isolated=true` | `workspace: "inherit"`（严格只读，零写盘） | 零写冲突；调研结果直接以 `<= 3.5KB` 回执返回主控 |
| **场景 B：Codex 写后端 + Gemini (Neon) 写前端（目录完全分离）** | `isolated=true`（建议始终开启独立 `git worktree`） | `workspace: "inherit"` + 严格限定 `targetFiles`（如 `src/ui/**`） | Codex 写操作全部在 `$PLUGIN_DATA/worktrees/<jobId>` 进行，与主工作区物理隔离；前端在主工作区可实时享受 HMR/预览；完工后主控审阅 Codex 摘要并 `git apply --3way` 合入 |
| **场景 C：Codex 与多个 Gemini 子代理并发写盘（或共享类型文件风险）** | `isolated=true`（`$PLUGIN_DATA/worktrees/<jobId>`） | `workspace: "share"` 或 `"branch"`（AGY 原生独立工作副本/克隆） | **双端全隔离**：各自独立副本互不踩踏；先合并共用契约/后端补丁，再合入或迁移前端改动，主控统一跑集成构建 |
| **场景 D：双 Codex 并行写不同模块** | 各自独立 `isolated=true` Worktree（上限 `CODEX_LOCAL_CONCURRENCY=2`） | 不涉及或仅只读 `inherit` | 依次审阅并按依赖顺序 `merge_worktree`，若 `git apply --3way` 冲突则保留现场交主控裁决 |

### 4.2 写集互斥不变量（Disjoint Write-Set Invariant）

主控在一次并行派活（`parallel dispatch`）前，必须校验**所有活跃写任务的 `targetFiles` 集合两两不相交**：

$$\forall i \neq j,\quad \text{WriteSet}(W_i) \cap \text{WriteSet}(W_j) = \emptyset$$

* **公共边界文件收归 Master**：诸如 `package.json`、`tsconfig.json`、全局路由注册表、共享类型入口 `types/index.ts` 等容易被前后端同时触碰的“热点交叉文件”，**原则上由 Master 先行冻结接口并直接写入主工作区**，再将独立实现文件分别派给 Codex 与 Gemini 子代理。
* **合入顺序律**：当一轮并行任务包含多个有写盘产出的子代理时，遵循「**底层契约/后端 Worktree 先合入 → 主控跑类型检查 → 前端/胶水变更后合入或校验 → 跑全量验收命令**」，最后才执行 `codex_manage(action="discard_worktree")` 清理临时工作树。

### 4.3 并行异构执行时序图（Mermaid）

```mermaid
sequenceDiagram
    actor User as 用户
    participant Master as Master 主控 (单模型)
    participant Gemini as Gemini 原生子代理 (Neon / Flash)
    participant Proxy as codex-bridge MCP Proxy
    participant Codex as Codex CLI (Sol 6.2 · Worktree)

    User->>Master: "/codex 实现实时任务队列 API 与右侧状态栏组件"
    Master->>Master: 1. 读 SKILL.md，冻结前后端共享接口契约\n校验 WriteSet(后端) ∩ WriteSet(前端) = ∅

    par 并行派发异构子代理
        Master->>Proxy: codex_dispatch(scopeKey="queue-api", isolated=true, contract=...)
        Proxy->>Proxy: 创建 $PLUGIN_DATA/worktrees/<jobId> + 带入基线补丁
        Proxy-->>Master: <100ms 返回 { jobId, threadId, worktree }
        Proxy->>Codex: 注入反防御前缀 + 离线契约 (workspace-write)
        Codex->>Codex: 在 Worktree 内实现队列并跑通离线单测
    and
        Master->>Gemini: invoke_subagent(role="neon-ui", workspace="inherit", targetFiles=["src/ui/**"], contract=...)
        Note over Master,Gemini: AGY UI 自动渲染原生 "await subagent" 状态卡片<br/>零 MCP 开销 · 主控无需轮询
        Gemini->>Gemini: 仅在 src/ui/** 编写前端组件与样式校验
    end

    Gemini-->>Master: 响应式唤醒：返回 <=3.5KB 统一结构化 Receipt
    Master->>Proxy: codex_collect(jobId, waitSec=40)
    Proxy-->>Master: 返回 <=3.5KB Execution Receipt (diffStat + testResult + logPath)

    Master->>Master: 2. 审阅双端 Receipt（按需仅读关键变更行）
    Master->>Proxy: codex_manage(action="merge_worktree", jobId=...)
    Proxy->>Proxy: git apply --3way 合入主工作区并清理 Worktree
    opt 高风险核心逻辑
        Master->>Proxy: codex_review(targetDiff, effort="high", sandbox="read-only")
        Proxy-->>Master: 返回 Blocker / Suggestion 分级清单
    end
    Master->>Master: 3. 主工作区跑集成校验 (前后端联调构建/单测)
    Master-->>User: 汇报最终交付结果与验收命令
```

---

## 5. 统一 `<= 3.5KB` 回执规范（Unified Execution Receipt Schema）

无论是 Codex Proxy 还是 Gemini 原生子代理，**向 Master 主控返回的结果都必须受限于 `<= 3,500` 字符（约 600~1,000 tokens）**。区别在于实现机制不同：
* **Codex 族**：由 `codex-bridge` 的 `summarizer.mjs` 在进程外**硬性截断与落盘**，原始事件流（30k~150k tokens）全量写入 `$PLUGIN_DATA/runs/<jobId>.log`，只把摘要送入 MCP 响应。
* **Gemini 原生族**：因无中间 MCP Proxy，必须在 `define_subagent` / `invoke_subagent` 的输出契约中**明确要求子代理按统一 Receipt Schema 收敛回复且不超过 3,500 字符**；若调研产生大量原始列表或长分析，子代理应将其写入会话临时文件或工作区指定文档（若任务允许），只在回执中附路径与关键结论。

### 5.1 统一 Receipt 字段规范

| 字段名 | 类型 | 必填 | 最大预算 | 说明与双家族映射 |
| :--- | :--- | :---: | :--- | :--- |
| `family` | `"codex" \| "gemini"` | 是 | ~10B | 标明来源子代理家族 |
| `workerId` | `string` | 是 | ~40B | Codex 为 `jobId`（含 `threadId`）；Gemini 为子代理角色名 / 会话 ID |
| `status` | `enum` | 是 | ~20B | 统一枚举：`succeeded` / `failed` / `blocked` / `no_op_refusal` / `escalated` / `partial` |
| `summary` | `string` | 是 | `<= 600` 字符 | 2~4 句高度凝练的完成结论或调研答案 |
| `filesChanged` | `string[]` | 是 | `<= 500` 字符 | 实际修改的文件路径列表（只读调研为空数组 `[]`） |
| `diffStat` | `string` | 条件 | `<= 600` 字符 | `git diff --stat` 或变更函数/接口摘要；**禁止整段粘贴源码** |
| `verification` | `object` | 是 | `<= 400` 字符 | `{ command, passed, summary }`（如 `"14 passed, 0 failed"` 或 `"N/A (read-only)"`） |
| `blockers` | `string[]` | 条件 | `<= 400` 字符 | 缺失依赖、需联网/外部服务或权限缺口（对应 `BLOCKER: <CATEGORY>: <reason>`） |
| `escalation` | `string \| null` | 条件 | ~40B | 若触发 2 轮止损或不可解冲突，置为 `"ESCALATE_TO_MASTER"` |
| `artifactOrLogRef` | `string \| null` | 条件 | ~160B | Codex 为 `$PLUGIN_DATA/runs/<jobId>.log`；Gemini 为原生会话链接或落盘笔记路径 |

> [!TIP]
> **为什么是 `<= 3.5KB`（3,500 字符）**：单次回执控制在 ~600~1,000 tokens 内，即使主控一轮并发收回 2 个 Codex + 2 个 Gemini 子代理的结果，总增量也仅 ~2.5k~4k tokens，不会挤占主控工作记忆，也不会导致主控被迫提前压缩上下文而丢失全局计划缓存。

### 5.2 标准回执示例（双家族同构）

* **Codex 子代理回执（MCP JSON 返还，由 `summarizer.mjs` 保证 `<= 3500 chars`）**：
  ```json
  {
    "family": "codex",
    "workerId": "job_9f2a (thread: thr_01x)",
    "status": "succeeded",
    "summary": "在隔离 Worktree 中实现了增量同步队列与重试退避策略，并通过离线单测。",
    "filesChanged": ["src/queue/sync-queue.ts", "src/queue/sync-queue.test.ts"],
    "diffStat": "2 files changed, 184 insertions(+), 12 deletions(-)",
    "verification": { "command": "npm test -- sync-queue", "passed": true, "summary": "12 passed" },
    "blockers": [],
    "escalation": null,
    "artifactOrLogRef": "$PLUGIN_DATA/runs/job_9f2a.log"
  }
  ```
* **Gemini 原生子代理回执（结构化 Markdown / JSON 收口，受契约限制 `<= 3500 chars`）**：
  ```json
  {
    "family": "gemini",
    "workerId": "neon-ui (conv: sub_4c81)",
    "status": "succeeded",
    "summary": "完成右侧队列状态卡片与空态样式实现，严格复用宿主 CSS 变量且无额外依赖。",
    "filesChanged": ["src/ui/QueuePanel.tsx", "src/ui/queue-panel.css"],
    "diffStat": "新增 QueuePanel 组件（96 行）与样式（48 行），绑定 /api/queue/status 契约。",
    "verification": { "command": "npm run typecheck", "passed": true, "summary": "0 errors" },
    "blockers": [],
    "escalation": null,
    "artifactOrLogRef": null
  }
  ```

---

## 6. 双订阅额度配速与熔断协同（Dual-Quota Pacing）

`/codex` 异构架构同时消费两条独立订阅额度：**ChatGPT Plus（Codex CLI）** 与 **Gemini AI Pro（AGY Master + Gemini 原生子代理）**。双额度配速的目标是**“让重资产算力用在刀刃上，一侧限流时另一侧平滑兜底”**。

### 6.1 双额度池特征与分流策略

| 额度池 | 驱动角色 | 消耗特征 | 遥测 / 感知手段 | 节流与省额度策略 |
| :--- | :--- | :--- | :--- | :--- |
| **ChatGPT Plus 额度** | Codex 离线子代理（Sol 6.2） | 5 小时滚动窗口 + 7 天周窗口；长链条思考（`high`）与高频多轮修补消耗极快 | `app-server` 返回的 `rate_limits`（`used_percent`, `resets_at`）+ 本地 `metrics.jsonl` + `circuit-state.json` 429 冷却态 | 默认 `effort="medium"`，简单机械重构降 `low`；强制 2 轮止损（`ESCALATE_TO_MASTER`）；`no_op_refusal` 最多轻推 1 次；同进程局部并发上限 `CODEX_LOCAL_CONCURRENCY=2` |
| **Gemini AI Pro 额度** | Master 主控 + Gemini 原生子代理 | Master 长对话每轮重放前缀；大型探索/前端子代理若全部上高阶模型（Pro/Neon）会加速消耗 | Master 自感知上下文增长与响应延迟 + 子代理模型分层选择 | 1) 主控只读 `<= 3.5KB` 回执；2) 只读代码调研强制下放轻量 Gemini（Flash / Flash-Lite）；3) 重后端/单测自愈尽量卸载给 Codex，避免 Master 自己陷入多轮试错 |

### 6.2 跨家族降级与熔断矩阵

| 异常 / 压力信号 | 触发条件 | 自动响应与跨家族切换动作 |
| :--- | :--- | :--- |
| **Codex 429 / 冷却熔断** | `rate_limits` 逼近阈值或 CLI 返回 429，`circuit-state.json` 进入 `COOLDOWN`（默认 `1200s`） | 立即暂停向 `codex-bridge` 派发新任务；对紧急剩余任务，主控改为调用 **Gemini Pro 原生子代理** 或由 Master 接管完成（UI 侧栏仅显示冷却倒计时与 `[Reset]`） |
| **Codex `no_op_refusal` / 2 轮止损** | 写任务 diff 为 0 经 1 次同线程轻推仍无效，或连续 2 轮未过 `verifyCommand` 触发 `ESCALATE_TO_MASTER` | 禁止继续往 Codex 砸额度乒乓；由 Master 直接介入排查（常见原因：缺少外部依赖、需联网查文档或隐性接口歧义），必要时转交 Gemini 原生子代理补齐 |
| **Gemini AI Pro 高负载 / 上下文膨胀** | 面临大规模多模块后端改动或连续单测修复，Master 轮次开始变慢 | 主控立即停止亲自逐行改后端，将整块模块打包为封闭契约 `codex_dispatch` 给 Codex（`effort="medium"`），并把前期读盘调研交给轻量 Flash 子代理，主控自身保持瘦身 |
| **Gemini 子代理超时或质量不足** | 轻量 Flash 子代理无法定位深层 Bug，或前端子代理陷入复杂状态机逻辑 | 调研失败时直接升级一次模型档位（Flash → Pro/Neon）或定点读行；若涉及纯算法/状态机 Bug，抽离为独立文件契约转派 Codex 处理 |

---

## 7. 跨双家族的 Prompt Cache 保护机制

前缀缓存（Prompt Cache）命中率是决定 `/codex` 响应速度与额度耐久度的核心隐性指标。在单模型+单 Codex 的基础上引入 Gemini 原生子代理后，必须建立**三端联合的缓存保护纪律**：

### 7.1 三端缓存保护矩阵

| 保护对象 | 缓存失效的典型元凶 | `/codex` 异构架构的防护设计 |
| :--- | :--- | :--- |
| **1. Master 主控端**（Gemini AI Pro 前缀缓存） | 1. 常驻 Rules 随插件启停变动<br>2. 工具列表动态增减<br>3. 子代理把几万字日志/源码直接回传主控<br>4. 轮询工具（`sleep`/反复查状态）产生大量无意义对话轮次 | 1. **零常驻 Rules**（无 `rules/AGENTS.md`），仅在 `/codex` 激活后按需加载静态 `SKILL.md`<br>2. `codex-bridge` 仅注册 5 个静态模型侧工具；`app_*` 工具声明 `visibility: ["app"]` 对主模型完全不可见<br>3. **双端回执统一 `<= 3.5KB`**<br>4. Gemini 子代理用 AGY 原生响应式唤醒（**0 轮询轮次**）；Codex 用 `<= 45s` 有界等待与 `~150B` 心跳 |
| **2. Codex 离线端**（OpenAI Prompt Cache `cached_input_tokens`） | 1. 每次派活拼装不同格式的系统提示词<br>2. 无关任务复用同一线程导致历史污染<br>3. 超过长上下文或跨模型复用报错 | 1. **字节级恒定反防御前缀**：注入 Codex 的系统前缀在代码层冻结，严禁夹带时间戳或动态变量<br>2. **`workspaceHash + scopeKey` 精准命中 `threadId`**：同一子模块多轮迭代复用同线程，吃满 70%~85%+ 前缀缓存；达 **6 轮**或**空闲 30 分钟**自动轮转并附 `<= 10` 行交接卡<br>3. UI 切换模型时自动执行跨模型无损轮转，不破坏旧缓存统计 |
| **3. Gemini 原生子代理端**（AGY 子代理对话前缀缓存） | 1. 同一个前端/调研子模块每次都重开冷启动 `invoke_subagent` 并重复塞入大段背景<br>2. 反过来，把完全无关的模块全塞进同一个长寿子代理里 | 1. **同域迭代走 `send_message` 续跑**：主控对已创建的专精角色（如 `neon-ui`），在同一前端模块的多轮微调中通过 `send_message` 延续其原有 `conversationId`，直接命中子代理自身前缀缓存<br>2. **一次性只读调研即用即抛**：跨任务/无关目录调研每次独立轻启动，不污染长寿前端子代理上下文<br>3. **静态 `agents/<role>.md` 角色前缀**：高频角色沉淀至插件 `agents/` 目录，保持系统前缀恒定 |

### 7.2 缓存与上下文边界数据流（Mermaid）

```mermaid
flowchart LR
    subgraph L1["L1: 子代理私有上下文 (30k~150k tokens · 各自命中前缀缓存)"]
        C_CTX["Codex threadId 上下文\n恒定反防御前缀 + scopeKey 复用\n(6 轮 / 30m 轮转)"]
        G_CTX["Gemini Subagent 上下文\n静态 role 前缀 + 同模块 send_message 续跑\n(一次性调研独立即抛)"]
    end

    subgraph L2["L2: 原始产物旁路落盘 (0 主控 Token 占用)"]
        C_LOG["$PLUGIN_DATA/runs/<jobId>.log\n全量 JSON-RPC 事件流与终端输出"]
        G_ART["AGY 原生子代理对话记录 / 临时调研笔记\n(仅按需点开或定行读取)"]
    end

    subgraph L3["L3: Master 主控收敛层 (<=3.5KB 统一回执)"]
        RCPT["Unified Execution Receipt\n(<=3,500 chars · ~600-1,000 tokens)"]
        M_CACHE["Master 高命中率前缀缓存\n0 常驻 Rules + 5 静态 MCP 工具 + 0 轮询回合"]
    end

    C_CTX -->|"原始流落盘"| C_LOG
    C_LOG -->|"summarizer.mjs 截断摘要"| RCPT
    G_CTX -->|"细节留存子会话"| G_ART
    G_ART -->|"契约约束 <=3.5KB 总结"| RCPT
    RCPT -->|"仅增量小回执注入"| M_CACHE
```

---

## 8. 与 v4.1 蓝图及插件目录的增量落点

在不破坏 v4.1 蓝图“平时 0 干扰、单文件 MCP App 侧栏、严格离线沙箱、无守护进程状态文件”四大基石的前提下，引入异构子代理协同仅需以下 4 处精准增量：

| 插件构件 | v4.1 原状 | 异构子代理扩展落点 |
| :--- | :--- | :--- |
| **`plugin.json`** | 描述为单核+Codex 双核模式 | 更新描述以覆盖异构编排定位（保持 `"name": "codex-orchestrator"`） |
| **`skills/codex/SKILL.md`** | 仅约定 Master 与 `codex_*` 二分路由 | 升级为**三向路由契约**（Master 直办 vs Gemini 原生子代理 vs Codex 离线子代理）、写集互斥不变量检查、`<= 3.5KB` 统一回执指令及双额度降级律 |
| **`agents/`（可选静态定义）** | 无此目录 | 可选新增 1~2 个轻量静态子代理定义（如只读调研角色、前端 UI 专精角色），显式声明**禁止调用 `codex_*`** 与 `<= 3.5KB` 输出规范；亦支持主控按项目需要用 `define_subagent` 动态创建 |
| **`bridge/hooks/pre-guard.mjs`** | 拦截未解锁会话的 `codex_*` 工具 | 保持会话锁精确绑定主控 `conversationId`：既保证未激活 `/codex` 会话被拦截，也天然阻止由主控派出的 Gemini 子代理（拥有独立子 `conversationId`）越权调用 `codex_*` |

### 关键收益总结

1. **体验不降级**：Gemini 原生子代理自动享受 AGY 原生 `await subagent` 状态卡片、流式可见性与响应式唤醒；Codex 任务通过 `update_focus`/`update_steps` 与 MCP App `aux_pane` 提供确定性进度与日志直达。
2. **职责真互补**：前端/UI/CSS/架构调研交给最擅长的 Gemini（Neon / Flash），重后端/算法/机械重构/离线单测交给离线 Codex（Sol 6.2），告别“用离线沙箱硬写前端”或“让主控亲自淹没在只读探索里”。
3. **成本与缓存双优**：两份订阅各自用在边际收益最高的环节，且通过 `<= 3.5KB` 统一回执、写集互斥与单跳不套娃约束，守住主控、Codex 与 Gemini 三端的 Prompt Cache 高命中率。
