<div align="center">

<img src="assets/logo.svg" alt="codex-orchestrator logo" width="84" height="84" />

# codex-orchestrator

**Antigravity（AGY）原生第三独立工作模式 `/agy-orch`**

以 **单模型 Superagent 主控** 统一编排 **AGY 原生子代理（Gemini 模型族）**、**Gemini Web 逆向只读子代理（`gemini-web` MCP）** 与 **Codex 离线子代理（OpenAI Codex CLI）** 的异构单跳协同插件。

[![Version](https://img.shields.io/badge/version-1.6.0-111827?style=flat-square)](plugin.json)
[![Node](https://img.shields.io/badge/node-%3E%3D20.0.0-16a34a?style=flat-square)](bridge/package.json)
[![Platforms](https://img.shields.io/badge/platform-Windows%20%7C%20WSL%20%7C%20Linux%20%7C%20macOS-2563eb?style=flat-square)](#安装与生命周期管理)
[![Tests](https://img.shields.io/badge/tests-103%20passing-16a34a?style=flat-square)](#开发构建与测试验证)

**简体中文** · [English](README_en.md)

</div>

---

## 目录

- [设计理念：Superagent + 双族 Subagents](#设计理念superagent--双族-subagents)
- [核心机制与四大底层支撑](#核心机制与四大底层支撑)
- [原生侧栏控制台（MCP App）](#原生侧栏控制台mcp-app)
- [前置条件](#前置条件)
- [安装与生命周期管理](#安装与生命周期管理)
- [日常使用指南](#日常使用指南)
- [Gemini Web 子代理（`gemini-web` MCP）](#gemini-web-子代理gemini-web-mcp)
- [架构总览与安全红线](#架构总览与安全红线)
- [开发、构建与测试验证](#开发构建与测试验证)
- [仓库结构](#仓库结构)
- [常见问题（FAQ）](#常见问题faq)

---

## 设计理念：Superagent + 双族 Subagents

如果你同时拥有 **Gemini AI Pro（Antigravity）** 与 **ChatGPT Plus（`@openai/codex` CLI）** 双订阅，传统单模型或手工切终端的做法通常会同时遇到两个瓶颈：
- **主模型上下文膨胀、Pro 额度消耗过快**：多文件后端实现、机械重构与反复单测自愈把主控上下文塞满，吞噬高阶推理额度。
- **双订阅割裂、手动驾驭 Codex 心智负担重**：`gpt-6.3-astra` 等模型擅长离线后端与严苛审阅，但默认偏保守、缺少结构化契约约束，且需要单独切换客户端或终端。

`codex-orchestrator` 在 Antigravity 内提供与原生 **Orchestrator**、**`/swarm`** 并列的**第三独立模式 `/agy-orch`**（兼容别名 `/codex`），将角色清晰划分为 **Superagent 主控层** 与 **三族异构 Subagents 执行层**：

| 角色层级 | 载体与模型选择 | 核心职责 | 额度池 |
| :--- | :--- | :--- | :--- |
| **Superagent（主控）** | 用户在 AGY 中自主选择的**任意单模型**（如 Gemini Neon、Claude Opus 等） | 需求澄清、架构规划、写集互斥拆单、自主模型路由决策、热点配置维护、Diff 终审与确定性合入 | AGY 当前所选模型额度 |
| **AGY 原生 Subagents** | 原生 `invoke_subagent` / `define_subagent`（主力 `flash` / Hydrogen；高阶优先 `Neon`，避免 `Carbon`） | 跨目录只读调研（`repo-researcher`）、前端 UI/CSS/交互实现、通用工程与需要联网或 AGY 原生工具的任务 | Gemini AI Pro 额度 |
| **Gemini Web Subagents** | `packages/gemini-web-worker`（`gemini-web` MCP，基于 `playwright-core` 驱动 `gemini.google.com`；支持 WSLg 原生浏览器与 WSL→Windows 宿主 CDP 自动桥接） | **严格只读**的深度思考、默认实时联网搜索（`webSearch: true`）与第二意见架构/安全审阅；自动选用用户最高可用已解锁模型（`selectedModel`）；登录/CAPTCHA 自动暂停交由用户手动处理 | Gemini Web 网页端额度 |
| **Codex 离线 Subagents** | 官方 `@openai/codex` CLI（日常主力最新 `Astra` `medium`，极端难题 `Astra` `high`/`xhigh`，次级省额最新 `Sol` `medium`；`Terra`/`Luna` 退出常规路由） | 多文件后端逻辑、算法与解析器、跨文件重构、离线单测自愈、高强度只读交叉终审（`codex_review`） | ChatGPT Plus 额度 |

- **平时 0 干扰、0 常驻 Token**：仓库不安装全局 `rules/AGENTS.md`。普通对话、原生 Orchestrator 或活跃 `/swarm` 会话均享受 **0 规则开销** 与物理拦截保护。
- **开箱即用的三斜杠体验**：`/agy-orch`、`/agy-orch-off` 与 `/agy-orch-config` 均为 AGY 原生注册斜杠技能（输入 `/` 蓝标高亮补全；`/codex` 与 `/codex-off` 在 `session-gate.mjs` 中继续保留为向后兼容别名），且支持前导多斜杠串联（例如 `/grill-me /agy-orch ...`、`/plan /agy-orch-off`）；`/agy-orch-config` 在未解锁 `/agy-orch` 的普通对话与 `agy-cli` 中随时可用，修改立即全局同步。

---

## 核心机制与四大底层支撑

### 1. Superagent 自主模型路由与双订阅实时额度感知

- **三档自主路由偏好（`Balanced` / `Quality` / `Saver`）**：摒弃繁琐的固定百分比降级阈值与手动锁模型下拉框——你只需在侧栏 `ROUTING` 选择全局偏好，Superagent 每次派活前结合 `codex_manage(action="status")` 返回的实时模型目录（`models.latestAstra`、`models.latestSol`、`models.available`）与双池余量自主决策最优模型与思考深度：
  - **`Balanced`（默认）**：日常均衡配置，首选最新 `Astra`（`medium` 思考）与 Hydrogen `flash`，极端难题升档 `Astra`（`high`/`xhigh`），Codex 额度偏紧时切至次级/省额选项最新 `Sol`（`medium`），并在真正棘手 AGY 任务时动用 `Neon`。
  - **`Quality`**：在额度允许时主动提升推理深度（`Astra` 针对复杂/极端任务启用 `high` / `xhigh`，常规任务 `medium`），并在高阶 UI/架构审阅中更积极地调用 `Neon`。
  - **`Saver`**：优先节约 Codex 与 AGY 额度（Codex 切换为次级/省额选项最新 `Sol` `medium`、AGY 优先 `flash` / `flash_lite`，尽量避免 `Astra` `high`/`xhigh` 等高耗能档位），同时严格守住思考底线。
- **双族模型路由铁律与思考底线**：
  - **Codex 家族**：最新 `Astra`（如 `gpt-6.3-astra`，`medium` 思考）作为日常主力承担绝大部分开发与审阅；面对最极端的任务（多轮未修复的顽固 Bug、顶层关键架构辩论、最高风险安全审阅）将 `Astra` 升档至 `high`/`xhigh`；最新 `Sol`（`medium`）作为次级/省额选项（用于 `Saver` 偏好或 Codex 额度偏紧时）；`Terra` / `Luna` 退出常规路由。
  - **AGY 家族**：最新 `flash`（当前为 Hydrogen High Thinking）是最通用的工程与调研模型（适用面广于 `Neon`）；Pro/高阶档位优先选择 `Neon`，**严禁常规使用 `Carbon`**（额度消耗不可接受，除非用户明确指定）。
  - **思考深度硬底线（`>= medium`）**：所有子代理的推理 `effort` **恒定至少为 `medium`**（绝不使用 `low` 或 `none`），杜绝浅层敷衍输出。
  - **路由透明可追溯（`routingReason`）**：每次 Codex 派发均携带不超过 120 字符的 `routingReason`，直接呈现在侧栏 `ACTIVE` 卡片与 `RECENT` 悬浮提示中。
- **纯粹客观的双池剩余额度条**：侧栏 `QUOTA` 并排显示 **Codex 官方 5h / 7d 剩余百分比** 与 **AGY 实时 5h / 7d 剩余百分比**（通过只读 `agy usage` CLI 采集，60 秒缓存 + 后台无感刷新），仅以客观进度条展示余量（`<= 25%` 黄色预警、`<= 10%` 红色告警），不内置强硬的百分比自动降级开关。

### 2. 按对话物理隔离的会话管理与高缓存复用

- **按 AGY 对话自动隔离**：Codex 线程以复合键 **`workspaceHash + conversationId + scopeKey`** 持久化和路由。
  - **新建 AGY 对话**：自动开启全新干净的 Codex 线程，彻底杜绝旧对话上下文污染新需求。
  - **同一 AGY 对话内**：相同功能域（`scopeKey`）自动复用热线程，实测同域续跑 Prompt Cache 命中率可达 **95%+**；达到 6 轮、空闲 30 分钟或切换模型时自动无损轮转并附 `<= 10` 行交接卡。
- **侧栏精准控制**：`Threads` 面板悬停可见各线程所属 `conversationId` 与模型，点击 `Reset` 精准重置目标对话的线程而不误伤其他会话。

### 3. 结构化极简记忆共享（零上下文膨胀）

多代理协同**不靠互传冗长聊天记录**，而是通过严格的双向压缩协议保持 Superagent 轻量清醒：
- **下行（Closed-World 11 字段任务契约）**：只传递目标、文件路径、行号指针、冻结后的明确类型/接口签名、非目标边界与离线验证命令，不把整份大文件或对话历史粘贴给子代理。
- **上行（`<= 3,500` 字符统一回执）**：所有子代理必须返回结构化精简回执（状态、变更文件、Diff 统计、验证结果、阻塞项与升级信号）。
- **全量产物本地卸载**：Codex 原始事件流（`.log`）、完整统一补丁（`.diff`）及自动生成的**人类可读 Markdown 运行报告（`.md`）** 全部落盘至 `$PLUGIN_DATA/runs/`，主控仅在失败排障或抽查关键行时按需查阅。

### 4. 多代理并发改代码防冲突三道闸

1. **写集互斥不变式（Disjoint Write-Set）**：并行派发前强制满足 $\text{WriteSet}(W_i) \cap \text{WriteSet}(W_j) = \emptyset$；`package.json`、`tsconfig.json`、共享类型等热点边界文件由 Superagent 在派发前统一冻结修改。
2. **物理工作区隔离**：
   - Codex 并行或高危任务运行在独立 **`git worktree`**（通过无副作用 `git stash create` 完整继承未提交基线并自动链接 `node_modules`；非 Git 目录自动回退为 SHA-256 基线快照比对）。
   - AGY 原生写子代理按互斥目录直接工作在 `inherit`（享受主工作区即时预览），存在目录重叠或构建产物竞争时切换为 `share` / `branch` 隔离工作区。
3. **先审后合与冲突零破坏**：Superagent 审阅回执与 Diff 后按「先后端/核心契约 → 集成校验 → 前端/胶水层」顺序通过 `codex_manage(action="merge_worktree")` 执行 `git apply --3way` 确定性合入；一旦遇到冲突，自动完整保留 Worktree 现场，绝不破坏主工作区。

---

## 原生侧栏控制台（MCP App）

在 Antigravity 右侧边栏点击 **`+` / Plugins → `codex-orchestrator`** 即可打开零端口原生控制台（SEP-1865 单文件 HTML，严格 `< 200KB`，遵循 `default-src 'none'` CSP，零外部请求、零浏览器存储、自动跟随宿主明暗主题）：

- **一键官方鉴权**：`Sign in with ChatGPT` 走官方 `@openai/codex` OAuth2 PKCE（无浏览器环境自动切换 Device Code）。
- **自主路由偏好切换与只读模型目录条**：`ROUTING` 区域提供 `Balanced` / `Quality` / `Saver` 三段式单选切换（标记 `Autonomous` 徽章，支持键盘方向键切换并即时持久化）；下方紧凑只读目录条自动发现并高亮最新 `Astra`（如 `Astra 6.3`）、最新 `Sol`（如 `Sol 6.2`）以及可用模型总数（如 `+7`，悬停查看完整列表）。
- **纯净客观的双池额度条**：`QUOTA` 同屏显示 `Codex 5h / 7d` 与 `AGY 5h / 7d` 剩余百分比进度条（`<= 25%` 预警、`<= 10%` 危急告警，悬停展示重置倒计时与 Claude/GPT 余量）。
- **实时工作过程监看与路由理由透明**：`ACTIVE` 运行卡片展示 `[AGY]` / `[CODEX]` 家族徽章、实际 `model · effort`、内联 `routingReason` 路由理由、任务目标（`objective`）、实时 Token 与缓存命中率、流式思考摘要（`THINKING`）、滚动操作时间线（`STEPS`）与实时输出预览（`OUTPUT`），1.5 秒自适应刷新（空闲 0 轮询）；配合 7 天缓存趋势图、`Threads` 按对话重置、`RECENT` 可读 `.md` 报告（悬停附带 `routingReason`）与原生 `fileView` `[Diff]` 视图，以及底部折叠式插件更新/卸载命令复制抽屉。

---

## 前置条件

| 依赖项 | 最低要求 | 说明 |
| :--- | :--- | :--- |
| **Node.js** | `>= 20.0.0` | 运行纯 ESM 零端口 Stdio MCP Bridge 与生命周期管理器 |
| **pnpm** | 已安装（`corepack enable pnpm`） | 管理 `bridge/pnpm-lock.yaml` 依赖与仓库构建/测试脚本 |
| **Git** | `>= 2.30` | 驱动 `git stash create` 无副作用快照与 `git worktree` + `git apply --3way` 合入（非 Git 目录自动回退为文件快照比对） |
| **官方 Codex CLI** | `@openai/codex` | 安装命令：`npm i -g @openai/codex`（已实机验证兼容 `0.174.0`） |
| **Antigravity** | 支持 Plugin / Hooks / MCP Apps | 在单模型对话中使用 `/agy-orch`（兼容 `/codex`）；可选本机 `agy` CLI 以启用只读 `agy usage` 实时 AGY 额度展示 |
| **Chrome / Edge（可选）** | 本机或 WSL 宿主机已安装 Chromium 浏览器 | 仅在启用反向 `gemini-web` MCP 时需要；支持 WSLg 原生 Linux Chrome/Chromium/Edge，或在无 WSLg 时自动经 `wslpath -w` + CDP 桥接 Windows 宿主 `chrome.exe`/`msedge.exe`（可用 `GEMINI_WEB_CHROME_PATH` / `GEMINI_WEB_CDP_URL` 覆盖） |

---

## 安装与生命周期管理

### 1. 克隆仓库并启动交互式管理菜单（推荐）

```bash
git clone https://github.com/TfiyuenLau/agy-codex-orchestrator-plugin.git
cd agy-codex-orchestrator-plugin
pnpm run plugin
```

也可直接运行平台封装脚本：
- **Windows (PowerShell)**：`.\scripts\install.ps1`
- **macOS / Linux / WSL**：`./scripts/install.sh`

交互式面板会自动体检本机环境（Node / Git / Codex CLI 登录态 / UI 构建产物 / AGY 挂载与严格校验状态），提供安装、增量热更新、切换挂载模式、体检与安全卸载向导。

### 2. 直达命令行（CLI / CI 友好）

默认安装会注册 `agy-orch` 和兼容别名 `codex-orch`。也可在仓库根目录用 `pnpm run agy-orch -- <命令>`。

```bash
agy-orch config --get --json
agy-orch config --profile balanced
agy-orch watch --once --no-quota
agy-orch wait <jobId>
agy-orch web status
agy-orch web login
agy-orch web sessions
agy-orch web mcp
agy-orch plugin status
agy-orch agy-mcp
```

`config` 读取 `$PLUGIN_DATA/config.json`，支持通过 `--profile balanced|quality|saver` 或交互菜单切换自主路由偏好。`watch` 实时显示 IDE 与 `agy-cli` 任务状态及双池额度（支持 `--json`）。两条命令均支持 `--data-dir`。

`wait <jobId>` 提供事件驱动的子代理完成阻塞等待，供主控在 `codex_dispatch` / `gemini_web_dispatch` 后通过 `run_command(WaitMsBeforeAsync=5000, NotificationTimeoutSeconds=180)` 挂起，做到 **0 轮询回合**即时唤醒。`web` 子命令集（`status` / `login` / `sessions` / `mcp`）诊断浏览器与 WSL/CDP 环境并管理反向 Gemini Web 持久化登录、会话列表与 Stdio MCP 入口。`plugin` 提供安装、更新、卸载、状态和体检。`agy-mcp` 为 Codex CLI 等 MCP 宿主启动 Stdio 服务。

| 命令 | 等价调用 | 功能说明 |
| :--- | :--- | :--- |
| `pnpm run plugin` | `node scripts/manage.mjs` | 打开交互式终端管理菜单 |
| `pnpm run plugin:install` | `node scripts/manage.mjs install` | 按需构建 UI，拷贝纯净运行时文件至 `~/.gemini/config/plugins/codex-orchestrator/`，通过 `pnpm install` 安装生产依赖，执行 `agy plugin validate --strict` 并自动热刷新 AGY MCP |
| `pnpm run plugin:update` | `node scripts/manage.mjs update` | **秒级增量热更新**：仅同步变更文件、清理过期残留、`bridge/ui/src/` 变更时自动重编 UI、`bridge/pnpm-lock.yaml` 未变时跳过 `pnpm install`，并自动触发 `RefreshMcpServers` |
| `pnpm run plugin:status` | `node scripts/manage.mjs status` | 查看当前挂载模式（`copy` / `dev-link`）、版本、路径及源仓库是否存在未同步变更（支持 `--json`） |
| `pnpm run plugin:doctor` | `node scripts/manage.mjs doctor` | 全链路体检：Node / pnpm / Git / Codex CLI 登录态 / 运行时完整性 / 零 `rules/AGENTS.md` 红线 / `agy plugin validate --strict` |
| `pnpm run plugin:uninstall` | `node scripts/manage.mjs uninstall` | 安全卸载挂载；**默认保留** `$PLUGIN_DATA` 历史配置、线程与日志（如需彻底清理请追加 `--purge-data`） |
| `pnpm run plugin:config` | `node bridge/cli.mjs config` | 读取或修改共享插件配置 |
| `pnpm run plugin:watch` | `node bridge/cli.mjs watch` | 查看 IDE 和 `agy-cli` 任务 |

### 3. 两种挂载模式对比

- **标准拷贝模式（`--mode=copy`，默认推荐）**：仅将纯净运行时文件拷贝到 `~/.gemini/config/plugins/codex-orchestrator/`（Windows 为 `%USERPROFILE%\.gemini\config\plugins\codex-orchestrator\`），全平台稳定被 AGY 扫描发现（自动规避 Windows Junction 跳过问题）。
- **零拷贝开发模式（`--mode=dev-link`）**：`node scripts/manage.mjs install --mode=dev-link`，无损写入 `~/.gemini/config/plugins.json` 并自动清理旧拷贝，杜绝同名插件冲突。

---

## 日常使用指南

### 第一步：完成登录与选择自主路由偏好
1. 在 Antigravity 右侧边栏点击 **`+` / Plugins → `codex-orchestrator`** 打开控制台。
2. 如状态栏提示 `Auth Required`，点击 **`Sign in with ChatGPT`** 完成官方 OAuth2 授权（或在终端执行 `codex login`）。
3. 在 `ROUTING` 面板选择全局路由偏好（默认 **`Balanced`**，也可切换 **`Quality`** 或 **`Saver`**），并在下方只读目录条确认已发现的最新 `Astra` / `Sol` 模型；无需手动锁定模型或配置降级阈值，Superagent 会按每项任务的复杂度与双池实时余量自主选型（思考底线恒为 `medium` 以上）。

### 第二步：在单模型对话中启用或关闭 `/agy-orch`
1. 新建或打开一个**单模型对话**（在 AGY 模型选择器中选定你的 Superagent 主控模型；请勿在原生 Orchestrator 或活跃 `/swarm` 中启动）。
2. 输入 `/agy-orch`（或兼容别名 `/codex`，亦支持与其他前导斜杠串联，如 `/grill-me /agy-orch ...`、`/plan /agy-orch ...`）：
   ```text
   /agy-orch 在 src/queue/ 实现增量同步队列与离线单测，并在 src/ui/ 新增状态面板
   ```
3. 同一对话的后续追问**无需重复输入 `/agy-orch`**，会话锁会自动保持。
4. 需要随时退出编排模式回归普通单模型对话时，输入 **`/agy-orch-off`**（支持 `/` 蓝标补全；兼容别名 `/codex-off` 同样有效）即可立即重新锁死 `codex_*` 工具。

### 第三步：在 `agy-cli` 纯终端中使用与可视化监控
`agy-cli` 完整支持 `/agy-orch`、`/agy-orch-off`、`/agy-orch-config`（及 `/codex`、`/codex-off` 兼容别名）、全部 Hooks 与 MCP 编排，并提供双入口配置与双轨可视化：
- **随时全局改配置**：在 `agy-cli` 对话中输入 `/agy-orch-config`（无需先开启 `/agy-orch`）如 `/agy-orch-config profile=quality`，或在任意目录终端执行 `agy-orch config --profile saver`（0 模型 Token），改完自动与 IDE 侧边栏全局同步。
- **双轨实时监看**：对话流内 `PostInvocation` 自动输出 0 Token 富进度卡片（含 `objective`、`THINKING` 摘要、最近 4 步 `STEPS` 与实时 Token）；如需连续动态观察，在分屏终端执行 **`agy-orch watch`** 即可获得 1 秒刷新的 ANSI 实时监控看板（`q` 退出、`r` 刷新额度、`c` 快速改配置）。

### 第四步：任务自动多路路由与事件驱动等待
| 任务类型 | 自动路由目标 | 隔离与验收方式 |
| :--- | :--- | :--- |
| 需求澄清、规划、单文件 `< 40 LOC` 小改、热点配置、装包与 Git 提交 | **Superagent 主控直办** | 主工作区直接处理 |
| 跨目录只读代码库梳理、调用链/接口摸底 | **AGY 原生调研子代理**（`repo-researcher`，Hydrogen `flash` / `flash_lite`） | `inherit` 只读契约，响应式唤醒 |
| 深度只读思考、长上下文/跨领域调研或第二意见审阅（消耗 Gemini Web 额度） | **Gemini Web 子代理**（`gemini_web_dispatch`，`gemini-web` MCP；自动选最高可用模型 `selectedModel`，默认 `webSearch: true`） | 浏览器持久化配置只读运行（支持 WSLg / Windows CDP 桥接），`[AGY #001] <requirementTitle>` 按 `scopeKey` 复用 |
| 前端 UI / CSS / 交互组件、通用工程及需联网或浏览器交互任务 | **AGY 原生写子代理**（`define_subagent`，主力 `flash`，高阶优先 `Neon`，避免 `Carbon`） | 写集互斥，主工作区即时预览或 `share`/`branch` 隔离 |
| 多文件后端逻辑、算法、跨文件重构、离线单测自愈 | **Codex 离线子代理**（日常主力最新 `Astra` `medium`，或省额时最新 `Sol` `medium`；`effort >= medium`，附 `routingReason`） | 隔离 `git worktree` + `git apply --3way` 先审后合 |
| 极端难题（多轮未解顽固 Bug、顶层架构辩论、最高风险安全审阅） | **Codex 离线子代理 / 只读审阅**（最新 `Astra` 升档 `high`/`xhigh`，额度受限时降用最新 `Sol` `high`/`xhigh`） | `read-only` 沙箱（1~2 轮）或隔离 `git worktree` |

**事件驱动等待机制（0 轮询回合）**：
- 主控调用 `codex_dispatch` 或 `gemini_web_dispatch` 派发异步任务并完成并发前置工作后，通过 `run_command(WaitMsBeforeAsync=5000, NotificationTimeoutSeconds=180)` 执行 **`agy-orch wait <jobId>`**。
- 子代理一旦完成，终端任务结束即刻触发系统通知唤醒主控，彻底消除无意义的空轮询回合。
- 若超过 180 秒仍未结束，主控查看进度后平滑降级为 `codex_collect(waitSec=45)` 或 `gemini_web_collect(waitSec=45)`（`waitSec` 默认 `45` 秒、上限提高至 `90` 秒）。

---

## Gemini Web 子代理（`gemini-web` MCP）

通过 `packages/gemini-web-worker`（在 `mcp_config.json` 中注册为 `gemini-web`），AGY 主控无需离开当前会话即可将**只读**深度思考、调研与独立审阅任务派发至 `gemini.google.com`，直接消耗 **Gemini Web 网页端额度**：

- **自动选用最高可用已解锁模型（`selectedModel`）**：每次运行自动探测并切换至当前账号可解锁的最高阶 Gemini Web 模型（例如 Pro 用户自动选用 `Gemini 4 Neon High Thinking` / `Pro`，自动跳过需要升级锁定的档位），并通过 `selectedModel` 字段上报实际选型结果。
- **默认开启实时联网搜索（`webSearch: true`）**：`gemini_web_dispatch` 默认启用实时 Google Search 联网检索（`webSearch: true`），可直接结合最新网页信息与文档给出依据；仅在需要纯封闭提示词推理时显式传入 `webSearch: false`。
- **完整 WSL / 跨平台浏览器支持与人工接管**：底层基于 `playwright-core` 复用持久化浏览器配置目录。在 WSLg 中可直接使用原生 Linux Chrome / Chromium / Edge；即使未安装 WSLg 或 Linux Chrome，也会通过 `wslpath -w` + CDP 自动桥接至 Windows 宿主的 `chrome.exe` / `msedge.exe`。支持通过 `GEMINI_WEB_CHROME_PATH`（指定浏览器路径）与 `GEMINI_WEB_CDP_URL`（复用既定 CDP 端点）覆盖默认探测。首次使用通过 `gemini_web_login` 或 `agy-orch web login` 登录，若遇到登录过期或 CAPTCHA 验证码会自动暂停等待用户手动完成。
- **规范化会话命名与复用**：Web 会话自动命名为 **`[AGY #001] <requirementTitle>`**，并按 `scopeKey` 自动匹配复用上下文，避免零散开新窗。
- **MCP 工具集**：`gemini_web_login`（登录与状态初始化）、`gemini_web_dispatch`（异步派发只读任务，默认 `webSearch: true`）、`gemini_web_collect`（超时降级/结果回收，`waitSec` 默认 45 秒、上限 90 秒）、`gemini_web_sessions`（列出与检索已托管的 `[AGY #...]` 会话）。
- **CLI 命令**：`agy-orch web status`、`agy-orch web login`、`agy-orch web sessions`、`agy-orch web mcp`。

---

## 架构总览与安全红线

```mermaid
flowchart TB
    U["用户（单模型对话 /agy-orch · /agy-orch-off · 侧栏 codex-orchestrator）"]

    subgraph CTRL["Antigravity 控制面（Superagent 单模型主控）"]
        M["Superagent 主控\n规划 / 写集互斥拆单 / 额度感知路由 / 事件驱动等待 / Diff 终审与合入"]
        SK["skills/agy-orch & skills/agy-orch-off & skills/agy-orch-config\n按需加载（平时 0 常驻 rules/AGENTS.md；兼容 /codex 别名）"]
        HG["Lifecycle Hooks (hooks.json)\nPreInvocation · PreToolUse · PostToolUse · PostInvocation · Stop"]
        M -.-> SK
        M -.-> HG
    end

    subgraph GEM["AGY 原生子代理族（Gemini AI Pro 额度）"]
        G_RES["repo-researcher（只读调研 · Flash）"]
        G_UI["前端 / UI / 通用写子代理（define_subagent · 写集互斥）"]
    end

    subgraph GWEB["Gemini Web 子代理 MCP（packages/gemini-web-worker · Gemini Web 额度）"]
        GW_MCP["gemini-web MCP\ngemini_web_login/dispatch/collect/sessions\nplaywright-core 复用 Chrome/Edge · 只读深思"]
    end

    subgraph CORE["共享核心与统一控制层（packages/）"]
        PC["packages/core\n平台路径 · 原子状态存储 · agy usage 解析"]
        PW["packages/agy-worker\nAGY 执行器 · Stdio MCP (agy-mcp: agy_quota / agy_review)"]
        PCLI["packages/cli (agy-orch / codex-orch)\nconfig · watch · wait · web · plugin · agy-mcp"]
        PC --> PW
        PC --> PCLI
    end

    subgraph BRIDGE["跨平台零端口 Stdio MCP Proxy（bridge/）"]
        MCP["server.mjs\n5 模型工具 + codex_ui_open + 4 App 隐藏工具 + agy usage 只读采集"]
        ST["state-store.mjs\n按对话隔离线程 · 原子 JSON · routingProfile 配置 · metrics.jsonl"]
        GP["guard-policy.mjs\n恒定反防御前缀 · 1 次 no_op 轻推 · 2 轮止损 · 轮转交接"]
        WT["worktree-manager.mjs\ngit stash create · 隔离 Worktree · 非 Git 快照 · 3-way 合入"]
        SUM["summarizer.mjs\n.log/.diff/.md 本地卸载 · <=3.5KB 回执 · <=240B 心跳"]
        DRV["driver/（app-server 主驱动 · exec --json 备驱动）\n严格离线 workspace-write / read-only"]
        MCP --> ST
        MCP --> GP --> WT --> DRV --> SUM
    end

    UI["原生侧栏 MCP App (aux_pane · ui://codex/console.html)\nROUTING 偏好 + 只读模型目录 · 纯净双额度条 · Shimmer · routingReason · .md 报告"]

    U <--> M
    M <-->|"invoke_subagent / send_message"| GEM
    M <-->|"Stdio MCP (agy-orch wait 180s / collect<=90s)"| GW_MCP
    M <-->|"Stdio MCP (agy-orch wait 180s / collect<=90s)"| MCP
    MCP --> PC
    U <-->|"0 主控 Token"| UI
    UI <-->|"postMessage -> app_*"| MCP
    UI -.->|"toggle-aux-pane (fileView)"| U
```

### 合规与安全红线
1. **100% 官方链路鉴权**：仅调用官方 `@openai/codex` CLI 与 `codex login`（OAuth2 PKCE / Device Code），**绝不**读取/解析 `auth.json`、**绝不**抓取网页 Cookie、**绝不**走第三方反代；AGY 额度仅通过只读 `agy usage` 命令读取。
2. **离线沙箱硬约束**：Codex 执行强制 `sandbox: workspace-write` + `network_access: false` + `approval_policy: never`（禁止联网、禁止装包、禁止 `git commit/push`），遇缺依赖或外部服务立即返回单行结构化 `BLOCKER:` 交由主控在用户许可下解决。
3. **1-Hop 防套娃硬隔离**：`pre-guard.mjs` 仅放行已解锁主控会话的 `conversationId`，所有 AGY 原生子代理在物理层面均无法调用 `codex_*` 工具。

---

## 开发、构建与测试验证

在仓库根目录执行：

```bash
pnpm run build:ui        # 使用 esbuild 重建单文件 bridge/ui/dist/console.html (<200KB)
pnpm test                # 运行 bridge 测试套件（103 项，含统一 CLI 与 AGY Worker）
pnpm run test:web        # 运行 Gemini Web Worker 专项测试套件
pnpm run plugin:doctor   # 运行全链路环境体检与 agy plugin validate --strict
```

### 自动化测试套件（`bridge/test/` · 103 项）

| 测试文件 | 覆盖范围与验证要点 |
| :--- | :--- |
| [`core.test.mjs`](bridge/test/core.test.mjs) | 跨平台路径防逃逸、Windows Junction 链接、原子存储隔离、默认 `codexFallbackEffort: "high"` 策略归一化、按 `conversationId` 线程隔离、`agy usage` TSV 解析、恒定反防御前缀、1 次轻推与 2 轮止损、`<=3500` 字符回执及 `.md` 可读报告生成 |
| [`worktree.test.mjs`](bridge/test/worktree.test.mjs) | 真实 Git 仓库 `git stash create` 留底、脏基线 Worktree 与 `node_modules` 链接、未跟踪文件 diff、`git apply --3way` 合入与冲突保留现场；以及非 Git 目录基于 SHA-256 基线快照的增删改比对 |
| [`driver.test.mjs`](bridge/test/driver.test.mjs) | `app-server` NDJSON 握手 / 多轮 token 增量 / `rate_limits` / 中断 / 429 透传、`exec --json` 备驱动回退、`DriverManager` 自动降级，以及本机 `codex app-server` 只读真实握手冒烟 |
| [`hooks.test.mjs`](bridge/test/hooks.test.mjs) | 真实子进程测试全部 5 个 Hook：正常对话毫秒级空返、原生 Orchestrator 与活跃 `/swarm` 排斥、已收尾历史 `/swarm` 与正文提及防误判、前导多斜杠串联（`/grill-me /agy-orch`、`/plan /agy-orch-off` 及兼容别名 `/codex`、`/codex-off`）、同轮去重、子代理 `codex_*` 物理拦截与 `Stop` 防漏提醒 |
| [`mcp-server.test.mjs`](bridge/test/mcp-server.test.mjs) | 真实 Stdio JSON-RPC 客户端联调：Stdout 纯净度、10 个工具与 `codex-orchestrator` `aux_pane` 元数据、`ui://codex/console.html` 资源读取、低额度默认高思考与自定义降级路由、按 `conversationId` 线程隔离及完整派活-回收-合入闭环 |
| [`manage.test.mjs`](bridge/test/manage.test.mjs) | `scripts/manage.mjs` 全流程实测：纯净拷贝挂载、跳过重复 `pnpm install`（校验 `bridge/pnpm-lock.yaml` 哈希）的秒级增量更新、过期残留清理、保留数据与 `--purge-data` 卸载、无损 `dev-link` 与 `agy plugin validate --strict` 零告警验证 |
| [`ui-and-plugin.test.mjs`](bridge/test/ui-and-plugin.test.mjs) | 单文件 UI 包体积（`<200KB`）、严格 `default-src 'none'` CSP、零 Emoji、零 `sidecar://`、零浏览器存储、SEP-1865 变量回退、`#routing-profile-group` / `#model-catalog-strip` / `.job-routing-reason` / `app_set_preferences` 运行时测试、`assets/logo.svg`、`skills/agy-orch` / `agy-orch-off` / `agy-orch-config` 元数据校验、零 `rules/AGENTS.md` 与零 `console.log` 审计 |
| [`agy-subagents.test.mjs`](bridge/test/agy-subagents.test.mjs) | 动态模型名称格式化、角色前缀标注、转录遥测解析、可读子代理报告生成与幂等指标同步 |
| [`agy-worker.test.mjs`](bridge/test/agy-worker.test.mjs) | `packages/core` 与 `bridge/*` 兼容层导出一致性、`packages/agy-worker` 双池额度读取与沙箱 `stream-json` 评审，以及 `agy_quota` / `agy_review` Stdio MCP 服务 |
| [`cli.test.mjs`](bridge/test/cli.test.mjs) | `bridge/cli.mjs` 的数据目录发现、`config.json` 原子写入、看板渲染与交互快捷键 |
| [`unified-cli.test.mjs`](bridge/test/unified-cli.test.mjs) | 统一配置、实时任务与额度监看、子命令转发与 AGY MCP Stdio 会话 |

---

## 仓库结构

`packages/core` 与 `packages/agy-worker` 为 `bridge` 与 `agy-orch` 统一 CLI 提供共享的底层平台、状态、额度与 AGY 执行能力。

```text
codex-orchestrator/
├── package.json                       # 根目录构建、测试与插件生命周期快捷脚本
├── plugin.json                        # AGY 插件清单（含 logo: assets/logo.svg）
├── assets/logo.svg                    # 明暗主题自适应正方形插件图标
├── mcp_config.json                    # Stdio MCP 服务配置 (${PLUGIN_ROOT} / ${PLUGIN_DATA})
├── hooks.json                         # 5 个生命周期 Hook 绑定
├── scripts/
│   ├── manage.mjs                     # 跨平台零依赖 TUI / CLI 生命周期管理器
│   ├── install.ps1 / install.sh       # PowerShell / POSIX 一键入口
├── skills/
│   ├── agy-orch/SKILL.md              # /agy-orch 异构单跳编排规范（按需加载，无常驻 rules/）
│   ├── agy-orch-off/SKILL.md          # /agy-orch-off 原生斜杠关闭技能（支持 / 高亮补全）
│   └── agy-orch-config/SKILL.md       # /agy-orch-config 全局路由偏好与实时目录查看技能（IDE / agy-cli 互通）
├── agents/                            # 静态 AGY 子代理模板（repo-researcher / frontend-ui）
├── bridge/                            # Antigravity /agy-orch MCP、驱动、Hook 与侧栏 UI
└── packages/
    ├── core/                          # 共享平台、原子状态与额度逻辑
    ├── agy-worker/                    # AGY 执行器与 Stdio MCP 服务 (agy-mcp)
    ├── gemini-web-worker/             # 反向 Gemini Web 只读子代理 MCP 服务 (gemini-web · playwright-core)
    └── cli/                           # agy-orch / codex-orch 统一 CLI（config / watch / wait / web [status|login|sessions|mcp] / plugin / agy-mcp）
```

---

## 常见问题（FAQ）

- **为什么取消了手动模型下拉框与 `QUOTA → Policy` 固定降级抽屉？**
  固定百分比切换和手动锁死单一模型往往顾此失彼。新版由 Superagent 在每次派活前读取 `codex_manage(action="status")` 的实时可用模型目录（`latestAstra` / `latestSol`）与双池剩余额度，结合你在侧栏 `ROUTING` 选择的 **`Balanced` / `Quality` / `Saver`** 偏好自主决策模型与 `effort`，并将 `routingReason` 直接显示在侧栏与回执中；同时强制 **`effort >= medium`** 底线，保证输出质量绝不敷衍。
- **为什么默认用 `Astra`（`medium`）作日常主力，同时对 `Astra` 高深度档位与 `Carbon` 设限？**
  最新 `Astra`（如 `gpt-6.3-astra`）在 `medium` 思考深度下即可胜任日常开发与审阅，因此作为 `Balanced` 模式的日常主力；而 `Astra` 的 `high`/`xhigh` 高深度档位额度消耗更快，仅保留给多轮未修复的顽固 Bug、顶层关键架构辩论与最高风险安全审阅等极端难题，并在 `Saver` 偏好或 Codex 额度偏紧时切至次级/省额选项最新 `Sol`（`medium`）。AGY 侧则以通用性更强的 Hydrogen `flash` 为常规主力、Pro 高阶优先 `Neon`，避免在非必要场景无谓烧光 `Carbon` 额度。
- **我新建一个 AGY 对话时，Codex 会串用上一个对话的历史上下文吗？**
  不会。Codex 线程按 `workspaceHash + conversationId + scopeKey` 物理隔离，新建 AGY 对话会自动开启全新干净的 Codex 线程；同一对话内的连续任务才会复用对应 `scopeKey` 的热线程以享受高缓存命中率。
- **在曾跑过 `/swarm` 的对话里还能启用 `/agy-orch` 吗？**
  可以。`session-gate.mjs` 会读取 `.system_generated/swarm/members.json` 与 `board.jsonl` 的真实状态：只要历史 Swarm 已全部结束（任务 Worker 已终止或 Coordinator 已宣告 `[done]`），即可直接解锁 `/agy-orch`（或兼容别名 `/codex`）；仅当存在真实运行中或未收尾的 Swarm 时才会拦截保护。
- **修改源码后如何快速热更新？**
  在仓库根目录执行 `pnpm run plugin:update` 即可在秒级完成增量同步并自动刷新 AGY MCP Server；若不在 AGY 终端内执行，同步后在 Antigravity 的 **MCP Servers** 中重启一次 `codex-orchestrator_bridge` 即可生效。
- **为什么卸载默认保留 `$PLUGIN_DATA`？**
  `$PLUGIN_DATA` 保存了路由偏好（`config.json`）、历史运行产物（`runs/*.log` / `.diff` / `.md`）以及统计指标（`metrics.jsonl`）。默认保留便于重装或版本升级；如需彻底清空，请执行 `pnpm run plugin:uninstall -- --purge-data`。
