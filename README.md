<div align="center">

<img src="assets/logo.svg" alt="codex-orchestrator logo" width="84" height="84" />

# codex-orchestrator

**Antigravity（AGY）原生第三独立工作模式 `/codex`**

将 **Gemini AI Pro（单模型主控 + 原生子代理）** 与 **ChatGPT Plus（离线 `@openai/codex` CLI）** 合二为一的异构单跳编排插件。

[![Version](https://img.shields.io/badge/version-1.0.0-111827?style=flat-square)](plugin.json)
[![Node](https://img.shields.io/badge/node-%3E%3D20.0.0-16a34a?style=flat-square)](bridge/package.json)
[![Platforms](https://img.shields.io/badge/platform-Windows%20%7C%20WSL%20%7C%20Linux%20%7C%20macOS-2563eb?style=flat-square)](#安装与生命周期管理)
[![Tests](https://img.shields.io/badge/tests-57%20passing-16a34a?style=flat-square)](#开发构建与测试验证)

**简体中文** · [English](README_en.md)

</div>

---

## 目录

- [为什么需要 `codex-orchestrator`？](#为什么需要-codex-orchestrator)
- [核心特性](#核心特性)
- [前置条件](#前置条件)
- [安装与生命周期管理](#安装与生命周期管理)
- [日常使用指南](#日常使用指南)
- [架构设计与安全边界](#架构设计与安全边界)
- [开发、构建与测试验证](#开发构建与测试验证)
- [仓库结构与设计文档](#仓库结构与设计文档)
- [常见问题（FAQ）](#常见问题faq)

---

## 为什么需要 `codex-orchestrator`？

如果你同时拥有 **Gemini AI Pro**（Antigravity）与 **ChatGPT Plus**（Codex CLI）双订阅，日常高强度编码常面临两个痛点：
1. **单用 AGY 额度消耗快**：多文件后端实现、机械重构与反复单测自愈会让主模型上下文迅速膨胀并消耗大量 Pro 额度。
2. **直接操作 Codex 心智负担重**：`gpt-6.2-sol` 虽在后端与离线单测上实力强劲，但默认高防御、偏保守且需要单独切出终端/桌面客户端。

`codex-orchestrator` 在 Antigravity 内开辟了与原生 **Orchestrator**、**`/swarm`** 并列的**第三独立工作模式 `/codex`**：
- **无需打开 Codex 桌面应用**：通过官方 `@openai/codex` CLI 与标准 OAuth2 登录，由本地零端口 Stdio MCP Bridge 透明驱动。
- **平时 0 干扰、0 常驻 Token**：不安装全局 `rules/AGENTS.md`，未主动输入 `/codex` 时由生命周期 Hook 物理拦截隔离。
- **主控轻量清醒**：主控（如 Gemini Neon / Carbon / Opus）只负责规划、前端/调研分派、审阅 Diff 与最终合入；底层海量的命令执行与试错全部卸载到本地日志文件中，回执硬性压缩至 **`<= 3,500` 字符**。

---

## 核心特性

- **双订阅异构单跳（1-Hop）编排**
  - **主控（Gemini AI Pro）**：需求澄清、自适应规划、写集互斥校验、热点文件维护与最终合入。
  - **离线执行与终审（Codex CLI / Sol 6.2）**：多文件后端逻辑、算法、跨文件重构、离线单测自愈与只读高推理交叉终审（`codex_review`）。
  - **原生辅助子代理（Gemini Subagents）**：只读代码库调研（Flash）与前端/UI/CSS 交互实现（Neon / Flash）；支持在侧栏 `QUOTA → Policy` 中自由配置 Codex 与 AGY 的低额度百分比阈值（`Low / Crit %`）及各自对应的低额度降级子代理模型（Master 主控模型仍由用户在 AGY 内自主切换）。
- **驯服 Sol 6.2 与双端高缓存**
  - 字节级恒定反防御前缀 + Closed-World 任务契约（基于文件路径与行号）。
  - `workspaceHash + scopeKey` 线程复用（6 轮 / 30 分钟 / 切模自动无损轮转并附交接卡），典型同域续跑缓存命中率可达 **95%+**。
  - `no_op_refusal` 自动识别（最多同线程轻推 1 次）+ 单任务 **2 轮止损**（`ESCALATE_TO_MASTER`）+ 429 自动熔断降级。
- **原生侧栏控制台（`aux_pane` · MCP App）**
  - 右侧边栏 `+ / Plugins` 菜单直接打开 **`codex-orchestrator`** 面板（SEP-1865 单文件 HTML，兼容 `default-src 'none'` CSP 与明暗主题切换）。
  - 支持一键 ChatGPT OAuth / Device Code 登录、自动探测各模型真实思考强度（`Auto` 由主控按任务自动决策，或手动锁定 `Low` / `Med` / `High` / `XHigh` / `Max` / `Ultra`）、剩余百分比 5h/周额度条（`100% → 80%`）与 Prompt Cache 命中率监控、全控件悬浮提示、可读 Markdown 运行报告（点击 `RECENT` 直达 `.md` 报告）与 `[Diff]` 原生 `fileView`、以及底部折叠式插件更新/卸载命令复制抽屉。
- **跨平台零端口 & 一键生命周期管理**
  - 纯 ESM Node.js（`>= 20`），零原生 C++ 依赖、零 HTTP 监听端口、零常驻守护进程，Windows / WSL / Linux / macOS 行为一致。
  - 内置交互式终端菜单（`npm run plugin`）与全自动命令行工具（支持安装、毫秒级增量更新、状态诊断与安全卸载）。

---

## 前置条件

| 依赖项 | 最低要求 | 说明 |
| :--- | :--- | :--- |
| **Node.js** | `>= 20.0.0` | 用于运行 Stdio MCP Bridge 与生命周期管理脚本 |
| **Git** | `>= 2.30` | 用于无副作用基线快照（`git stash create`）与隔离 `git worktree` 3-way 合入（非 Git 目录亦自动回退为文件快照比对） |
| **官方 Codex CLI** | 最新版 `@openai/codex` | 安装命令：`npm i -g @openai/codex`（已验证兼容 `0.173.0`） |
| **Antigravity** | 支持 Plugin / Hooks / MCP Apps | 需要使用单模型对话模式启动 `/codex` |

---

## 安装与生命周期管理

### 1. 克隆仓库并一键启动交互式面板（推荐）

```bash
git clone https://github.com/TfiyuenLau/agy-codex-orchestrator-plugin.git
cd agy-codex-orchestrator-plugin
npm run plugin
```

也可直接调用平台封装脚本：
- **Windows (PowerShell)**：`.\scripts\install.ps1`
- **macOS / Linux / WSL**：`./scripts/install.sh`

交互式面板会自动检测本机环境（Node / Git / Codex CLI 登录态 / UI 构建产物 / AGY 挂载状态），提供安装、增量更新、切换挂载模式、体检与卸载向导。

### 2. 常用直达命令（CLI / CI 友好）

| 命令 | 等价调用 | 功能说明 |
| :--- | :--- | :--- |
| `npm run plugin` | `node scripts/manage.mjs` | 打开交互式管理菜单 |
| `npm run plugin:install` | `node scripts/manage.mjs install` | 按需构建 UI，提取纯净运行时文件挂载至 `~/.gemini/config/plugins/codex-orchestrator/`，安装生产依赖，运行严格校验并自动热刷新 AGY MCP |
| `npm run plugin:update` | `node scripts/manage.mjs update` | **秒级增量更新**：仅拷贝变更文件、清理遗留旧文件、`src/` 变动时自动重编 UI、`package-lock.json` 未变时跳过 `npm ci`，并自动触发 `RefreshMcpServers` |
| `npm run plugin:status` | `node scripts/manage.mjs status` | 查看当前挂载模式（`copy` / `dev-link`）、版本、路径及源仓库是否有未同步更新（支持 `--json`） |
| `npm run plugin:doctor` | `node scripts/manage.mjs doctor` | 全链路体检：Node / npm / Git / Codex CLI 登录态 / 运行时完整性 / 零 `rules/AGENTS.md` 红线 / `agy plugin validate --strict` |
| `npm run plugin:uninstall` | `node scripts/manage.mjs uninstall` | 安全卸载插件；**默认保留** `$PLUGIN_DATA` 历史配置、线程与日志（如需彻底清空请追加 `--purge-data`） |

### 3. 两种挂载模式对比

- **标准拷贝模式（`--mode=copy`，默认推荐）**
  ```bash
  npm run plugin:install
  ```
  仅将纯净运行时文件（`plugin.json`、`assets/logo.svg`、`mcp_config.json`、`hooks.json`、`skills/`、`agents/`、`bridge/*.mjs`、`bridge/driver/`、`bridge/hooks/`、`bridge/ui/dist/console.html` 及生产依赖）写入 `~/.gemini/config/plugins/codex-orchestrator/`（Windows 为 `%USERPROFILE%\.gemini\config\plugins\codex-orchestrator\`），自动绕开 AGY 扫描器跳过 Windows Junction 的限制。
- **零拷贝开发模式（`--mode=dev-link`）**
  ```bash
  node scripts/manage.mjs install --mode=dev-link
  ```
  在 `~/.gemini/config/plugins.json` 中无损追加指向本仓库的 `entries`（完整保留已有条目与 `inherits`），并在切换模式时自动清理另一侧旧挂载，杜绝同名插件冲突。

---

## 日常使用指南

### 第一步：登录 Codex 与打开侧栏控制台
1. 在 Antigravity 右侧边栏点击 **`+` / Plugins** 菜单，选择 **`codex-orchestrator`** 打开控制台。
2. 若状态栏显示 `Auth Required`，点击 **`Sign in with ChatGPT`** 完成官方 OAuth2 PKCE 授权（无桌面浏览器环境会自动展示 Device Code；也可提前在终端运行 `codex login`）。
3. 在面板中选择期望的 Codex 模型（如 `gpt-6.2-sol`）与思考档位：默认 **`Auto`** 由主控代理按任务复杂度与剩余额度自动选择档位，也可手动锁定模型支持的任意档位（如 `Low` / `Med` / `High` / `XHigh` / `Max` / `Ultra`），修改即刻落盘至 `$PLUGIN_DATA/config.json`。

### 第二步：在单模型对话中启用 `/codex`
1. 新建或打开一个 **单模型对话**（例如 Gemini Neon / Carbon / Claude Opus — **切勿**在原生 Orchestrator 或活跃 `/swarm` 会话中使用）。
2. 输入 `/codex` 加你的开发目标即可解锁当前会话：
   ```text
   /codex 在 src/queue/ 实现增量同步队列与离线单测，并在 src/ui/ 新增状态面板
   ```
3. 同一对话的后续多轮追问**无需重复输入 `/codex`**，会话锁会自动保持。
4. 需要回归纯单模型对话时，输入 `/codex-off` 即可立即关闭当前会话锁。

### 第三步：任务如何自动分流？

| 任务类型 | 自动路由目标 | 隔离与验证方式 |
| :--- | :--- | :--- |
| 需求澄清、规划、单文件 `< 40 LOC` 小改、热点配置、装包与 Git 提交 | **Master 主控直办** | 主工作区直接处理 |
| 跨目录只读代码库梳理、接口/调用链摸底 | **Gemini 原生调研子代理**（`repo-researcher`） | `inherit` 只读契约，响应式唤醒 |
| 前端 UI / CSS / 交互组件、可视化面板 | **Gemini 原生前端子代理**（`define_subagent` 写权限） | 写集互斥，直接享受主工作区预览 |
| 多文件后端逻辑、算法、跨文件重构、离线单测自愈 | **Codex 离线子代理**（`codex_dispatch` / `codex_run`） | 隔离 `git worktree` + `git apply --3way` 先审后合 |
| 安全边界 / 核心架构合并前高危终审 | **Codex 只读审阅**（`codex_review`，`effort: "high"`） | `read-only` 沙箱，最多 1~2 轮 |

---

## 架构设计与安全边界

```mermaid
flowchart TB
    U["用户（单模型对话输入 /codex · 右侧栏打开 codex-orchestrator）"]

    subgraph CTRL["Antigravity 控制面（Gemini AI Pro）"]
        M["单模型主控\n澄清 / 规划 / 写集互斥拆单 / Diff 审阅与合入"]
        SK["skills/codex/SKILL.md\n仅 /codex 解锁后按需加载（平时 0 常驻 Rules）"]
        HG["Lifecycle Hooks (hooks.json)\nPreInvocation: /codex 锁与 Orchestrator/Swarm 排斥\nPreToolUse: 仅允许已解锁主会话调 codex_*\nPostToolUse + PostInvocation: 0 Token user_markdown 进度\nStop: 未回收任务 / 待合入 Worktree 防漏提醒"]
        M -.-> SK
        M -.-> HG
    end

    subgraph GEM["Gemini 原生子代理（AGY 内置）"]
        G_RES["repo-researcher（只读调研）"]
        G_UI["前端 / UI 专精（写集互斥）"]
    end

    subgraph BRIDGE["跨平台 Stdio MCP Proxy（bridge/ · 零端口）"]
        MCP["server.mjs\n5 模型工具 + codex_ui_open + 4 App 隐藏工具"]
        ST["state-store.mjs\n$PLUGIN_DATA 原子 JSON 与 metrics.jsonl"]
        GP["guard-policy.mjs\n恒定反防御前缀 · 1 次轻推 · 2 轮止损"]
        WT["worktree-manager.mjs\ngit stash create · 隔离 Worktree · 3-way 合入"]
        SUM["summarizer.mjs\n全量 .log/.diff 落盘 · <=3.5KB 回执 · <=240B 心跳"]
        DRV["driver/（app-server 主驱动 · exec --json 备驱动）\n严格离线 workspace-write / read-only"]
        MCP --> ST
        MCP --> GP --> WT --> DRV --> SUM
    end

    UI["侧栏 MCP App (aux_pane · ui://codex/console.html)\n单次 app_get_state · 3s/0s 自适应轮询 · Shimmer · fileView"]

    U <--> M
    M <-->|"invoke_subagent / send_message"| GEM
    M <-->|"Stdio MCP (<=45s 等待上限)"| MCP
    U <-->|"0 主模型 Token"| UI
    UI <-->|"postMessage -> app_*"| MCP
    UI -.->|"toggle-aux-pane (fileView)"| U
```

### 合规与安全红线
1. **100% 官方链路鉴权**：仅调用官方 `@openai/codex` CLI 与 `codex login`（OAuth2 PKCE / Device Code），**绝不**读取/解析 `auth.json` 凭据、**绝不**抓取网页 Cookie、**绝不**走第三方反代。
2. **离线沙箱硬约束**：Codex 执行强制 `sandbox: workspace-write` + `network_access: false` + `approval_policy: never`（禁止联网、禁止装包、禁止 `git commit/push`），遇到缺依赖或外部服务立即返回结构化 `BLOCKER:` 交由主控在用户许可下处理。
3. **单跳防套娃**：`pre-guard.mjs` 仅放行已解锁主控会话的 `conversationId`，所有 Gemini 子代理在物理层面均无法调用 `codex_*` 工具。

---

## 开发、构建与测试验证

在仓库根目录或 `bridge/` 目录下执行：

```bash
# 仓库根目录
npm run build:ui        # 使用 esbuild 重建单文件 bridge/ui/dist/console.html
npm test                # 运行全部 node:test 自动化测试套件
npm run plugin:doctor   # 运行严格插件校验与环境检查
```

### 测试套件说明（`bridge/test/` · 57/57 通过）

| 测试文件 | 覆盖范围与验证意义 |
| :--- | :--- |
| [`core.test.mjs`](bridge/test/core.test.mjs) | 跨平台路径边界防逃逸、Windows junction 链接、原子 JSON 存储隔离、恒定反防御前缀、`no_op_refusal` 1 次轻推与 2 轮止损、6 轮/30 分钟/切模轮转、`<=3500` 字符（含审阅模式 2400 字符摘要）回执裁剪 |
| [`worktree.test.mjs`](bridge/test/worktree.test.mjs) | 真实 Git 仓库 `git stash create` 留底、脏基线 Worktree 与 `node_modules` 链接、未跟踪文件 diff、`git apply --3way` 合入与冲突保留现场；以及非 Git 目录下基于基线快照的增删改 diff 识别 |
| [`driver.test.mjs`](bridge/test/driver.test.mjs) | `app-server` NDJSON 握手/多轮 token 增量/`rate_limits`/中断/429 透传、`exec --json` 回退、`DriverManager` 自动降级，以及针对本机 `codex app-server` 的只读真实握手冒烟 |
| [`hooks.test.mjs`](bridge/test/hooks.test.mjs) | 真实子进程测试全部 5 个 Hook：正常对话毫秒级空返、原生 Orchestrator 与活跃 `/swarm` 排斥、已收尾历史 `/swarm` 与正文提及误判防护、同轮 `PreInvocation` 去重、子代理 `codex_*` 物理拦截与 `Stop` 防漏检查 |
| [`mcp-server.test.mjs`](bridge/test/mcp-server.test.mjs) | 真实 Stdio JSON-RPC 客户端联调：Stdout 通道纯净度、10 个工具与 `aux_pane` 入口元数据校验、`ui://codex/console.html` 资源读取、`state.plugin` 生命周期元信息及完整异步派活-回收-合入闭环 |
| [`manage.test.mjs`](bridge/test/manage.test.mjs) | `scripts/manage.mjs` 全流程实测：纯净运行时拷贝、跳过重复 `npm ci` 的增量更新、过期残留文件清理、默认保留数据与 `--purge-data` 卸载、非破坏性 `dev-link` 注册以及 `agy plugin validate --strict` 零告警验证 |
| [`ui-and-plugin.test.mjs`](bridge/test/ui-and-plugin.test.mjs) | 单文件 UI 包体积（`<200KB`）、严格 CSP（零外链）、零 Emoji、零 `sidecar://`、零浏览器存储、SEP-1865 变量回退、`assets/logo.svg` 校验及零 `rules/AGENTS.md` 红线审计 |

---

## 仓库结构与设计文档

```text
codex-orchestrator/
├── package.json                       # 根目录生命周期与测试快捷脚本
├── plugin.json                        # AGY 插件清单（含 logo: assets/logo.svg）
├── assets/logo.svg                    # 明暗主题自适应插件图标
├── mcp_config.json                    # Stdio MCP 配置 (${PLUGIN_ROOT} / ${PLUGIN_DATA})
├── hooks.json                         # 5 个生命周期 Hook 绑定
├── scripts/
│   ├── manage.mjs                     # 跨平台零依赖 TUI / CLI 生命周期管理器
│   ├── install.ps1 / install.sh       # PowerShell / POSIX 一键入口
├── skills/codex/SKILL.md              # 按需加载的异构编排规范（无常驻 rules/）
├── agents/                            # 静态 Gemini 子代理模板（repo-researcher / frontend-ui）
├── bridge/                            # 纯 ESM Node.js >=20 MCP 服务、双驱动、Hook 与 UI
└── docs/                              # 架构设计蓝图与原生机制研究文档
```

<details>
<summary>点击展开完整设计文档索引（<code>docs/</code>）</summary>

| 文档 | 说明 |
| :--- | :--- |
| [`docs/codex_orchestrator_blueprint.md`](docs/codex_orchestrator_blueprint.md) | 早期架构工程蓝图：三足鼎立定位、9 项锁定决策、Hooks 隔离与双驱动规范 |
| [`docs/00-architecture-synthesis-and-transplant-plan.md`](docs/00-architecture-synthesis-and-transplant-plan.md) | 架构综合与演进总纲：Orchestrator / `/swarm` 移植舍弃矩阵与异构编排方案 |
| [`docs/01-agy-swarm-analysis.md`](docs/01-agy-swarm-analysis.md) | AGY 原生 `/swarm` 协议、状态机与 `swarm_board` 源码机制拆解 |
| [`docs/02-agy-orchestrator-and-subagent-analysis.md`](docs/02-agy-orchestrator-and-subagent-analysis.md) | AGY 原生 Orchestrator-Executor 两阶段协同与 Subagent 响应式唤醒解析 |
| [`docs/03-agy-ui-and-subagent-ux-analysis.md`](docs/03-agy-ui-and-subagent-ux-analysis.md) | Sidecar vs. MCP App 对比、5 层混合可观测性与侧栏精炼规范 |
| [`docs/04-heterogeneous-subagent-architecture.md`](docs/04-heterogeneous-subagent-architecture.md) | Codex 离线族与 Gemini 原生族统一路由、写集互斥、双订阅配速与三端缓存保护 |

</details>

---

## 常见问题（FAQ）

- **在已有过历史 `/swarm` 的对话里还能开 `/codex` 吗？**
  可以。`session-gate.mjs` 会读取 `.system_generated/swarm/members.json` 与 `board.jsonl` 的真实状态：只要之前的 Swarm 已全部结束（所有任务型 Worker 已 `kill` 或 Coordinator 已发布 `[done]`），即可直接解锁 `/codex`；只有存在真实运行中或未收尾的 Swarm 时才会拦截保护。
- **改完插件源码后需要重装或重启吗？**
  在仓库根目录执行 `npm run plugin:update` 即可在毫秒级完成增量同步并自动刷新 AGY MCP Server；若不在 AGY 终端内运行，同步后在 Antigravity 的 **MCP Servers** 设置中重启一次 `codex-orchestrator_codex-bridge` 即可生效。
- **为什么卸载默认不删 `$PLUGIN_DATA`？**
  `$PLUGIN_DATA` 中保存了你的模型偏好、历史运行日志（`runs/*.log` / `.diff`）以及 5h/7d 统计指标（`metrics.jsonl`）。默认保留便于重装或版本升级；若需彻底清理，请在命令行执行 `npm run plugin:uninstall -- --purge-data` 或在交互菜单中选择清除。
