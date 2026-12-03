# Antigravity × Codex (Sol 6.2) 第三独立工作模式 `/codex` 架构蓝图（v4.1 · 含原生侧栏 UI）

> [!IMPORTANT]
> 本方案为**纯设计蓝图（暂未对任何本机环境做修改）**，面向 **Windows / WSL / Linux / macOS** 全平台一致运行。
> 本方案定位为 Antigravity 生态中与原生 **Orchestrator**、**`/swarm`** 并列的**第三独立工作模式（`/codex`）**：
> * **平时 0 干扰、0 常驻规则 Token**：彻底移除 `rules/AGENTS.md`，未手动输入 `/codex` 时由 Hook 物理拦截，绝不与原生 Orchestrator 或 `/swarm` 发生双层编排、额度踩踏或缓存污染。
> * **原生极简侧栏操作面板**：基于 AGY 原生 **MCP Apps（SEP-1865）** 仅挂载会话右侧边栏 `aux_pane` 入口，继承 AGY 宿主设计变量与深浅色主题，所有 UI 数据交互使用 `visibility: ["app"]` 隐藏工具，对主模型 **0 上下文占用**。
> * **单模型主控无关**：仅在 AGY 单模型模式（如 **Gemini 4 Neon / Carbon / Claude Opus** 等）下输入 `/codex` 激活，完全复用 **Gemini AI Pro** 与 **ChatGPT Plus（官方 `@openai/codex` OAuth）** 双订阅，零额外 API Key，全程无需打开 Codex 客户端。

---

## 1. 三足鼎立定位与决策基线（v4.1）

### Antigravity 三大独立工作模式对比（互不交叉、各司其职）

| 工作模式 | 激活方式 | 底层模型与额度 | 最佳适用场景 | 与 `/codex` 插件的关系 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 原生 Orchestrator** | UI 切至 Orchestrator 模式 | AGY 原生 Planner + Executor（Gemini AI Pro） | 快速日常探索、前端/UI 交互迭代、轻中度开发 | **物理隔离**：插件 0 规则注入，Hook 拒绝触发 Codex 派活 |
| **2. 原生 `/swarm`** | 手动输入 `/swarm` | AGY 原生 Coordinator + 多 Worker（Gemini AI Pro） | 超大规模 3+ 角色并行重构、多视角审计 | **物理隔离**：插件 0 规则注入，Worker 不可调 Codex，零留言板广播污染 |
| **3. 第三模式：`/codex`** | **单模型（Neon / Carbon / Opus）下手动输入 `/codex`** | AGY 单模型主控（Pro）+ 离线 Codex（Plus） | **重后端、多文件实现、算法、单测自愈、高强度省 AGY 额度** | **唯一激活态**：1 跳直连、双端最高 Prompt Cache、零长链损耗 |

### 已锁定的 9 项核心设计决策

| 决策维度 | 最终选型（v4.1） | 解决的核心诉求 |
| :--- | :--- | :--- |
| **1. 模式定位与触发** | **独立第三模式 `/codex`（零常驻 Rules）**：删除 `rules/AGENTS.md`，全部 SOP 收进按需加载的 `skills/codex/SKILL.md`；仅在单模型对话中手动输入 `/codex` 激活 | 普通对话 / Orchestrator / `/swarm` 下 **0 规则 Token 开销**、零链式损耗、零误触 |
| **2. 会话级激活锁与门禁** | **会话级锁 + Hook 物理硬拦截**：`PreInvocation` 识别 `/codex` 为该 `conversationId` 写入激活锁（`/codex-off` 随时关闭）；检测到 Orchestrator 或 `/swarm` 时拒绝激活；未激活会话调用模型侧 `codex_*` 工具由 `PreToolUse` 直接 `deny` | 一次输入全会话顺滑开发，物理杜绝 `/swarm` Worker 或其他模式误调 Codex |
| **3. 插件原生 UI 操作栏** | **AGY 原生 MCP App（仅右侧边栏 `aux_pane` 入口）**：单文件自包含 HTML 绑定宿主 CSS 变量；提供未登录 OAuth 登录、模型自动探测与选择、思考档位、5h/7d 额度、缓存命中率、活跃任务/Worktree、线程池 Reset 与最近 5 条日志原生直达；后台工具声明 `visibility: ["app"]` | 原生高一致极简体验、零多余全局按钮、零端口、对主模型 **0 Token 增量** |
| **4. 打包与跨平台形态** | **自包含标准 AGY 原生插件 Git 仓库**（纯 ESM Node.js，仅依赖 `@modelcontextprotocol/sdk`、`@modelcontextprotocol/ext-apps`、`zod`）；零端口、零后台守护，Win / WSL / Linux / macOS 架构 100% 一致（差异收敛于 ~30 行 `platform.mjs`） | 全平台零折腾复用、无防火墙/端口/WSL 耦合，且兼容其他 MCP + Skills 客户端 |
| **5. 本机多会话状态管理** | **零守护进程原子文件存储**（位于本机 `$PLUGIN_DATA`）：维护 `config.json`、`sessions/<conversationId>.json`、`active-jobs/<conversationId>.json`、`circuit-state.json`、`threads.json`、`metrics.jsonl` | 同 OS 多窗口共享配置、429 冷却态与 `scopeKey` 缓存；不同会话激活锁与 `Stop` Hook 绝对隔离 |
| **6. 沙箱与合规安全边界** | 官方 `@openai/codex` + 官方 `codex login` OAuth PKCE；**严格离线代码沙箱**（`workspace-write` 离线、零联网、不装包、不 `git commit/push`）；缺依赖/需外部服务时立即返回 1 行 `BLOCKER` 交由主控在 AGY 权限下处理后同线程续跑 | 100% 合规零封号风险、零弹窗卡死、绝对可控 |
| **7. 工作区隔离与回合** | **无损快照 + 审阅后安全回合**：非隔离用 `git stash create` 留底；并行/高危切 `git worktree`（自动带入未提交基线补丁 + 标准 `junction`/`symlink` 依赖复用）；完工先交主控审阅摘要，再 `git apply --3way` 安全合入并清理 | 兼容脏工作区与非 Git 目录、零重复装依赖、绝不静默覆盖代码 |
| **8. CLI 驱动与防超时** | **双驱动抽象**（主驱动常驻 `codex app-server` 零冷启动与精准中断，异常自动回退官方 `codex exec --json` + `resume`）+ **≤ 45s 等待上限**（超 45s 自动无缝升异步，轮询仅返 ~150B 心跳） | 1 跳低延迟、抗上游 CLI 升级变动、杜绝 MCP 60s 调用超时 |
| **9. 驯服 Sol 6.2 与止损** | 恒定反防御前缀 + 闭环契约 + 默认 `medium` 档位 + **`no_op_refusal` 拦截**（最多同线程轻推 1 次）+ **单任务 2 轮止损（`ESCALATE_TO_MASTER`）** + `scopeKey` 6 轮/30m 轮转 + 回执 ≤ 3.5KB | 根治保守拒写与乒乓烧额度，双端高缓存、父级上下文零污染 |

---

### `/codex` 第三模式与原生侧栏 UI 整体架构图

```mermaid
flowchart LR
    U["用户（单模型对话输入 /codex · 右侧栏打开 Codex 面板）"]

    subgraph AGY["Antigravity 单模型控制面（Neon / Carbon / Opus · Gemini AI Pro）"]
        M["单模型总指挥\n(澄清 / 拆单 / 前端与小改 / 验收交付)"]
        SK["skills/codex/SKILL.md\n(仅 /codex 激活时按需加载，平时 0 常驻 Rules)"]
        UI["右侧边栏 MCP App (aux_pane)\n(ui://codex/console.html · 继承宿主主题变量)"]
        HG["Lifecycle Hooks (hooks.json)\nPreInvocation: /codex 锁 & 排斥 Orchestrator/Swarm\nPreToolUse: 未解锁物理 deny 模型侧工具\nStop: 按 conversationId 防忘收尾"]
        M -.->|"激活后加载"| SK
        M -.-> HG
    end

    subgraph PROXY["跨平台 Node.js Stdio MCP Proxy（零端口 · 零后台守护）"]
        MCP["MCP Stdio Server\n模型侧: 5 个极简工具\nUI 侧: visibility=['app'] 隐藏工具"]
        ST["Atomic State Store ($PLUGIN_DATA)\n(config / sessions / active-jobs / threads / circuit / metrics)"]
        GP["Guard Policy\n(恒定反防御前缀 / no_op_refusal / 2轮止损)"]
        WT["Worktree Manager\n(git stash create / 3way merge / platform.mjs)"]
        SUM["Log Offloader & Summarizer\n(全量日志落盘 / <=3.5KB 回执 / ~150B 心跳)"]
        MCP --> ST
        MCP --> GP
        MCP --> WT
        SUM --> MCP
    end

    subgraph CODEX["本机官方 @openai/codex CLI（ChatGPT Plus OAuth）"]
        DRV["CodexDriver 双驱动\n主: app-server (常驻)\n备: exec --json + resume"]
        FS["本机原生工作区 / 临时 Worktree\n(离线 workspace-write / read-only)"]
        DRV <--> FS
    end

    U <-->|"1 跳纯净会话"| M
    U <-->|"侧栏直控（不占主模型 Token）"| UI
    UI <-->|"postMessage -> app_* tools"| MCP
    M <-->|"Stdio MCP\n(入参契约 / 回执 <=3.5KB)"| MCP
    GP <-->|"stdin JSON-RPC / 进程管道"| DRV
    DRV -->|"原始事件流 / 遥测数据"| SUM
    SUM -->|"归档完整日志与指标"| ST
```

---

## 2. `/codex` 会话生命周期与 1 跳交接时序

```mermaid
sequenceDiagram
    actor User as 用户
    participant Gate as Hooks (PreInvocation / PreToolUse)
    participant Master as 单模型主控 (Neon / Carbon / Opus)
    participant Proxy as 跨平台 Stdio MCP Proxy
    participant Codex as 本机官方 Codex CLI (Sol 6.2)

    User->>Gate: 1. 输入 "/codex 帮我实现增量同步队列与前端面板"
    Gate->>Gate: 校验非 /swarm 且非 Orchestrator -> 写入 sessions/<convId>.json (enabled=true)
    Gate-->>Master: 注入 1 行激活提示（加载 skills/codex/SKILL.md）
    Master->>Master: 2. 读 SKILL.md + 轻量扫描关键目录/接口
    Master-->>User: 3-4. 输出极简执行单（边界、分工、验收命令；小改动跳过）
    User->>Master: 5. 一键拍板开工（后续多轮无需重复输 /codex）

    par 步骤 6a: 后台重活（后端 / 算法 / 多文件）
        Master->>Gate: 调用 codex_dispatch(scopeKey, contract, effort="medium", isolated=true)
        Gate->>Gate: 放行校验（会话已解锁 + 路径在 workspacePaths 内）
        Gate->>Proxy: 透传调用（自动读取侧栏 UI 选定的模型与默认档位）
        Proxy->>Proxy: 查本机熔断态与软租约 -> git stash create / 建 Worktree -> 命中 threadId
        Proxy-->>Master: <100ms 返回 { jobId, threadId, worktree }
        Proxy->>Codex: 注入恒定反防御前缀 + 闭环契约（严格离线沙箱）
        Codex->>Codex: 原生读盘 -> 改代码 -> 跑离线单测（细节全落盘）
        Proxy->>Proxy: diff 校验（拦截 no_op_refusal）/ 归档日志 / 记录遥测
    and 步骤 6b: 主控并行（前端 / 文案 / 胶水代码）
        Master->>Master: 在主工作区同步编写前端界面与交互
    end

    Master->>Proxy: codex_collect(jobId, waitSec=40)
    alt 40s 内未完工
        Proxy-->>Master: 返回 ~150B 心跳 { status:"running", phase, elapsedSec }
    else 已完工
        Proxy-->>Master: 返回 <=3.5KB Execution Receipt（变更统计 + 测试结论 + logPath）
    end

    Master->>Master: 7a. 主审 diff 摘要（仅按需读关键变更行）
    opt isolated=true 且审阅通过
        Master->>Proxy: codex_manage(action="merge_worktree", jobId=...)
        Proxy->>Proxy: git apply --3way 安全回合 + 清理 Worktree（冲突则保留现场）
    end
    opt 高风险 / 核心架构（按需 <=1~2 轮）
        Master->>Proxy: codex_review(targetDiff, criteria, effort="high")
        Proxy->>Codex: 只读沙箱交叉终审（read-only）
        Proxy-->>Master: 返回分级问题清单（Blocker / Suggestion）
    end

    Master-->>User: 8. 用人话汇报交付成果与验收方式
    opt 同一对话退回纯单模型模式
        User->>Gate: 输入 "/codex-off" -> 关闭本会话激活锁
    end
```

---

## 3. 核心工程机制详解

### 3.1 零常驻开销 + Hook 物理激活门禁（与 Orchestrator / `/swarm` 彻底隔离）

1. **彻底移除 `rules/AGENTS.md`**：
   * 普通对话、原生 Orchestrator、`/swarm` 下常驻规则占用为 **0 tokens**；仅保留 ~40 tokens 的 Skill 描述与延迟加载的 5 个模型侧 MCP 工具名（~30 tokens），永久静态、100% 命中前缀缓存。
2. **`PreInvocation` 激活与互斥校验（`session-gate.mjs`）**：
   * 仅当 `lastUserInput` 包含 `/codex` 或 `/codex-off` 时执行逻辑，其余所有对话 `< 10ms` 空返回 `{}`。
   * 识别 `/codex` 时校验排斥 `/swarm`（检测 `transcriptPath`）与排斥原生 Orchestrator 模式（检测 `modelName`）；通过后原子写入 `$PLUGIN_DATA/sessions/<conversationId>.json` 并注入 1 行 `systemMessage` 提示主控读取 `skills/codex/SKILL.md`。
   * 识别 `/codex-off` 时立即关闭本会话激活锁。
3. **`PreToolUse` 物理硬拦截（`pre-guard.mjs`）**：
   * Matcher 兼容 `call_mcp_tool|.*codex_.*`；识别服务名 `codex-bridge` 与插件命名空间 `codex-orchestrator_codex-bridge`，非本插件工具 `< 5ms` 放行。
   * **UI 侧工具不受 `/codex` 锁限制**：UI 面板工具（`codex_ui_open` 及 `visibility: ["app"]` 工具）随时可被用户从侧栏打开，方便在未启动 `/codex` 前先登录、看额度、选模型。
   * **模型侧 5 工具严格物理拦截**：`codex_run`、`codex_dispatch`、`codex_collect`、`codex_review`、`codex_manage` 必须检查 `$PLUGIN_DATA/sessions/<conversationId>.json` 已解锁且路径位于 `workspacePaths` 内，未解锁一律直接返回 `{"decision": "deny"}`。
4. **`Stop` Hook 快速短路（`stop-check.mjs`）**：
   * 未激活会话 `< 5ms` 空退出；已激活会话仅当 `terminationReason === "NO_TOOL_CALL"`、`continuationActive === false` 且 `$PLUGIN_DATA/active-jobs/<conversationId>.json` 存在未回收后台任务时才返回 `{"decision": "continue"}`。

---

### 3.2 合法、安全与跨平台零摩擦

* **唯一官方鉴权链路**：各系统（Win / WSL / Linux / macOS）通过官方 `npm i -g @openai/codex` 安装，支持在终端执行 `codex login` 或直接在 AGY 右侧栏 UI 点击 **`Sign in with ChatGPT`** 触发官方 OAuth2 PKCE；Proxy **绝不**触碰 `auth.json`、**绝不**抓取网页 Cookie、**绝不**经由第三方反代。
* **严格离线代码沙箱**：执行任务锁定离线 `workspace-write` + `approval_policy=never`（零联网、不装包、不 `git commit/push`）；缺依赖或需外部服务/Docker 时立即返回 1 行 `BLOCKER: <CATEGORY>: <reason>` 交由主控处理后同线程续跑；审阅任务锁定 `sandbox=read-only`。
* **极简跨平台层（`platform.mjs`，~30 行）**：仅封装 `win32` vs `POSIX` 的安全子进程拉起（所有输入一律走 stdin JSON-RPC）与 `fs.symlinkSync(..., isWin ? 'junction' : 'dir')` 依赖复用（Python `.venv` 通过注入 `PATH` 复用）。
* **跨系统并行约定**：Win / WSL / Linux / macOS 各自独立运行，零端口零守护；唯一约定是不在同一时刻跨 OS 挂载盘并发修改同一个 Git 仓库。

---

### 3.3 驯服 Sol 6.2、隔离回合、双驱动与上下文压缩

* **反防御与硬止损**：
  * 字节级恒定的无头执行前缀 + 闭环任务契约（`objective` / `targetFiles` / `interfaceContract` / `nonGoals` / `verifyCommand`）+ 默认 `medium` 档位（可通过侧栏 UI 或口头覆写）。
  * **`no_op_refusal` 假成功拦截**：写任务若 diff 为 0 且无 `BLOCKER:` 前缀，自动同线程强推最多 1 次；仍未落盘直接返回 `status: "no_op_refusal"`。
  * **单任务 2 轮止损**：首轮实现 + 最多 1 轮主控修补；仍未通过 `verifyCommand` 即返回 `escalation: "ESCALATE_TO_MASTER"`。
* **无损快照 + 审阅后安全回合**：
  * `isolated=false` 用 `git stash create` 生成无副作用基线（非 Git 目录备份 `targetFiles`）。
  * `isolated=true` 在 `$PLUGIN_DATA/worktrees/<jobId>` 建临时 `git worktree`（自动带入未提交基线补丁 + 依赖复用），完工先出摘要供主控审阅，确认后执行 `git apply --3way` 安全合入并清理（冲突保留现场）。
* **`CodexDriver` 双驱动 + ≤ 45s 等待封顶**：
  * 主驱动常驻 `codex app-server`（零冷启动、毫秒级 `turn/interrupt`、完整 `token_count` / `rate_limits` / `model/list` 遥测）；协议不兼容时自动回退官方 `codex exec --json` + `resume`。
  * `codex_run` 同步上限 **45 秒**（超时原地无缝升异步）；`codex_collect` 单次等待上限 **45 秒**（未完工仅返 **~150B** 心跳）。
* **三层上下文压缩与双端缓存**：
  * L1 执行细节（30k~150k tokens）留存子进程 → L2 全量日志落盘 `$PLUGIN_DATA/runs/<jobId>.log` → L3 回执硬上限 **≤ 3,500 字符（~600~1,000 tokens）**。
  * Codex 侧按 `workspaceHash + scopeKey` 复用 `threadId`（达 **6 轮** 或 **空闲 30 分钟** 自动轮转并附 ≤ 10 行交接卡）。

---

## 4. Antigravity 原生插件 UI 操作栏设计（MCP App · `aux_pane`）

### 4.1 挂载形态与视觉一致性规范

* **单一原生入口**：仅通过 AGY MCP Apps 规范声明 **`aux_pane` 单一入口**（从会话界面右侧侧边栏的 Plugin / `+` 菜单点击进入），**不注册**左侧主导航 `global` 入口，不在对话流里渲染冗余内嵌卡片。
  ```json
  {
    "ui": { "resourceUri": "ui://codex/console.html" },
    "com.google.antigravity/ui": {
      "entrypoints": [
        { "type": "aux_pane", "title": "Codex" }
      ]
    }
  }
  ```
* **宿主原生视觉融合**：
  * 使用 `@modelcontextprotocol/ext-apps` 官方 SDK 打包为单文件 HTML（零外链，100% 符合 AGY 默认 `default-src 'none'` CSP），资源声明 `prefersBorder: false`。
  * 启动及 `onhostcontextchanged` 实时调用 `applyDocumentTheme` 与 `applyHostStyleVariables`，严格使用 AGY 宿主 Token：`--color-background-{primary,secondary,tertiary}`、`--color-text-{primary,secondary,tertiary,success,warning,danger}`、`--color-border-{primary,secondary}`、`--font-sans`。
  * **极简视觉红线**：**禁止使用装饰性 Emoji**、**禁止在标题下堆砌功能解释副标签**；只用 6px 语义状态点、等宽对齐数字（`font-variant-numeric: tabular-nums`）、1px 细分割线与克制留白呈现与 AGY 原生侧栏一致的工业质感。

### 4.2 窄幅右侧边栏信息架构（线框草图）

#### A. 正常已登录态（空闲时自动折叠 Active/Worktree 区，总高度极紧凑）

```text
┌─────────────────────────────────────────────┐
│ ● Ready   app-server                    [↻] │  ← 状态条（仅 Cooldown/Error 时才显 Reset 按钮）
├─────────────────────────────────────────────┤
│ Model                                       │
│ [ gpt-5.x-codex (sol-6.2)               ▾ ] │  ← 自动探测可用模型；切换下次派活生效并安全轮转旧线程
│ Effort                                      │
│ [  Auto  |  Low  | (Med) |  High  ]         │  ← 分段选择器，立即持久化至 $PLUGIN_DATA/config.json
├─────────────────────────────────────────────┤
│ Quota                                       │
│ 5h       ████████░░░░░░░░░░   34% · 2h 14m  │  ← 优先读官方 CLI rate_limits；缺失时显本地滚动统计
│ Weekly   █████░░░░░░░░░░░░░   21% · 4d 09h  │
├─────────────────────────────────────────────┤
│ Prompt Cache                                │
│ Session  84.2%        7d Avg  79.6%         │  ← 精确 cached_input / total_input + 迷你 7d 柱状条
│ ▅▆▇▇█▇█                                     │
├─────────────────────────────────────────────┤
│ Active                                      │  ← 条件区：无运行中任务与待清理 Worktree 时整体隐藏
│ ● backend-sync · verifying · 24s   [Cancel] │
│ ⎇ backend-sync · 3 files    [Log] [Discard] │  ← [Log] 调 toggle-aux-pane 用原生 fileView 打开
├─────────────────────────────────────────────┤
│ Threads                                     │
│ backend-auth      3/6   86%         [Reset] │  ← 一键重置卡住或污染的 scopeKey 线程
│ api-refactor      1/6   71%         [Reset] │
├─────────────────────────────────────────────┤
│ Recent                                      │  ← 最近 5 条执行，整行点击用原生 fileView 直达 .log
│ ● backend-auth    28s   86%          2m ago │
│ ● db-migration    41s   79%         18m ago │
│ ○ api-tests       19s   64%          1h ago │
└─────────────────────────────────────────────┘
```

#### B. 未登录 / 凭证过期空态（自动收起下方空白指标区）

```text
┌─────────────────────────────────────────────┐
│ ○ Auth Required                         [↻] │
├─────────────────────────────────────────────┤
│                                             │
│   Codex CLI is not signed in.               │
│                                             │
│         [ Sign in with ChatGPT ]            │  ← 调官方 codex login (OAuth2 PKCE) + app.openLink
│                                             │
│   (Headless/WSL 场景按需显示官方设备码)      │
└─────────────────────────────────────────────┘
```

### 4.3 数据真实性、交互契约与刷新策略

1. **可用模型自动探测与切换规则**：
   * 优先通过常驻 `app-server` 的官方 `model/list`（结合 `~/.codex/config.toml` 当前默认模型）拉取当前 Plus 账号实际可用的力工模型清单，不硬编码死列表。
   * 切换模型或思考档位时**立即写入 `$PLUGIN_DATA/config.json`**（因 AGY 销毁 iframe 时不发 teardown 通知，必须即改即存）；**不打断运行中任务**；下一次派活立即采用新模型，若命中由旧模型创建的 `scopeKey` 线程，Proxy 自动执行**跨模型无损轮转**（附 ≤ 10 行状态交接卡新建 `threadId`，避免跨模型复用报错）。
2. **额度与缓存命中率的数据源诚信**：
   * **Prompt Cache 命中率**：直接由官方 CLI 返回的 `cached_input_tokens / input_tokens` 精确计算（当前会话 + 7 天聚合）。
   * **5h / 周额度用量**：优先读取官方 Codex CLI 遥测返回的 `rate_limits`（含 `used_percent` 与 `resets_at`）；若当前 CLI 版本未输出官方窗口占比，界面**绝不伪造百分比**，透明回退为本机滚动 `5h / 7d` 调用次数与 Token 用量（并清晰标注 `Local`）。
3. **官方一键 OAuth 登录**：
   * 点击 `Sign in with ChatGPT` 调用 `app_auth_login` → Proxy 拉起本机官方 `codex login` → 若输出授权 URL 则通过 AGY 原生 `app.openLink({ url })` 唤起系统浏览器完成标准 OAuth2 PKCE（无桌面环境则展示设备码与链接）→ 鉴权完成后自动刷新并拉取模型列表与额度。
4. **自适应零空转刷新**：
   * 侧栏空闲（无 `Running` 任务）时 **0 后台定时轮询**，仅在面板打开、执行操作或点击 `[↻]` 时调用一次 `app_get_state`。
   * 仅当存在 `Running` 任务时，开启 **3 秒轻量轮询**更新阶段与耗时，任务全部结束立即停表。
5. **App-Only 隐藏工具集（`visibility: ["app"]`，对主模型 0 Token 占用）**：
   * `codex_ui_open`（绑定 `ui://codex/console.html` 与 `aux_pane` 入口，接受空入参 `{}`）
   * `app_get_state`（返回登录态、驱动、可用模型、当前配置、5h/7d 额度、缓存命中率、活跃任务、待清理 Worktree、活跃 Threads 与最近 5 条记录）
   * `app_set_preferences`（持久化模型与默认思考档位）
   * `app_auth_login`（触发官方 `codex login` 流程并返回状态/链接/设备码）
   * `app_control`（`cancel_job` / `reset_thread` / `discard_worktree` / `clear_cooldown` / `refresh_models`）
   * **原生文件直达**：点击 `[Log]` 或 `Recent` 任意一行，调用 AGY 扩展请求 `com.google.antigravity/toggle-aux-pane`（`{ tabType: "fileView", uri: "file:///..." }`），直接以原生只读文件页签打开对应完整日志（并兼容 `-32601` 优雅降级）。

---

## 5. 自包含标准 AGY 原生插件目录与配置蓝图（v4.1）

```text
~/.gemini/config/plugins/codex-orchestrator/   # Win: %USERPROFILE%\.gemini\config\plugins\codex-orchestrator\
├── plugin.json                     # AGY 原生插件清单（支持一键启停）
├── mcp_config.json                 # Stdio 启动跨平台 Proxy（使用 ${PLUGIN_ROOT} / ${PLUGIN_DATA}）
├── hooks.json                      # 必须位于插件根目录（会话激活锁 + 互斥门禁 + 防忘收尾）
├── skills/                         # 无 rules/ 目录！平时 0 常驻规则 Token
│   └── codex/
│       └── SKILL.md                # 仅 /codex 激活后按需加载
└── bridge/                         # 纯 ESM Node.js（>=20，零原生 C++ 依赖）
    ├── package.json                # 依赖 @modelcontextprotocol/sdk + @modelcontextprotocol/ext-apps + zod
    ├── server.mjs                  # MCP 入口（模型侧 5 工具 + UI 侧 app_* 工具 + ui:// 资源）
    ├── ui/
    │   ├── src/                    # 极简前端源码（打包为单文件 HTML，继承 AGY 宿主变量）
    │   └── dist/console.html       # 构建产物：单文件自包含 MCP App（< 200KB）
    ├── platform.mjs                # ~30 行：win32 vs POSIX 进程拉起与目录链接
    ├── state-store.mjs             # $PLUGIN_DATA 原子读写（config / sessions / active-jobs / threads / circuit / metrics）
    ├── driver/
    │   ├── interface.mjs           # 统一 CodexDriver 接口（含 model/list、telemetry 与 login）
    │   ├── app-server-driver.mjs   # 主驱动：常驻官方 codex app-server (JSON-RPC)
    │   └── exec-json-driver.mjs    # 备驱动：官方 codex exec --json + resume
    ├── guard-policy.mjs            # 反防御前缀 + no_op_refusal 检测 + 2 轮止损
    ├── worktree-manager.mjs        # git stash create / Worktree / 依赖链接 / git apply --3way
    ├── summarizer.mjs              # 全量日志落盘 + git diff 摘要 + 3.5KB 截断 + ~150B 心跳
    └── hooks/
        ├── session-gate.mjs        # PreInvocation：处理 /codex & /codex-off 激活锁 + 排斥 Orchestrator/Swarm
        ├── pre-guard.mjs           # PreToolUse：未激活物理 deny 模型侧工具 + 路径边界校验（放行 UI 侧工具）
        ├── post-audit.mjs          # PostToolUse：兼容 call_mcp_tool，记录轻量指标
        └── stop-check.mjs          # Stop：未激活短路；已激活按 conversationId 检查未回收任务
```

### 关键配置草案（v4.1 修正版）

#### 1) `plugin.json`
```json
{
  "name": "codex-orchestrator",
  "description": "Standalone /codex dual-core workflow pairing a single AGY model with offline Codex CLI."
}
```

#### 2) `mcp_config.json`（使用 AGY 原生 `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` 变量）
```json
{
  "mcpServers": {
    "codex-bridge": {
      "command": "node",
      "args": ["${PLUGIN_ROOT}/bridge/server.mjs", "--data-dir=${PLUGIN_DATA}"],
      "env": {
        "CODEX_DEFAULT_EFFORT": "medium",
        "CODEX_DEFAULT_SANDBOX": "workspace-write",
        "CODEX_NETWORK_ACCESS": "false",
        "CODEX_MAX_WAIT_SEC": "45",
        "CODEX_RECEIPT_MAX_CHARS": "3500",
        "CODEX_THREAD_MAX_TURNS": "6",
        "CODEX_TASK_MAX_ROUNDS": "2",
        "CODEX_LOCAL_CONCURRENCY": "2",
        "CODEX_COOLDOWN_SEC": "1200"
      }
    }
  }
}
```

#### 3) `hooks.json`
```json
{
  "codex-orchestrator-guard": {
    "PreInvocation": [
      {
        "type": "command",
        "command": "node bridge/hooks/session-gate.mjs",
        "timeout": 5
      }
    ],
    "PreToolUse": [
      {
        "matcher": "call_mcp_tool|.*codex_.*",
        "hooks": [
          {
            "type": "command",
            "command": "node bridge/hooks/pre-guard.mjs",
            "timeout": 5
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "call_mcp_tool|.*codex_.*",
        "hooks": [
          {
            "type": "command",
            "command": "node bridge/hooks/post-audit.mjs",
            "timeout": 5
          }
        ]
      }
    ],
    "Stop": [
      {
        "type": "command",
        "command": "node bridge/hooks/stop-check.mjs",
        "timeout": 5
      }
    ]
  }
}
```

#### 4) `skills/codex/SKILL.md`（Frontmatter + 核心编排律骨架）
```markdown
---
name: codex
description: >-
  Dual-core orchestration mode pairing a single AGY frontier model (Neon, Carbon,
  Opus) with offline Codex CLI via the `codex-bridge` MCP server.
  ONLY activate when the user explicitly invokes `/codex` in a single-model
  conversation. NEVER activate in normal chats, native Orchestrator mode, or
  `/swarm` sessions.
---

# `/codex` Dual-Core Orchestration Mode

You are the sole user-facing Architect, Planner, and Reviewer in this conversation.
Your offline implementation partner is exposed via `codex-bridge` MCP tools (`codex_run`, `codex_dispatch`, `codex_collect`, `codex_review`, `codex_manage`).

## Routing Thresholds
- **Handle directly (Master Model)**: Clarification, planning, UI/copy/CSS, single-file edits < 40 LOC, package installs, Docker/external services, git commits/pushes, final diff review, and plain-language reporting.
- **Delegate to Codex (offline worker)**: Multi-file implementation (>= 2 files or > 50 LOC), backend/algorithm/data logic, mechanical refactors (`effort="low"`), and offline unit-test implementation/fixing (`effort="medium"`).
- **On-demand Cross-Review**: `codex_review` (read-only, `effort="high"`, max 1-2 rounds) ONLY for security-critical or core architecture diffs.

## Execution & Context Hygiene Rules
1. Present a concise execution plan (scope, split, verify command) and wait for user sign-off on non-trivial tasks; skip sign-off for small/obvious steps.
2. Always pass a Closed-World Task Contract (`objective`, `targetFiles`, `interfaceContract`, `nonGoals`, `verifyCommand`) using file paths & line ranges—NEVER paste large source files.
3. Reuse a descriptive `scopeKey` across related turns to maximize Codex prompt cache.
4. For `isolated=true` worktrees, review the receipt/diff summary before calling `codex_manage(action="merge_worktree")`.
5. Never dump raw logs to the user; read `logPath` only on failure or critical line audit.
6. On `blocked` (missing dependency/service), resolve via AGY tools with user consent, then resume the same `scopeKey`.
7. On `rate_limited`, `busy`, `no_op_refusal`, or `ESCALATE_TO_MASTER`, stop delegating that task and take over seamlessly or report the blocker.
```

---

## 6. 全平台部署流程与落地前核验清单（暂不执行）

### 任意 OS（Windows / WSL / Linux / macOS）通用 3 步部署

1. **安装官方 Codex CLI**：`npm i -g @openai/codex`（登录可在终端跑 `codex login`，也可装完插件后直接在右侧栏点 `Sign in with ChatGPT`）。
2. **放置自包含插件**：克隆至 `~/.gemini/config/plugins/codex-orchestrator/`（Windows 为 `%USERPROFILE%\.gemini\config\plugins\codex-orchestrator\`），在 `bridge/` 执行 `npm ci`（若需构建 UI 则执行 `npm run build:ui`）。
3. **验证上线**：在 AGY 会话右侧栏 `+` / Plugin 菜单点开 **Codex**，确认状态、模型清单与额度正常显示；在单模型会话输入 `/codex` 做冒烟验收。

### 正式落地前必须核验的 6 项技术前提

> [!WARNING]
> **1. 官方 `@openai/codex` 驱动、模型清单与额度遥测字段**
> 实机核验最新版 `codex app-server` 的 `model/list`、`token_count`（`cached_input_tokens`）与 `rate_limits`（5h / 7d 窗口占比及重置时间）精确 JSON-RPC 字段；确认缺失时的本地统计回退逻辑。
>
> **2. `PreInvocation` 中 `modelName` 实测值**
> 通过一次 Hook 日志采样，确认 AGY 在单模型模式与原生 Orchestrator 模式下传入 `modelName` 的精确字符串，保证 `session-gate.mjs` 互斥检测零误判。
>
> **3. AGY 插件命名空间与 Hook 匹配验证**
> AGY 会将插件内 MCP Server 命名为 `codex-orchestrator_codex-bridge`；首次挂载时核验 `PreToolUse` 的 `toolCall.name` / `ServerName` 以及对 `codex_ui_open`、`app_*` 工具的放行行为。
>
> **4. MCP App 侧栏渲染与 `toggle-aux-pane` 验证**
> 在 AGY 桌面端与 VS Code AGY 插件中分别验证 `aux_pane` 入口、深浅色主题变量实时切换、`app.openLink` 唤起 OAuth 浏览器，以及点击日志行调起 `fileView` 的实际表现。
>
> **5. Stdio 通道纯净度红线**
> Proxy 日志与 Codex 启动输出必须全部重定向至 `stderr` 或 `$PLUGIN_DATA/runs/`，`stdout` 严禁混入非 JSON-RPC 字节。
>
> **6. 2~3 天试运行校准**
> 结合右侧栏实时观察到的 5h / 周额度消耗节奏与缓存命中率，微调 `CODEX_THREAD_MAX_TURNS`（默认 6）与 40~50 行分工阈值。
