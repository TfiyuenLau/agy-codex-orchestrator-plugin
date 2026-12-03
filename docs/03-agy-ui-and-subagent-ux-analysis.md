# AGY 原生 UI 体系与 Subagent 交互体验深度分析（`03-agy-ui-and-subagent-ux-analysis.md`）

> [!NOTE]
> 本文严格基于 Antigravity 内建插件与官方文档源码撰写，所有 Token、API、Schema 与行为边界均直接核验自以下内建文件及 `codex_orchestrator_blueprint.md`（v4.1）：
> - `builtin/skills/mcp-app-development/SKILL.md`
> - `builtin/skills/ui-plugin-navigation/SKILL.md`
> - `builtin/skills/agy-customizations/docs/hooks.md`
> - `builtin/skills/generative_ui/SKILL.md`
> - `builtin/skills/antigravity_guide/references/app.md`
> - `builtin/plugins/swarm/sidecars/swarm_board/`（`sidecar.json`、`README.md`、`index.html`、`main.mjs`、`board_cache.mjs`、`app.js`、`hive.js`、`styles.css`、`hive.css`）

---

## 1. AGY 原生 Swarm UI（`swarm_board`）与 MCP Apps（`ext-apps`）UI 架构精确拆解

Antigravity 的扩展侧栏（Auxiliary Pane，`aux_pane`）同时支持两套官方 Web UI 承载机制：**Sidecar Web UI**（以官方内置 `swarm_board` 为标杆）与 **MCP Apps**（基于 SEP-1865 `@modelcontextprotocol/ext-apps`）。两者共享相同的极简工业视觉哲学与宿主主题同步目标，但在进程模型、通信总线、Token 命名空间和安全沙箱上存在本质差异。

### 1.1 双轨 UI 承载架构全景图

```mermaid
flowchart TB
    subgraph HOST["Antigravity 宿主（IDE / Antigravity 2.0 桌面端）"]
        CONV["主对话流 Chat Canvas\n(原生 Step / Subagent 卡片 / user_markdown / Inline Embed)"]
        AUX["右侧辅助栏 Auxiliary Pane (aux_pane)"]
        PRELOAD["Sidecar 注入层 /preload.js\n(同步 --background/--foreground 等宿主 CSS 变量 + window.sidecar SDK)"]
        EXTBRIDGE["MCP Apps Host Bridge\n(postMessage JSON-RPC + hostContext.styles.variables)"]
    end

    subgraph SIDECAR_PATH["路径 A：Sidecar Web UI（如 swarm_board）"]
        SC_CFG["sidecar.json\n(has_web_ui: true, SIDECAR_UI_ENTRYPOINT_AUX_PANE)"]
        SC_SRV["Node.js 独立后台进程 main.mjs\n(SidecarApp HTTP Server, restart_policy: always)"]
        SC_POLL["浏览器端轮询 GET /api/swarm\n(1.5s 活跃 / 3s 空闲 / 60s 隐藏保活)"]
        SC_FS["只读本机状态文件\n(board.jsonl / members.json / view.json / transcript.jsonl)"]
        SC_CFG --> SC_SRV
        SC_SRV --> SC_FS
        SC_POLL <-->|"HTTP JSON + ETag + Delta"| SC_SRV
    end

    subgraph MCP_PATH["路径 B：MCP Apps（SEP-1865 / codex-orchestrator 目标路径）"]
        MCP_META["Tool _meta.com.google.antigravity/ui\n(entrypoints: aux_pane / global, resourceUri: ui://...)"]
        MCP_RES["MCP Server Resource\n(text/html;profile=mcp-app, 单文件内联 HTML <= 10 MiB)"]
        MCP_IFRAME["隔离 Origin Iframe (CSP: default-src 'none')\n(@modelcontextprotocol/ext-apps App SDK)"]
        MCP_TOOLS["App-Only 隐藏工具 (visibility: ['app'])\n(app_get_state / app_set_preferences / app_control)"]
        MCP_META --> MCP_RES
        MCP_RES --> MCP_IFRAME
        MCP_IFRAME <-->|"app.callServerTool() <= 4 并发"| MCP_TOOLS
    end

    PRELOAD --> SC_POLL
    SC_POLL --> AUX
    EXTBRIDGE <--> MCP_IFRAME
    MCP_IFRAME --> AUX
    MCP_IFRAME -.->|"toggle-aux-pane (fileView)"| AUX
    CONV -.->|"sidecar:// 药丸 (仅 Sidecar)"| AUX
    CONV -.->|"调用带 aux_pane 入口的 MCP 工具自动打开/刷新"| AUX
```

### 1.2 样式 Token 体系与深浅色主题自适应

两套架构均坚持**“宿主 Token 驱动 + 零硬编码主题色 + 本地安全 Fallback”**原则，但 CSS 变量名体系不同，切勿混用：

#### A. Sidecar（`swarm_board`）Token 映射表（由 `/preload.js` 注入 `:root`）

| 语义层级 | 宿主注入 Token（`THEME_TOKENS` 20 项） | `swarm_board` 本地映射变量 | 浅色 Fallback | 深色覆盖（`:root[data-theme="dark"]`） | 用途约束 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **背景表面** | `--background` | `--sw-bg` | `#f7f7f8` | 由宿主注入 | 页面与粘性顶栏底色 |
| **卡片表面** | `--card` | `--sw-card` / `--o2-card` | `#ffffff` | 由宿主注入 | 任务卡片、Goal/Running 容器、浮层 |
| **次级表面** | `--secondary` / `--muted` | `--sw-secondary` / `--sw-muted` | `#e6e7e9` / `#eff0f1` | 由宿主注入 | 次级按钮、进度轨道、分段背景 |
| **主前景文本** | `--foreground` / `--card-foreground` | `--sw-fg` / `--o2-fg` | `#1d1f21` | 由宿主注入 | 标题、正文、成员名（**严禁彩色**） |
| **次级/静音文本** | `--secondary-foreground` / `--muted-foreground` | `--sw-fg-2` / `--sw-fg-muted` | `#3d4348` / `#5d676f` | 由宿主注入 | 摘要、时间戳、Tab 未选中态 |
| **极淡/占位符** | `--placeholder` | `--sw-fg-faint` / `--o2-faint` | `#9da5ab` | 由宿主注入 | 等宽时间戳、空态图标、虚线框 |
| **分割线/边框** | `--border` / `--card-border` | `--sw-border` / `--sw-card-border` | `rgba(0,0,0,0.08)` / `0.1` | 由宿主注入 | 卡片描边、顶栏底线 |
| **主强调色** | `--primary` / `--primary-foreground` | `--sw-primary` / `--sw-primary-fg` | `#007acc` / `#ffffff` | 由宿主注入 | **严格克制**：仅用于“与你相关”和 `:focus-visible` |
| **错误色** | `--error` | `--sw-error` / `--o2-bad` | `#cb3d3d` | 由宿主注入 | 失败、Stuck、系统级告警 |
| **状态补充色** | *(宿主无对应 Token)* | `--sw-success` / `--sw-warning` | `#63984f` / `#bca136` | `#7aae66` / `#cab43e` | 仅用于 6–8px 状态圆点与徽标 |
| **混合衍生色** | *(CSS `color-mix` 动态推导)* | `--sw-hover` / `--sw-press` / `--sw-fill` / `--sw-field` / `--sw-line` | `fg` 5% / 9% / 6% / 4.5% / 8% | `fg` 6% / 11% / 8% / 6.5% / 8% | 悬停态、输入框底色、徽标背景 |
| **字体家族** | `--font-family` / `--editor-font-family` | `--sw-font` / `--sw-mono` | `Google Sans Flex` / `Google Sans Code` | 同左 | 正文 `ROND 0, wdth 92`；标题 `ROND 20, wdth 100` |

* **主题自动判别机制（`app.js` `syncScheme()`）**：`preload.js` 仅把颜色值写到 `:root` 内联 `style` 上，未必带 `data-theme`。`swarm_board` 通过在 DOM 挂载不可见探针读取 `getComputedStyle(probe).color`（`var(--background)`），计算 WCAG 相对亮度 $L = 0.2126R + 0.7152G + 0.0722B$，以 $L < 0.5$ 判定 `dark`/`light` 并写入 `document.documentElement.dataset.theme`，同时用 `MutationObserver` 监听 `document.documentElement` 的 `style` 属性变化实时同步给内置 `NarratorFrameHost`（`postTheme()`）。

#### B. MCP Apps（`@modelcontextprotocol/ext-apps`）标准 Token 表（由 `hostContext.styles.variables` 注入）

| 类别 | 规范 Token 名称（SEP-1865 + AGY 实现） | 适用组件与行为说明 |
| :--- | :--- | :--- |
| **背景色** | `--color-background-{primary,secondary,tertiary,inverse,disabled,info,danger,success,warning}` | 主画布用 `primary`，卡片/分区用 `secondary`/`tertiary`，语义提示条用 `info`/`danger`/`success`/`warning` |
| **文本色** | `--color-text-{primary,secondary,tertiary,inverse,info,danger,success,warning,disabled}` | 标题与主指标用 `primary`，指标标签/次要时间用 `secondary`/`tertiary`，语义状态文本直接取对应语义色 |
| **边框色** | `--color-border-{primary,secondary,inverse,info,danger,success,warning}` | 1px 分割线与卡片边框；语义状态框使用 `info`/`danger`/`success`/`warning` |
| **聚焦环** | `--color-ring-{primary,info,danger,success,warning}` | `:focus-visible` 2px 聚焦轮廓 |
| **排版** | `--font-sans` | 跟随宿主 UI 字体；需在 CSS 中自行声明 `monospace` 栈及所有变量的 fallback 值（缺失的 Token 会被宿主省略） |
| **SDK 同步** | `applyDocumentTheme(ctx.theme)` + `applyHostStyleVariables(ctx.styles.variables)` | 必须在 `app.connect()` 之前注册 `app.onhostcontextchanged`，并在 `connect()` 后立即用 `app.getHostContext()` 初始化一次（React 可用 `useHostStyles`） |

> [!TIP]
> **避坑对比**：Sidecar 使用 `--background` / `--foreground`（以及 `generative_ui` 在 `<agent-embed>` 中使用的 `--background` / `--card` / `--success` / `--warning`），而 **MCP Apps 必须使用 `--color-background-primary` / `--color-text-primary` 等 `--color-*` 前缀规范变量**。此外，`generative_ui` 明确禁止在 `:root` 声明本地覆盖或引用 `--vscode-*`/`--app-*`，而 MCP Apps 规范**要求**对每个 `var(--color-*, <fallback>)` 提供内联 fallback，以防宿主省略部分可选 Token。

### 1.3 布局层次、响应式尺度与容器差异

1. **排版与空间标尺（`styles.css` & `hive.css`）**：
   * **字号体系**：严格收敛在 11–14px 紧凑阶梯——`--text-2xs: 11px`（标签、胶囊、大写区块头 `letter-spacing: .04em`）、`--text-xs: 12px`（状态元信息、按钮、等宽时间戳）、`--text-sm: 13px`（次级卡片正文、Tab 标签、输入框）、`--text-base: 14px`（消息正文），仅 Goal 标题上探至 `15px`、`18px`。全量数字开启 `font-variant-numeric: tabular-nums` 防止秒数刷新抖动。
   * **4px 网格与居中列**：宽屏侧栏通过 `--col: 760px` 与 `--inline: max(var(--pad-x), calc((100% - var(--col)) / 2))` 自动居中，窄屏（`<= 420px`）缩减 `--pad-x` 至 `14px` 并折叠次要控件；圆角采用 `4px / 6px / 8px / 10px / 12px` 渐进层级。
2. **首屏防闪烁与可见性节流（`index.html` & `app.js`）**：
   * **骨架屏（Skeleton）**：首屏挂载 `#loading`（模拟 Header + 4 Tab + 3 组占位条 + `.skel` 线性渐变扫光），在拿到首个快照前避免空白闪烁。
   * **零尺寸隐藏态感知**：宿主的预热或折叠侧栏 iframe 常将窗口置为 `0x0` 而不触发 `document.hidden`。`swarm_board` 用 `isHidden = () => document.hidden || window.innerWidth === 0 || window.innerHeight === 0` 精确识别，并在隐藏态将轮询降频至 `60s`（或无 Swarm 时直接暂停），唤醒时通过 `visibilitychange` 与 `resize` 立即补偿刷新。
3. **MCP Apps 三种渲染容器行为差异（`mcp-app-development/SKILL.md`）**：

| 维度 | `inline`（对话内嵌） | `aux_pane`（右侧辅助边栏） | `global`（左侧全局导航页） |
| :--- | :--- | :--- | :--- |
| **入口声明** | 工具仅配 `ui.resourceUri` | `entrypoints: [{type: "aux_pane", title}]` | `entrypoints: [{type: "global", title}]` |
| **触发方式** | 对话中每次调用工具渲染一张内嵌卡片 | `+` 菜单手动打开；或工具调用完成后**自动打开/刷新**侧栏 | 左侧全局导航栏打开，工具收到 `{}` 空入参 |
| **尺寸策略** | 默认高 `150px`，Auto-resize 自动增高上限 **`800px`** | **铺满侧栏容器**，忽略应用上报的尺寸 | **铺满主视图容器**，忽略应用上报的尺寸 |
| **`message` / `updateModelContext`** | 可用（绑定所属会话） | 可用（绑定所属会话） | **不可用**（无关联会话，UI 必须检查 `getHostCapabilities()` 并隐藏按钮） |
| **`toggle-aux-pane` (`fileView`)** | 可用 | 可用 | 返回 `{"isError": true}`（无侧栏上下文） |

### 1.4 实时状态与活动可视化（Live Status & Activity Visualization）

`swarm_board` 之所以在不侵入语言服务器私有协议的前提下实现了高度“活起来”的实时状态可视化，依赖以下四层协同机制：

1. **状态机判定（`main.mjs` `statusOf()` & `board_cache.mjs`）**：
   * 增量尾读每个成员的 `<appData>/brain/<memberConv>/.system_generated/logs/transcript.jsonl`（按 `inode + size + mtime + 头尾 64B 锚点` 做 $O(\Delta)$ 追尾，`>256KB` 冷启动采用倍增 EOF 尾部窗口读取）。
   * 通过 `turnEnded()` 识别当前回合是否已结束：若最后一步是无 `tool_calls` 的 `PLANNER_RESPONSE`，或是一批包含 `swarm_wait` 且 `swarm_wait` 结果已为 `DONE` 的工具批次，则为 `waiting`；否则为 `working`（`killed` 优先）。
   * 异常探测（`stepFailure()` & `systemAttention()`）：最后一步为 `ERROR_MESSAGE` 立即报 `error`/`quota`（匹配 `RESOURCE_EXHAUSTED|quota|\b429\b|exhausted your capacity|rate.?limit`）；工具步 `status === "ERROR"` 若持续 60s 未推进则报异常；`working` 状态但 `transcriptMtime` 超过 10 分钟未动则报 `stuck`。
2. **实时活动文本提取（`summarizeLines()`）**：
   * 逆序扫描当前回合的 `PLANNER_RESPONSE`：优先取最后一个工具调用的 `args.toolSummary` / `args.toolAction`（或映射 `read_file`/`write_file`/`edit_file` 为 `Read/Write/Edit <basename>`、`code_search` 为 `Search <Query>`），若无工具调用则提取 `thinking` 中最后一个加粗标题 `**Heading**`（`activityKind: 'tool' | 'thinking'`，thinking 态斜体显示）。
   * **Turn 边界洁癖**：遇到 `USER_INPUT` 或上一轮 `swarm_wait` 即停止回溯，防止把上一轮的 `"Waiting for posts"` 误显示为新轮次活动。
3. **无跳闪微光动画（Shimmer）与状态视觉原语**：
   * **`.animate-shimmer-text`（`styles.css` & `hive.js`）**：用 `mask-image` 300% 宽度线性渐变在 `1900ms` 内自右向左扫过文字透明度（`0.45 → 1 → 0.45`）。由于快照每 1.5s 重绘 DOM，`hive.js` 巧妙使用 `style="animation-delay:-${Date.now() % 1900}ms"` 将动画相位锚定在系统墙钟上，使多次重绘间微光连续无缝滑动！同时通过 `@media (prefers-reduced-motion: reduce)` 回退为静态静音灰。
   * **状态圆点与呼吸波纹**：顶栏 `.live-dot`（6px 圆点 + `2.4s` `ping` 扩散波纹；断连切 `.stale` 琥珀色停振）；成员与任务行使用 7–8px 实心/空心圆点（`working` 绿/蓝、`waiting` 琥珀/空心、`stuck/error` 红）；运行中任务项左侧使用 14px 纯 CSS 旋转缺口圆环 `.o2-ti.running`（`1.2s linear infinite`）。
   * **微缩数据可视化**：`progressCard` 使用 18×18 SVG 多段环形图 `ringSvg`（`done`/`running`/`blocked` 分别映射 `stroke-dasharray` 弧段，全完成变绿色 `✓` 圆徽）；线程卡片右侧配 26×4px 分段微条 `miniBar`；单个任务带 `22×3.5px` 进度胶囊 `o2-tprog`。

### 1.5 零 Emoji 极简视觉语言与源码核验观察

`swarm_board` 在 `styles.css` 顶部确立了明确的视觉原则：**"The language is monochrome: names in plain foreground, metadata in muted-foreground, --primary only for 'this is about you' and focus."**
* **图标与排版规范**：全部功能图标采用手写内联 `16×16` SVG（`fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round`），不引入重型图标库、不使用彩色装饰 Emoji。
* **源码实测中的历史细节**：尽管整体遵循无 Emoji 风格，核验 `index.html` 与 `app.js` 可见 `#ov-footer` 仍残留 `💡`（`aria-hidden="true"`）以及 `#ov-system` / `narrator_bootstrap.js` 中的 `⚠` / `◉` / `💬` 符号，此外 `hive.js` 在 Canvas 上以 `22×18` 整数倍像素艺术渲染“蜜蜂”作为 Swarm 隐喻。
* **对 `/codex` 的启示**：`/codex` 作为面向后端/架构/CLI 控制的严肃工程控制台，应执行比 `swarm_board` 更彻底的**零 Emoji 极简规范**——既不需要像素蜜蜂吉祥物，也不使用 `💡`/`⚠`/`💬` 等字符符号，全部状态仅由 **6px 语义圆点 + 16px 线性 SVG 图标 + `tabular-nums` 等宽指标 + 1px `color-mix` 边框**构成，保证与 AGY 宿主侧栏 100% 原生融合。

---

## 2. `/codex` 实现 AGY 原生 `"await subagent"` 状态指示与实时工作内容的深度可行性分析

用户希望在 `/codex` 工作流中，无论是调度 Gemini 原生子代理还是调度 Codex MCP Worker，主对话界面与侧栏都能具备类似 AGY 原生的 **`"await subagent"` 状态提示**以及**实时子代理工作内容展示**。下面严格区分“AGY 原生支持”与“不可伪造的封闭边界”，给出可落地的工程路径。

### 2.1 能力边界诚实评估：什么原生支持，什么无法伪造？

> [!IMPORTANT]
> **结论先行：AGY 对话流中的内置 `"await subagent"` / Subagent 折叠卡片是运行时针对原生子代理步骤类型渲染的封闭宿主组件，外部 MCP 工具无法通过任何公开 API、Hook 或 `_meta` 字段去“冒充”或写入该内置卡片。**

| 能力诉求 | Gemini 原生子代理（`define_subagent` / `invoke_subagent`） | Codex MCP 子代理（`codex-bridge`） | 依据与边界说明 |
| :--- | :--- | :--- | :--- |
| **AGY 对话流原生 Subagent 卡片 / `"await subagent"` 态** | **100% 原生自动获得** | **不可直接伪造** | AGY 运行时仅为内置 `invoke_subagent` 步骤类型与内部 subagent 协调器渲染原生 Subagent 卡片及 `Subagents` 辅助视图；`call_mcp_tool` 仅渲染通用 MCP 工具调用块 |
| **对话流顶部实时呼吸工作状态短语** | 原生支持 | **100% 原生支持（通过 `update_focus`）** | 主控调用 AGY 内置工具 `update_focus({focus: "..."})` 即可更新对话折叠区顶部实时状态短语（官方建议多步任务 3–8 词现在分词） |
| **对话流结构化步骤进度 Checklist** | 原生支持 | **100% 原生支持（通过 `update_steps`）** | 主控调用 `update_steps({steps: [...]})` 原生渲染可实时更新的进度清单（`in_progress`/`done`/`failed`），清晰标明正在等待哪个子任务 |
| **对话流内联子代理实时工作摘要（对主模型 0 Token 污染）** | 不需要（原生卡片已覆盖） | **原生 Hook 支持（`metadata.user_markdown`，仅轮次边界触发）** | `hooks.md` 明确支持在 `SessionStart`/`PreInvocation`/`PostInvocation` 注入 `systemMessage: {systemMessage: "", metadata: {user_markdown: "..."}}`，UI 内联渲染 Markdown 而主模型不可见；**局限**：Hook 仅在模型调用前后同步触发，无法在单次工具阻塞中途流式推送 |
| **工具调用中途的毫秒/秒级内部日志流** | AGY 内部 transcript 实时落盘 | **侧栏 MCP App (`aux_pane`) + `toggle-aux-pane` (`fileView`) 完整覆盖** | 主对话流受限于 MCP 同步工具调用模型无法在单次 `codex_collect` 阻塞中更新卡片；但 `aux_pane` 可 3s 轮询 `$PLUGIN_DATA/active-jobs/<convId>.json` 与运行日志，实时展示阶段、已改文件、耗时及 Shimmer 动作，且可一键在侧栏原生 `fileView` 打开实时 `.log` / `.diff` |

### 2.2 路径一：Gemini 原生子代理的 100% 原生体验路径

当 `/codex` 在异构编排中将前端 UI、CSS 交互或轻量只读代码库调研分派给 Gemini 子代理（如 Neon 或 Flash）时：
1. 主控通过 `define_subagent` / `invoke_subagent` 派发任务（可同步并行派发，或与 `codex_dispatch` 并行）。
2. AGY 宿主自动在对话画布中渲染原生子代理步骤卡片与等待/运行态指示，并在 `Antigravity 2.0` 的 HTML Auxiliary Pane（`Subagents` 视图）中纳入监管。
3. 依托 AGY 的**被动唤醒（Reactive Wakeup）**机制，主控无需轮询子代理状态；若此时主控还同时在等待后台 Codex 任务，可调用 `update_focus` + `update_steps` 将两者统一呈现在用户视野中。

### 2.3 路径二：Codex MCP 子代理的五层原生/混合可观测架构

针对 `codex-bridge` MCP Worker，为了在不破坏 1 跳上下文纯净度与 Prompt Cache 的前提下，向用户交付接近原生 `"await subagent"` 的可视化体验，采用**五层官方原语组合方案**：

1. **第 1 层：`update_focus`（实时活动焦点指示）**
   * 在 `SKILL.md` 中约定：主控每次调用 `codex_dispatch` 触发非秒级任务或进入 `codex_collect` 等待窗口前，并行调用 `update_focus`（例如 `"Awaiting Codex worker: backend-sync"` 或 `"Verifying Codex unit test fixes"`）。
   * 该调用在工具发起当轮即刻更新 AGY 对话区状态摘要，不增加额外对话轮次（`update_focus` 说明明确建议与阶段首个工具调用并行发起）。
2. **第 2 层：`update_steps`（原生 Checklist 进度同步）**
   * 对包含 3 个以上阶段的混合任务（如 `Dispatch Codex backend` → `Build frontend UI` → `Review & merge worktree`），主控在阶段切换时同步调用 `update_steps`，将 Codex 子任务置为 `in_progress`，使用户直观看到当前正处于“等待子代理阶段”。
3. **第 3 层：Hook `metadata.user_markdown`（0 模型 Token 消耗的内联状态卡片）**
   * 依据 `hooks.md` 第 329–335 行：
     ```json
     {
       "injectSteps": [
         {
           "systemMessage": {
             "systemMessage": "",
             "metadata": {
               "user_markdown": "**Codex Worker `backend-sync`** · `verifying` (38s) · 3 files modified · [Open `codex_ui_open` in side pane for live log]"
             }
           }
         }
       ]
     }
     ```
   * **精妙之处**：当 `systemMessage` 为空字符串 `""` 时，**主模型读取到的注入内容为空，不会浪费主模型上下文、也不会污染 Codex/Gemini 前缀缓存**；同时 AGY 宿主会将其直接内联渲染为对话流中的 Markdown 提示（而非可折叠的灰色 `"System Message"` 行）。
   * **工程节流策略**：在 `PostInvocation` Hook 脚本中检测最近一批工具调用是否包含 `codex_dispatch`、`codex_collect`（且返回了 `status: "running"` 心跳）或 `codex_manage`；仅在这些节点读取 `$PLUGIN_DATA/active-jobs/<conversationId>.json` 生成紧凑的 1–2 行状态内联块，普通工具调用 `< 5ms` 返回 `{}`。
   * **诚实标注局限**：由于 AGY Hooks 仅支持同步 `command` 且仅在 `PreToolUse`/`PostToolUse`/`PreInvocation`/`PostInvocation`/`Stop` 边界运行，当主控正阻塞在单次 `codex_collect(waitSec=40)` 内部时，`PostInvocation` 尚未触发；只有当 `codex_collect` 在 40s 超时返回 `~150B` 心跳或提前完工时，Hook 才会在对话流落下一行最新状态。填补这 0–40s 内部空窗的正是第 4 层。
4. **第 4 层：MCP App `aux_pane` 实时作业面板（秒级状态 + Shimmer 活动流）**
   * **自动打开/刷新机制**：依据 `mcp-app-development/SKILL.md` 第 84–87 行，当主控在对话中调用绑定了 `aux_pane` 入口的工具（`codex_ui_open`）时，AGY 可自动在右侧边栏打开该面板（受宿主 auto-open 策略控制），再次调用可刷新面板。建议主控在首次 `codex_dispatch` 时可选触发一次或在 `/codex` 激活提示中引导用户从 `+` 菜单开启。
   * **运行时 3s 轻量轮询**：面板通过 `app.callServerTool({ name: "app_get_state", arguments: {} })` 读取 `$PLUGIN_DATA/active-jobs/<convId>.json` 与运行中 `codex app-server` 的最新结构化事件流（如最新编辑的文件路径、当前运行的命令、已耗时、当前思考/工具阶段 `phase` 与 `liveActivity`），并复用 `swarm_board` 同款 `.animate-shimmer-text` 微光效果单行展示当前动作（对主模型 **0 Token 消耗**）。
5. **第 5 层：`com.google.antigravity/toggle-aux-pane`（原生 `fileView` 直达日志与 Diff）**
   * 当用户点击侧栏 `Active` 或 `Recent` 行上的 `[Log]` / `[Diff]` 按钮时，前端调用：
     ```ts
     await app.request(
       {
         method: 'com.google.antigravity/toggle-aux-pane',
         params: { tabType: 'fileView', uri: `file:///${normalizedPath}` },
       },
       z.object({ isError: z.boolean().optional() }).passthrough(),
     );
     ```
   * AGY 直接在右侧边栏打开原生只读文件标签页展示 `$PLUGIN_DATA/runs/<jobId>.log` 或 `$PLUGIN_DATA/runs/<jobId>.diff`，用户无需离开对话或手翻隐藏目录即可审阅子代理修改的每一行代码与命令输出。

```mermaid
sequenceDiagram
    actor User as 用户
    participant UI_Conv as AGY 主对话流
    participant Master as 单模型主控
    participant Hook as PostInvocation Hook
    participant Proxy as codex-bridge MCP Proxy
    participant Codex as Codex CLI (app-server)
    participant Pane as 右侧栏 MCP App (aux_pane)

    Master->>UI_Conv: update_focus("Awaiting Codex worker: backend-sync") + update_steps(...)
    Master->>Proxy: codex_dispatch(scopeKey, contract)
    Proxy->>Proxy: 写 active-jobs/<convId>.json (status=running)
    Proxy-->>Master: <100ms 返回 {jobId, worktree}
    Proxy->>Codex: 启动/续跑 turn (事件流持续写入 active-jobs & runs/<jobId>.log)

    par 侧栏毫秒/秒级实时可视化（0 主模型 Token）
        loop 仅存在 running 任务时每 3s
            Pane->>Proxy: app.callServerTool("app_get_state")
            Proxy-->>Pane: {phase, liveActivity: "Running vitest...", elapsedSec, changedFiles, diffPath, logPath}
            Pane->>Pane: 渲染 6px 状态点 + Shimmer 活动行
        end
        opt 用户点击 [Diff] 或 [Log]
            Pane->>UI_Conv: com.google.antigravity/toggle-aux-pane (fileView)
        end
    and 对话流内联进度（受控节流）
        Master->>Proxy: codex_collect(jobId, waitSec=40)
        alt 40s 未完工返回心跳 (~150B)
            Proxy-->>Master: {status: "running", phase: "testing", elapsedSec: 40}
            Hook->>UI_Conv: PostInvocation 注入 user_markdown (systemMessage="" 对模型透明)
        else 完工返回 Receipt (<= 3.5KB)
            Proxy-->>Master: {status: "completed", diffStat, verifyResult, logPath}
            Master->>UI_Conv: update_steps(done) + update_focus("Reviewing Codex diff")
        end
    end
```

---

## 3. Sidecar Web UI vs MCP App（`aux_pane`）权衡对比与 v4.1 侧栏 UI 规范验证精炼

### 3.1 Sidecar Web UI 与 MCP App（`aux_pane`）全维度对比

基于 `builtin/plugins/swarm/sidecars/swarm_board/` 与 `builtin/skills/mcp-app-development/SKILL.md` 的实测源码机制，针对 `codex-orchestrator` 的产品形态做如下精确对比：

| 评估维度 | Sidecar Web UI（`sidecars/<id>/sidecar.json`） | MCP App（`ext-apps` · `aux_pane`） | 对 `codex-orchestrator` 的适配性结论 |
| :--- | :--- | :--- | :--- |
| **进程与生命周期** | 由 AGY 独立拉起常驻进程（`restart_policy: "always"`），占用独立 HTTP 端口并自带生命周期日志 | **零额外进程、零端口**；完全复用插件既有的 Stdio `codex-bridge` MCP Server | **MCP App 胜出**：与 v4.1“零端口、零后台守护、Win/WSL/macOS 无防火墙差异”基线 100% 契合 |
| **视图挂载与销毁** | 常驻后台随时服务，`/preload.js` 挂载；需通过 `sidecar://<plugin>/<id>/` 药丸或 `+` 菜单打开 | 从 `+` 菜单打开，或由主控调用带 `aux_pane` 入口的工具触发；**无 `ui/resource-teardown` 事件**，关闭/重载直接销毁 iframe | **需针对性设计**：MCP App 必须将每次模型/档位修改**即时持久化**到 `$PLUGIN_DATA/config.json` |
| **本地持久化与状态读取** | 可直接用 Node.js 后端只读扫描文件系统；前端 `localStorage` 在本地 HTTP origin 可用（iframe 内仍有沙箱降级） | Iframe 运行在**唯一/opaque origin**，**`localStorage`/`IndexedDB`/Cookie 不可用或关闭即丢弃**；所有状态必须存于服务端 `$PLUGIN_DATA` | **MCP App 安全可控**：单源真理统一收敛在 `state-store.mjs`，避免多端状态漂移 |
| **双向操作与安全通信** | 原生设计偏**只读展示**（`swarm_board` 明确零 POST 路由）；若要实现点击登录、切换模型、取消任务、Reset 线程，必须自建 HTTP API + CSRF/鉴权校验 | 原生提供 **`app.callServerTool()`**（经宿主审计的 JSON-RPC，限定调用自身 Server 且 `visibility: ["app"]` 对模型不可见），最大并发 4 个在途请求 | **MCP App 绝对胜出**：双向控制（OAuth 登录、取消任务、清理 Worktree、修改配置）无需额外端口与鉴权胶水 |
| **主模型上下文开销** | 0 Token | `visibility: ["app"]` 工具对主模型完全隐藏，**0 Token**；仅 `codex_ui_open` 占 1 个工具定义（~20 tokens） | 两者均可做到操作交互 0 模型 Token；MCP App 还可按需使用 `app.updateModelContext()` 在用户显式点击时附加上下文胶囊 |
| **外部链接与文件直达** | 支持 `window.sidecar.ui.toggleAuxPane({tabType: 'fileView', uri})` 与 `toggleConversation(convId)` | 支持 `com.google.antigravity/toggle-aux-pane`（`fileView`）与 `app.openLink()`（OAuth 浏览器跳转），并支持 `app.sendMessage()` | **MCP App 覆盖全部核心需求**：日志/Diff 直达与 OAuth 浏览器唤起均为官方规范一等公民 |
| **CSP 与打包形态** | 传统多静态文件目录（`index.html` + `app.js` + `styles.css`），可用外链字体（如 `fonts.googleapis.com`） | 默认 **`default-src 'none'`** 严格 CSP，禁止外链脚本/样式；须打包为**单文件自包含 HTML（`< 10 MiB`）** | **MCP App 更稳健**：零外链依赖，内网/离线/严格企业代理下 100% 正常渲染 |
| **聊天内快捷入口** | 可用 `ui-plugin-navigation` 的 `[Label](sidecar://<id>/)` 药丸引导用户打开 | **无 `sidecar://` 协议**；依赖侧栏 `+` 菜单入口，或工具调用完成后宿主按策略自动打开 `aux_pane` | **关键避坑点**：切勿在 `SKILL.md` 或 Hook 中生成 `sidecar://` 链接指向 MCP App |

**架构裁决**：对于 `codex-orchestrator`，**MCP App（`aux_pane`）是毫无疑问的最优解**。Sidecar 适合需要长时间后台守护、无模型交互、跨会话只读聚合并复用大量本地静态资源的看板（如 `/swarm`）；而 `codex-orchestrator` 本身已拥有 `codex-bridge` Stdio MCP Server，且强依赖“零端口跨平台”、“双向控制（OAuth/模型/档位/取消/Reset）”与“原生文件直达”，使用 MCP App 可以避免维护第二套 HTTP 进程与端口。

### 3.2 对 `codex_orchestrator_blueprint.md` v4.1 侧栏 UI 规范的逐项验证与精炼建议

经对照 AGY 官方实现，v4.1 蓝图第 4 节的核心架构非常扎实，同时有 **5 项关键工程细节**需要基于文档事实予以补强精炼：

#### A. 已验证完全正确的 v4.1 规范（予以确认保留）
1. **单入口约束**：仅注册 `aux_pane`（`title: "Codex"`），不注册 `global` 入口，避免污染左侧导航栏并在无会话上下文时导致 `toggle-aux-pane` 报错。
2. **空入参启动契约**：`codex_ui_open` 所有参数均设为可选，处理 `{}` 空输入并立即返回有效视图数据（符合 `+` 菜单启动规则）。
3. **无 teardown 下的即时落盘**：切换模型/思考档位立即调用 `app_set_preferences` 落盘 `$PLUGIN_DATA/config.json`，不依赖客户端缓存或卸载回调。
4. **`visibility: ["app"]` 隐藏工具隔离**：全部控制台操作工具对主模型不可见，消除模型工具列表膨胀与误触风险。
5. **1 MiB 轨迹限制规避意识**：`codex_ui_open` 仅返回轻量首屏结构或空壳，完整指标与日志预览由 `app_get_state`（`visibility: ["app"]`）按需拉取，不撑爆轨迹步骤。

#### B. 基于官方规范的 5 项精炼升级（v4.1 → v4.1+）

1. **修正并补齐 CSS Token 与 Fallback 规范**：
   * v4.1 第 4.1 节列举的 Token 遗漏了 `--color-background-info` 与 `--color-ring-{primary,info,danger,success,warning}`，且未强调**必须声明 fallback**。
   * 精炼规范：所有样式变量必须写为 `var(--color-text-primary, #1d1f21)` 形式（由 `applyDocumentTheme` 配合 `prefers-color-scheme` 或 `[data-theme="dark"]` 提供暗色 fallback），并补全聚焦态 `--color-ring-primary` 与运行态 `--color-background-info` / `--color-text-info`。
2. **遵守 `app.callServerTool()` 4 并发上限，合并为单次聚合查询**：
   * `mcp-app-development/SKILL.md` 明确规定每个应用**最多同时 4 个 `callServerTool` 在途请求**。
   * 精炼规范：严禁面板拆分请求（如分别调用 `get_auth`、`get_quota`、`get_models`、`get_jobs`、`get_logs`）；所有只读状态必须收敛进**单次 `app_get_state()` 调用**，轮询期间若上一次 `app_get_state` 尚未返回则跳过本次 tick（in-flight guard）。
3. **补强 Active 区域：注入 Shimmer 实时动作行 + `[Diff]` 与 `[Log]` 双原生直达**：
   * v4.1 线框图仅显示 `● backend-sync · verifying · 24s [Cancel]`，未直接展示 Worker 当前在改什么文件或跑什么命令，也缺少待审阅 Diff 的一键直达。
   * 精炼规范：
     * 为每个运行中任务增加一行 **12px 单行省略 + `.animate-shimmer-text`（`1900ms` 墙钟相位对齐）** 的实时活动行（从 `codex app-server` 事件流提取最近工具/命令摘要，如 `Running npm test -- auth` 或 `Editing src/queue/sync.ts`）。
     * 任务完成且存在待回合 Worktree（或刚生成变更）时，同时提供 **`[Diff]`** 与 **`[Log]`** 两个幽灵按钮：后台将 `git diff` 写入 `$PLUGIN_DATA/runs/<jobId>.diff`，点击即调用 `com.google.antigravity/toggle-aux-pane`（`fileView`）在侧栏直接打开原生高亮 Diff/日志页签；若当前宿主不支持该扩展返回 `-32601`，优雅降级提示本地路径并提供复制到剪贴板。
4. **移除所有非 MCP App 交互假设，补齐能力门控与可恢复态交互**：
   * 面板初始化必须检查 `app.getHostCapabilities()`，仅在 `capabilities.openLinks` 存在时渲染 `Sign in with ChatGPT` 的外跳逻辑（无桌面环境或无 `openLinks` 时自动折叠为复制 URL + Device Code 展示）。
   * 严格不在任何引导文案中使用 `sidecar://` 链接；若工具处于 `Cooldown (429)` 或 `Error` 态，在顶部状态条右侧显示 `[Reset]`（调 `app_control({ action: "clear_cooldown" })`）。
5. **补齐混编（Codex + Gemini）最小可观测字段（只读映射）**：
   * 若会话内同时存在通过 `codex-bridge` 派发的 Codex 任务与通过 Hooks/状态记录感知的混合上下文，面板顶部 `Active` 保持以 Codex 任务为主控焦点，同时可简洁标注引擎标签（如 `Codex · isolated`），与主对话流中的 Gemini 原生 Subagent 卡片形成清晰分工、互不重复。

#### C. 精炼后的 v4.1+ 侧栏线框草图（遵循 0 Emoji · Monochrome · 4px 栅格）

```text
┌─────────────────────────────────────────────┐
│ ● Ready   app-server            [↻]         │  ← 6px 绿/琥珀/红点；仅异常/冷却显 [Clear]
├─────────────────────────────────────────────┤
│ MODEL                                       │  ← 11px 大写静音标题 (var(--color-text-tertiary))
│ [ gpt-5.x-codex (sol-6.2)               ▾ ] │
│ EFFORT                                      │
│ [  Auto  |  Low  | (Med) |  High  ]         │  ← 即点即存 app_set_preferences
├─────────────────────────────────────────────┤
│ QUOTA                                       │
│ 5h       ████████░░░░░░░░░░   34% · 2h 14m  │  ← tabular-nums；无官方 rate_limits 时标 Local
│ Weekly   █████░░░░░░░░░░░░░   21% · 4d 09h  │
├─────────────────────────────────────────────┤
│ PROMPT CACHE                                │
│ Session  84.2%        7d Avg  79.6%         │
│ ▅▆▇▇█▇█                                     │
├─────────────────────────────────────────────┤
│ ACTIVE (1)                                  │  ← 条件区：无运行中任务与待清理 Worktree 时隐藏
│ ◌ backend-sync · testing · 24s     [Cancel] │  ← 14px CSS 旋转环 + 耗时；3s 轮询驱动
│   Running vitest src/queue/sync.test.ts     │  ← 12px 单行 Shimmer 微光实时动作 (1900ms 墙钟同步)
│ ⎇ backend-sync · +142 -18   [Diff] [Log] ✕  │  ← 待回合 Worktree：[Diff]/[Log] 调 fileView，✕ 丢弃
├─────────────────────────────────────────────┤
│ THREADS                                     │
│ backend-auth      3/6   86%         [Reset] │  ← scopeKey 轮次/缓存命中率 + 一键重置
│ api-refactor      1/6   71%         [Reset] │
├─────────────────────────────────────────────┤
│ RECENT                                      │  ← 最近 5 条；点击整行直达原生 fileView .log
│ ● backend-auth    28s   86%          2m ago │
│ ● db-migration    41s   79%         18m ago │
│ ○ api-tests       19s   64%          1h ago │
└─────────────────────────────────────────────┘
```

#### D. 精炼后的 `app_get_state` 聚合返回契约（单次请求规避 4 并发限制）

```json
{
  "auth": { "signedIn": true, "mode": "oauth", "pendingUrl": null, "deviceCode": null },
  "driver": { "active": "app-server", "status": "ready", "cooldownUntil": null, "lastError": null },
  "models": { "available": ["gpt-5.x-codex"], "selected": "gpt-5.x-codex", "effort": "medium" },
  "quota": {
    "source": "official",
    "fiveHour": { "usedPercent": 34, "resetsInSec": 8040, "calls": 18, "tokens": 142000 },
    "weekly": { "usedPercent": 21, "resetsInSec": 378000, "calls": 94, "tokens": 890000 }
  },
  "cache": { "sessionHitRate": 0.842, "sevenDayHitRate": 0.796, "dailySparkline": [0.71, 0.76, 0.80, 0.79, 0.84, 0.81, 0.84] },
  "activeJobs": [
    {
      "jobId": "job_01",
      "scopeKey": "backend-sync",
      "status": "running",
      "phase": "testing",
      "liveActivity": "Running vitest src/queue/sync.test.ts",
      "elapsedSec": 24,
      "worktreePath": "/path/to/wt",
      "logUri": "file:///.../runs/job_01.log",
      "diffUri": "file:///.../runs/job_01.diff"
    }
  ],
  "pendingWorktrees": [],
  "threads": [{ "scopeKey": "backend-auth", "turns": 3, "maxTurns": 6, "hitRate": 0.86 }],
  "recentRuns": [{ "jobId": "job_00", "scopeKey": "backend-auth", "status": "completed", "elapsedSec": 28, "hitRate": 0.86, "finishedAt": 1796290000000, "logUri": "file:///..." }]
}
```
