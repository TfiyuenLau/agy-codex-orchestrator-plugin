# Antigravity 原生 `/swarm` 深度解构与向 `/codex` 的架构移植分析

> [!NOTE]
> 本文严格基于本机已记录的 Antigravity 内置 `/swarm` 技能文档、插件清单与 `swarm_board` Sidecar 源码，以及 [`codex_orchestrator_blueprint.md`](file:///D:/Project/agy-codex-orchestrator-plugin/codex_orchestrator_blueprint.md)（v4.1）撰写；所有符号名、常量、状态转换与文件协议均以实读源码为准。

## 0. 源码基线与观测范围

| 类别 | 文件路径 | 核心职责与观测要点 |
| :--- | :--- | :--- |
| 协调者技能 | [`native_swarm/SKILL.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/skills/native_swarm/SKILL.md) | 定义协调者四工具、分工哲学、频道与寻址协议、工作区隔离与配额切换 |
| 僵局监控技能 | [`swarm_monitor/SKILL.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/skills/swarm_monitor/SKILL.md) | 定义基于 `*/3 * * * *` 守护 Cron 的全局僵局检测、去重告警与自动休眠/恢复 |
| 叙事总览技能 | [`swarm_narrator/SKILL.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/skills/swarm_narrator/SKILL.md) | 定义零发帖只读观察者、`view.json`/`view.html`/`prefs.md` 契约与引用校验规则 |
| 面板概览技能 | [`swarm_pane/SKILL.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/skills/swarm_pane/SKILL.md) | 定义内置 Overview 模式下的 `plan.json` 与 `Screenshot:` 时间线协议 |
| 插件清单 | [`plugin.json`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/plugins/swarm/plugin.json) / [`README.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/plugins/swarm/README.md) / [`sidecar.json`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/plugins/swarm/sidecars/swarm_board/sidecar.json) | 声明 `swarm` 插件与 `SIDECAR_UI_ENTRYPOINT_AUX_PANE` 侧栏入口及 3 个功能开关环境变量 |
| 边车文档与后端 | [`swarm_board/README.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/plugins/swarm/sidecars/swarm_board/README.md) / [`main.mjs`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/plugins/swarm/sidecars/swarm_board/main.mjs) | 状态判定（`turnEnded` / `statusOf`）、系统异常/卡死检测、沙箱安全、HTTP ETag/Delta 与远程看板 |
| 增量读取缓存 | [`board_cache.mjs`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/plugins/swarm/sidecars/swarm_board/board_cache.mjs) | 字节偏移增量尾读（`board.jsonl` / `transcript.jsonl`）、EOF 尾读窗口翻倍与派生板增量更新 |
| 频道与提及规则 | [`channels.mjs`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/plugins/swarm/sidecars/swarm_board/channels.mjs) | 词边界 `@name`/`@prefix`/`@all` 匹配、`@#channel` 解析与 `channelsAt` 历史可见性镜像 |

---

## 1. Agent Prompt 设计哲学（Prompt Engineering & Protocol）

`/swarm` 并非依靠复杂的后端调度器硬编码协作流程，而是通过一组高度克制、彼此正交的 Prompt 契约，把“何时说话、对谁说话、谁改哪个文件、何时闭环”写进 Agent 的行为约束中。

### 1.1 协调者“不做重活”（Do Not Do the Work）

在 [`native_swarm/SKILL.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/skills/native_swarm/SKILL.md#L30-L44) 中，第一条铁律就是 **Do not do the work**：
* **职责严格二分**：凡是技术实施、调查研究、构建/测试、同步、上传、评审修复，全部下派给 Worker；协调者只做三件事——**读取回传（Read）、判断决策（Judge）、决定下一步（Decide）**（仅极快只读查询可直接答复用户）。
* **短回合保活**：协调者的每次 Turn 必须极短（“brief, reply, and end the turn”），因为**一旦协调者陷入长耗时操作，整个群体就会因无人判断与派单而静默停摆**，同时用户也会被阻塞。
* **反瓶颈自扩展**：若 Worker 处于等待状态而协调者自身成为拆单瓶颈，甚至应直接再 `add` 一个专职拆单与发 Brief 的 Worker（[`native_swarm/SKILL.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/skills/native_swarm/SKILL.md#L219-L221)）。

### 1.2 自包含公开 Brief（Self-Contained Public Brief）

调用 `swarm{action:"add", name, brief}` 时，系统会完成两件事：将 `@<name> <brief>` 作为公开消息写入共享留言板 `board.jsonl`，并在新 Worker 的首条消息中直接投递该 Brief（同时将其板游标设在启动 Brief 之后，使其无需先读历史即可立刻开工）。由此衍生两条硬约束（[`native_swarm/SKILL.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/skills/native_swarm/SKILL.md#L72-L83)）：
1. **绝对自包含（Zero Implicit Context）**：除显式传 `fork` 外，新 Worker 是冷启动的全新会话，**看不到用户原始请求、看不到协调者读过的文件、也看不到其他对话历史**。Brief 必须明确四要素：**归属范围（Owns）**、**禁止触碰边界（Must not touch）**、**无法轻易自行发现的必要前置知识**、**完成判定标准（Definition of Done）**。不完整 Brief 只会诱发 Worker 凭空臆测（"produces a worker that invents it"）。
2. **公开性（Public by Default）**：所有成员（含 Verifier、Narrator 以及压缩记忆重启后的协调者）都能看到每一条 Brief，因此禁止向 Brief 写入不面向全员的私有内容。

### 1.3 `@mention` 作为“唤醒门铃”，绝不当作“CC 抄送”

这是 `/swarm` 最具工程价值的反浪费规则之一（[`native_swarm/SKILL.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/skills/native_swarm/SKILL.md#L284-L312)）：
* **唤醒成本显式化**：默认处于 `swarm_wait{mentions_only: true}` 休眠态的 Worker，**只有文本中出现 `@their-name`、`@their-prefix`（针对 `<name>-1..N` 分片组）、`@all` 或订阅的 `@#channel` 时才会被唤醒**；每次唤醒都会触发一次完整的模型推理 Turn 并消耗配额。
* **点对点接力禁抄送**：在 `author <-> verifier <-> submit-shepherd` 这类流水线交接中，只允许 `@mention` 下一个实际需要动作的 Peer；**严禁在中间交接或状态同步时顺手 `@coordinator` 当作抄送（CC）**。
* **无 `@` 消息的低成本传递**：未带 `@` 的消息依然会写入 `board.jsonl`，并在目标 Agent 下一次被其他事件唤醒时一并读到。该机制专门用于发布“值得知晓但不值得唤醒全员”的事实（如接口变更通告），同时严格禁止礼貌性废话（"Do not greet, and do not acknowledge"——禁止 "hello"、"ready"、"收到"）。

### 1.4 `#seq` 引用代替摘要复述

在多跳协作中，如果协调者把 Worker A 的汇报总结再复制粘贴给 Worker B 或 Verifier，不仅会造成上下文二次膨胀、丢失精确原文，还会触发信息失真。因此 [`native_swarm/SKILL.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/skills/native_swarm/SKILL.md#L162-L165) 强制规定：
* **只传序号指针**：使用 `@verifier check #4 and #6`、`@parser match the signature in #8`，让接收者按需回溯 `board.jsonl` 对应条目；[`swarm_monitor/SKILL.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/skills/swarm_monitor/SKILL.md#L25) 与 [`swarm_narrator/SKILL.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/skills/swarm_narrator/SKILL.md#L113) 同样以 `#seq` 作为唯一可信证据锚点（Narrator 无引用条目会在面板被标记为 *uncited*，超前或不存在的成员引用会被 [`app.js` 标记为 *unverified*](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/plugins/swarm/sidecars/swarm_board/README.md#L126-L130)）。

### 1.5 `[done]` 终态协议

为了让协调者、监控者与 UI 能把“最终交付”与“过程更新”明确区分，`/swarm` 设计了双向 `[done]` 信号：
* **Worker 上报终态**：在 `@mention` 之后紧跟 `[done]`（例如 `@coordinator [done] <summary>`），表示该节点任务彻底完结，而非中途请示或进度通报（[`native_swarm/SKILL.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/skills/native_swarm/SKILL.md#L159-L162)）。
* **协调者全局收口**：向用户交付最终成果前，先向留言板发送一行**不带任何 `@` 的** `[done] <summary>`（[`native_swarm/SKILL.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/skills/native_swarm/SKILL.md#L209-L210)）。不带 `@` 避免最后关头再唤醒所有 Worker 烧一次 Turn，同时让 `swarm_monitor` 识别到全局结束并进入休眠（[`swarm_monitor/SKILL.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/skills/swarm_monitor/SKILL.md#L99)）。

### 1.6 Author / Verifier 角色与写权隔离

[`native_swarm/SKILL.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/skills/native_swarm/SKILL.md#L214-L218) 明确将“构造者（Author）”与“验证者（Verifier）”分离：
* **配比建议**：每 2～4 名 Author 配置 1 名 Verifier（读 diff、跑测试、模拟用户验证）。
* **只报不改原则**：**Verifier 只负责指出问题并 `@author`，绝不亲自下场修代码**——否则就会退化为两个 Worker 并发修改同一份文件（`/swarm` 最核心的防碰撞红线："Two workers editing the same file is the failure mode to design out, not to manage"）。
* **角色观察者隔离**：`monitor` 与 `narrator` 通过 `disable-slash-command: true` 隐藏用户触发入口，并在 Prompt 中显式覆盖通用的 `<swarm_worker>` 规则（禁止它们抢活、改代码或乱发消息）；在 [`main.mjs`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/plugins/swarm/sidecars/swarm_board/main.mjs#L50-L53) 中通过 `isRoleWorker` 将其从工作人数统计与 `@mention` 关系图中剔除。

```mermaid
flowchart LR
    C["Coordinator (只读判断/派单/决策)"] -->|"@author1 自包含 Brief"| A1["Author-1 (独立写区)"]
    C -->|"@author2 自包含 Brief"| A2["Author-2 (独立写区)"]
    A1 -->|"@verifier #12 验证"| V["Verifier (只读/跑测/不改文件)"]
    A2 -->|"@verifier #15 验证"| V
    V -->|"发现缺陷: @author1 修复 #16"| A1
    V -->|"@coordinator [done] #18 通过"| C
    M["Monitor (daemon cron / 只检测 [stall])"] -.->|"仅僵局时 @单一责任人"| C
    N["Narrator (只读板/写 view.json / 禁发帖)"] -.->|"写入文件"| UI["Swarm Sidecar UI"]
```

---

## 2. 多 Agent 编排与状态机制（Orchestration & State Mechanics）

### 2.1 四态生命周期与 `swarm_wait` 零成本休眠

`swarm{action:"status"}` 将每个成员归纳为四个互斥状态，其真实判定逻辑在 [`swarm_board/README.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/plugins/swarm/sidecars/swarm_board/README.md#L35-L45) 与 [`main.mjs`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/plugins/swarm/sidecars/swarm_board/main.mjs#L440-L514) 中有非常精细的实现：

| 状态 | 含义与资源消耗 | 唤醒 / 转换条件 | `main.mjs` 底层判定细节 |
| :--- | :--- | :--- | :--- |
| **`waiting`** | 休眠在留言板上，**零 Token / 零生成消耗** | 默认 `mentions_only: true` 仅被 `@name`、`@prefix`、`@all`、`@#channel` 唤醒；`false` 时被同频道任意新帖唤醒 | `turnEnded(lines)` 为 `true`（无工具调用的回复，或同批含 `swarm_wait` 且该 `swarm_wait` 结果为 `DONE`；后台 `RUNNING` 工具不阻塞） |
| **`working`** | 正在执行 Turn（思考 / 调工具 / 等模型） | 新帖会排队等本轮结束后被其读取，不会中断当前执行 | `turnEnded(lines)` 为 `false`（注意：即使 `wake_mode` 仍显示 `mentions`，若被后台任务或用户唤醒，实态也是 `working`） |
| **`stopped`** | 会话未加载（例如语言服务器重启后） | 任意 `@name` 发帖即可重新拉起恢复 | 无活跃运行或重启后待激活 |
| **`killed`** | 永久终结，**不可复活**，同时销毁其 `share`/`branch` 工作区 | 只能重新 `add` 新名字（因此系统角色替换须递增为 `narrator-2`、`monitor-2`） | `members.json` 中 `killed === true` |

```mermaid
stateDiagram-v2
    [*] --> working: "add(name, brief) 投递首条消息"
    working --> waiting: "无工具回复 或 含 swarm_wait(DONE) 结束回合"
    waiting --> working: "收到 @name / @all / @#channel 或后台任务唤醒"
    working --> stopped: "服务重启 / 进程卸载"
    waiting --> stopped: "服务重启 / 进程卸载"
    stopped --> working: "收到 @name 发帖重新拉起"
    waiting --> killed: "swarm kill (永久销毁 + 删除 share/branch 工作区)"
    stopped --> killed: "swarm kill"
```

**两个关键工程细节：**
1. **`since` 游标严禁传 Board Head**：[`native_swarm/SKILL.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/skills/native_swarm/SKILL.md#L316-L320) 反复强调 `swarm_wait{since: N}` 必须传**自己实际读过的最大 `seq`（`LAST`）**，而不能传当前板头。如果传板头，Agent 在自身工作期间别人发来的新消息就会被直接睡过去导致永久漏消息。
2. **板工具延迟一回合出现**：在 [`native_swarm/SKILL.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/skills/native_swarm/SKILL.md#L331-L336) 中记录，`post_message`、`read_board`、`swarm_wait` 在首次 `swarm add` 的**下一轮 Turn** 才会挂载到协调者工具集；因此首轮创建 Swarm 时应一次性 `add` 完所有初始 Worker 并结束当前 Turn。

### 2.2 `fork` 暖上下文继承（Warm Context Forking）

默认 `add` 从零起盘，而 `swarm{action:"add", fork:"<member>" | "coordinator"}` 会从指定成员（或协调者自身）的既有对话历史分叉出一个新 Worker（[`native_swarm/SKILL.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/skills/native_swarm/SKILL.md#L234-L238)）：
* **适用场景**：探索调查分化为两条独立路线、或需要替换一个将被 `kill` 的 Worker 但保留其已读文件、设计决策与上下文推理链。
* **成本权衡**：它免去了新 Worker 重复读盘和重新对齐上下文的冷启动 Token，但仅应在确实需要暖上下文时使用。

### 2.3 三级工作区隔离：`inherit` / `share` / `branch`

[`native_swarm/SKILL.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/skills/native_swarm/SKILL.md#L239-L249) 对写冲突采用分级物理隔离，而非事后合并锁：
* **`inherit`（默认）**：直接共享协调者当前工作区。专供**只读研究者、Verifier、监控/叙事角色**使用。
* **`share`**：为每个并发修改或并发构建的 Author 分配独立的工作副本。
* **`branch`**：提供完全隔离的克隆分支。
* **销毁前落地红线**：`kill` 会直接连带删除 `share` / `branch` 工作区，因此必须在 `kill` 前让 Author 在其工作区 commit 并通过上传评审、Merge 或 Cherry-pick 落回协调者工作区（除非用户要求，否则禁止私自 push 远端）。

### 2.4 频道分区（Channels）抑制广播级缓存击穿

当 Worker 规模超过约 8 人或存在两个以上互不耦合的工作域时，单板全员可见会导致极高的上下文与唤醒噪音。`/swarm` 在 [`native_swarm/SKILL.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/skills/native_swarm/SKILL.md#L254-L283) 与 [`channels.mjs`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/plugins/swarm/sidecars/swarm_board/channels.mjs) 中实现了完整的频道隔离模型：

* **角色默认可见集（`effectiveChannels`）**：`coordinator`、`narrator`、`monitor` 拥有全局视图 `["*"]`（`ALL`）；普通 `worker` 默认仅看 `main` + 其自身订阅的频道列表。
* **历史时序一致的可见性（`channelsAt` & `activeAt`）**：[`channels.mjs`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/plugins/swarm/sidecars/swarm_board/channels.mjs#L103-L201) 通过回放日志中的 `control` 控制消息（`create` / `archive` / `subscribe` / `unsubscribe`）精确重构任意历史时刻每名成员能看到的消息集合与未读计数，保证前端 UI 与 Go 后端规则零漂移（二者共用 `sees_cases.json` 测试表）。
* **跨区精准呼叫（`@#channel`）**：在任意频道发 `@#parser`，仅唤醒当时订阅 `#parser` 且频道未归档的成员（及全局角色），比 `@all` 节省大量无关成员唤醒；`@#main` 被直接禁止（等同 `@all`）。
* **反退化铁律**：**"Channels only work if `main` stays quiet."**——只有当领域工作都在各自频道进行、`main` 仅保留跨区决策与最终交付时，频道隔离才有效；同时禁止“每人建一个频道”（退化为无频道）。

### 2.5 `swarm_monitor` 僵局检测与自动恢复

在去中心化点对点交接与异步唤醒体系中，极易出现“所有人都在 `waiting`，但任务实际未完成”的全局死锁。[`swarm_monitor/SKILL.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/skills/swarm_monitor/SKILL.md) 给出了一套低噪声的外部看门狗设计：
1. **守护定时触发**：启动后先全量 `read_board{since: 0}` 建立状态，再创建 `schedule{CronExpression: "*/3 * * * *", IsDaemon: true}`（必须设 `IsDaemon: true`，否则会阻止用户会话被判定为空闲），随后自身 `swarm_wait` 休眠。
2. **僵局判定公式**：当除 `monitor` 之外的所有存活成员（含 `coordinator`）全部处于 `waiting` 或 `stopped`、无人 `working`、且协调者未发布全局 `[done]` 时，判定为 `[stall]`。
3. **五类根因精准归因**：
   * 结果发帖未带 `@coordinator`（落在协调者 `last_read_seq` 之后）→ `@coordinator [stall] #41 ...`
   * 协调者结束 Turn 时仍有未读消息 → 报出未读 `#seq`。
   * **`@mention` 无人响应（极关键的判据修正）**：不能靠 `wait_since` 判断是否已读，因为**成员回合失败或读取后未回复直接休眠都会把 `wait_since` 推到提及消息之后**；必须比对成员在板上的 `last_post_seq`。首次先直接重敲该成员 `@verifier [stall] #38 is for you.`；若上一轮已重敲仍无动静，则立即升级上报 `@coordinator`（大概率是该成员配额耗尽，需切模型）。
   * 链式互等死锁 → 找出根因节点并按 `#seq` 报告协调者。
   * 全体空闲且无人被派单 → 上报协调者。
4. **防刷屏与自动休眠**：绝不连续两个 tick 报同一个僵局（除非状态变化或距上次告警已过 3 个 tick / ~10 分钟；同一僵局连报 3 次无响应即停止告警）。当出现全局 `[done]`、仅剩监控与叙事者、或连续 5 个 tick（~15 分钟）无人 `working` 且无变动时，调用 `manage_task{Action: "kill"}` 注销 Cron 并进入 `swarm_wait{mentions_only: false}` 零开销深度休眠；如遇服务端重启导致 Cron 丢失，协调者发 `@monitor resume` 唤醒后重建唯一 Cron。
5. **Sidecar 侧正交兜底（`systemAttention`）**：[`main.mjs`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/plugins/swarm/sidecars/swarm_board/main.mjs#L555-L600) 无需额外 LLM，直接通过读成员 `transcript.jsonl` 实时计算系统级告警：`ERROR_MESSAGE` 立即报 `error`/`quota`、工具 `ERROR` 持续 `STEP_ERROR_SETTLE_MS`（60s）未推进则报失败、非休眠态停滞超过 `STUCK_MS`（10 分钟）则报 `stuck`。

### 2.6 配额耗尽的在线模型切换（Live Model Switching）

[`native_swarm/SKILL.md`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/skills/native_swarm/SKILL.md#L222-L230,L356-L375) 对模型选择与配额容灾制定了极严格的策略：
* **默认同模原则**：`add` 默认不传 `model`，全部沿用用户为当前会话选择的模型；**禁止协调者自行以“省钱/多样性/省额度”为由私自混选模型**，除非用户明确指定。
* **在线无损切换（严禁 `kill` + `add`）**：当某个成员因 `RESOURCE_EXHAUSTED` / `429` / 配额耗尽失败（`status` 仍显示 `waiting`），或在 Turn 开头收到 `[quota]` 低配额预警时：
  1. 用 `swarm{action:"models"}` 查询各模型实时 `quota_remaining`、`quota_resets` 与 AI Credits 覆盖状态（`quota_note`）；耗尽且无 Credits 兜底的模型会被 `add` / `model` 直接拒绝。
  2. 待目标成员处于 `waiting`（若在 `working` 则先等其停下），调用 `swarm{action:"model", name, model}`——**保留该成员完整对话历史与推理上下文，无缝切到新模型继续未竟工作**；如果不传 `model`，默认切到协调者当前仍在运行的模型（能运行说明尚未耗尽）。任何成员也可以对自身调用 `swarm{action:"model", model:"..."}`。
  3. **无自愈重启特性**：配额失败的成员不会自动重试，必须靠板上有新动作、切换模型、或用户发消息将其重新触发。

---

## 3. 从 `/swarm` 提取的高缓存、低消耗、高可用核心原则

综合 Skill 规范与 `swarm_board` Sidecar 工程实现，`/swarm` 体现了以下三大架构原则：

### 3.1 高缓存命中率（Prompt Cache & Read-Side Cache）

| 层级 | `/swarm` 具体实践 | 工程原理与收益 |
| :--- | :--- | :--- |
| **技能加载隔离** | `disable-model-invocation: true` / `disable-slash-command: true`，且要求协调者禁止加载 `swarm_narrator`/`swarm_monitor` | 防止非相关角色指令混入协调者或普通对话的静态前缀，保护 Prefix Cache 稳定命中 |
| **会话延续优先** | 用 `swarm{action:"model"}` 原地切模型、用 `fork` 继承暖上下文 | 避免 `kill` + 重建带来的全量冷启动与重复读文件开销 |
| **广播击穿抑制** | 频道分区（Channels）+ `main` 静默 + `@#channel` 精准唤醒 + `#seq` 指针引用 | 阻止无关区域聊天与大段中间报告涌入其他 Worker 上下文，维持各 Worker 增量前缀稳定 |
| **读侧增量尾读** | [`board_cache.mjs`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/plugins/swarm/sidecars/swarm_board/board_cache.mjs) 对 `board.jsonl` 与 `transcript.jsonl` 做 inode + 头尾 64B 锚点校验后的 `O(delta)` 增量追加读取；大文件（`>256KB`）冷启动从 EOF 反向倍增尾读（上限 `2MB`），并按 `1024` 行与 `64MB` 堆上限淘汰冷缓存（`killed` 成员 `retainTail: false` 降级为轻量统计记录） | 避免随着会话膨胀反复全量反序列化数 GB 级日志与 V8 `SlicedString` 内存泄漏 |
| **派生快照与协议缓存** | [`main.mjs`](file:///C:/Users/tfiyuen_lau/.gemini/antigravity/builtin/plugins/swarm/sidecars/swarm_board/main.mjs#L830-L837,L1443-L1487) 计算 32 位 SHA-256 `etag`、用 `since` 时间戳替代动态分钟文本以防 `etag` 每分钟失效；支持 `omitRaw=1`、`tail=N`（配 `pinnedMessages` 保留关键跳转帖）与 `delta=true` 增量响应 | UI 轮询在无变化时近乎零序列化与零网络负载 |

### 3.2 低消耗（Low Token & Compute Consumption）

1. **零开销等待原语**：`swarm_wait` 挂起期间不消耗任何推理 Token，严禁在循环中轮询 `read_board`。
2. **去噪通信协议**：禁止问候与确认废话（"Do not greet, and do not acknowledge"），`@mention` 仅作为门铃，协调者最终收口发无 `@` 的 `[done]`，把每次唤醒次数压到理论下限。
3. **精简拓扑规模**：仅按真正无碰撞的独立切片建 Worker（8 个无共享接口的文件分 8 路，单函数后重构则 0 拆分）；能通过 `tasks` / `n` 批量派生的同构组统一通过 `@<name>` 组播管理。
4. **面板自适应节流**：Sidecar 隐藏时降频至 60s 保活，无 Swarm 时暂停轮询；远程看板探针采用 `60s -> 15m` 指数退避，空闲 3 分钟自动销毁 watcher 子进程。

### 3.3 高可用（High Availability & Fault Isolation）

1. **多层次故障检测**：主动看门狗（`swarm_monitor` 3 分钟 Cron + 防重复退避 + 自动休眠）与被动遥测（`main.mjs` 的 `systemAttention` 对 `ERROR_MESSAGE`、60s 停滞工具错误、10 分钟未休眠卡死实时告警）双保险。
2. **追加式事实源与防损坏兜底**：`board.jsonl` 持久化所有决策与交接，任何成员压缩上下文或重启后均可通过 `read_board{since:0}` 或 `as_of_seq` 恢复；`view.json` 限制 `64KB` 上限并保留 `last good parse`，文件半写或损坏不崩溃。
3. **严格安全沙箱**：Narrator 产出的自定义 `view.html` 运行在 `sandbox="allow-scripts"` 且 `default-src 'none'` CSP 的不透明源 iframe 中，父页面通过 `navigator.userActivation.isActive`、100ms 延迟校验、250ms 频率门限、3s 渲染看门狗及 `allowedFiles` 路径规范化（仅限 `<appData>/brain/` 下常规文件）防止恶意跳转或循环死锁，失败自动回退到 Plain View。

---

## 4. 面向 `/codex` 的移植矩阵（Transplant Matrix）

根据 [`codex_orchestrator_blueprint.md`](file:///D:/Project/agy-codex-orchestrator-plugin/codex_orchestrator_blueprint.md)（v4.1），`/codex` 定位为与原生 Orchestrator、原生 `/swarm` 并列的**第三独立模式**：**单模型主控（AGY 单模型）通过 1 跳 Stdio MCP Proxy 直连本机离线 Codex CLI（及按需原生单跳子代理），追求极致的 1 跳 Prompt Cache 与零群聊开销**。因此，对 `/swarm` 机制必须“有选择地移植精髓、果断裁剪多对多通信包袱”。

### 4.1 移植与舍弃总览矩阵

| 维度 / `/swarm` 原生机制 | `/swarm` 原始实现 | 移植决策 | 在 `/codex`（v4.1）中的落地形态与取舍依据 |
| :--- | :--- | :--- | :--- |
| **1. 协调者“不做重活”分工律** | 协调者只管读、判、派，重活/测试/调查全下派 | **移植并量化** | 落地为 [`SKILL.md`](file:///D:/Project/agy-codex-orchestrator-plugin/codex_orchestrator_blueprint.md#L406-L409) **Routing Thresholds**：主控仅处理澄清/规划/UI/文案/单文件 `<40 LOC` 小改/装包/Git 提交/终审；`>=2` 文件、`>50 LOC`、后端算法、机械重构与离线单测全部派给 Codex |
| **2. 自包含公开 Brief** | 冷启动无父上下文，必须明确归属、禁区与完成标准 | **移植为闭环契约** | 演进为 **Closed-World Task Contract**（`objective` / `targetFiles` / `interfaceContract` / `nonGoals` / `verifyCommand`），强制传文件路径与行号区间而非粘贴大段源码 |
| **3. 按需加载 & 隔离前缀** | `disable-model-invocation` + 协调者不加载角色 Skill | **升级移植** | 彻底移除 `rules/AGENTS.md`（平时 **0 常驻规则 Token**），全部 SOP 收敛至 `skills/codex/SKILL.md`，并由 `PreInvocation` + `PreToolUse` Hook 在未输入 `/codex` 时物理 `deny` 工具调用，实现比 Prompt 约定更硬的缓存隔离 |
| **4. Author / Verifier 分离** | Verifier 只查错不改码，Author 修复，防并发同文件冲突 | **移植并简化为双边闭环** | Codex 在离线 `workspace-write` 沙箱修改代码并跑单测；主控做终审 Diff 检查；仅在核心架构或高危变更时按需调 `codex_review`（强制 `sandbox=read-only`、`effort="high"`、最多 1～2 轮） |
| **5. 工作区物理隔离 & 销毁前先落地** | `inherit` / `share` / `branch`；`kill` 前必须先合入或审阅 | **移植并 Git 工程化** | 非隔离态用 `git stash create` 生成无损快照；并行/高危态用 `isolated=true` 创建 `$PLUGIN_DATA/worktrees/<jobId>`（含依赖 `junction`/`symlink` 复用），完工先审回执，确认后再 `codex_manage(action="merge_worktree")` 执行 `git apply --3way` 安全合入 |
| **6. `#seq` 引用指针防上下文膨胀** | 板上引用 `#4` 代替复述全文 | **移植为三层日志卸载** | Codex 过程全量细节（30k~150k tokens）留在子进程并落盘 `$PLUGIN_DATA/runs/<jobId>.log`；仅向主控返回 **<= 3.5KB Execution Receipt**（+ `logPath` 指针），主控按需读关键行；异步等待仅返 **~150B 心跳** |
| **7. `fork` 暖上下文与原地切模型** | `fork` 继承历史、`swarm{action:"model"}` 保留上下文切换 | **移植为 `scopeKey` 线程复用 + 交接卡** | 按 `workspaceHash + scopeKey` 复用 `threadId`（达 6 轮或空闲 30m 自动轮转并附 `<= 10 行状态交接卡`）；侧栏切换模型后下一次派活命中旧 `scopeKey` 时自动无损轮转新线程，避免跨模型报错同时保留热上下文 |
| **8. 失败/配额降级与止损** | `QUOTA_RE` 识别 + 拒绝耗尽模型 + 告警降频 | **移植为确定性熔断与 2 轮止损** | 由 Proxy 内置 `guard-policy.mjs` 与 `circuit-state.json` 接管：拦截 `no_op_refusal`（最多同线程轻推 1 次）、单任务 2 轮未过即返 `ESCALATE_TO_MASTER`、遇 429 写入 `CODEX_COOLDOWN_SEC=1200` 全局冷却 |
| **9. 极简视觉语言 & 原生侧栏入口** | `aux_pane` 入口、宿主题 CSS Token、无 Emoji、6px 状态点、`fileView` 跳转 | **直接移植到 MCP App** | 基于 `@modelcontextprotocol/ext-apps` 构建单文件 `ui://codex/console.html`，仅挂载 `aux_pane`，绑定 `--color-*` 宿主变量、禁装饰性 Emoji、等宽数字、点击 `[Log]`/`Recent` 直调 `toggle-aux-pane`（`fileView`）打开 `.log` |
| **10. `board.jsonl` 与 `@mention` 广播总线** | 追加式多方留言板 + `@name`/`@all` 唤醒机制 | **明确舍弃** | `/codex` 为**主控 1 跳星型直连**（Master <-> Proxy <-> Codex），不存在多方自由发言与网状互等；强行引入留言板会引入中间态序列化、广播噪音与多跳 Token 损耗 |
| **11. Channels 频道分区与 `@#channel`** | 多区订阅、控制消息与可见性过滤 | **明确舍弃** | 无多方群聊即无广播击穿问题；并行任务改由主控静态切分非重叠 `targetFiles` + 独立 `scopeKey` + 独立 `git worktree`，零协议开销实现隔离 |
| **12. 常驻 `swarm_monitor` Cron 守护** | 独立 Monitor Agent + `*/3 * * * *` Daemon Cron | **明确舍弃** | 1 跳异步下主控直接用 `codex_collect(waitSec=40)`（45s 超时即转异步返回心跳）+ `Stop` Hook 检查 `active-jobs/<convId>.json` 防忘收尾，确定性闭环且无死锁环，省去常驻 Monitor 的整份上下文与轮询配额 |
| **13. 独立 `swarm_narrator` LLM & `view.json` / `view.html`** | 独立 Narrator Agent 读全量板再写 JSON/HTML | **明确舍弃** | 侧栏面板不需要另一个 LLM 做二次概括；改由 MCP App 通过 `visibility: ["app"]` 隐藏工具（`app_get_state`）以 **0 主模型 Token** 直接读取 `$PLUGIN_DATA` 的精确遥测数据（`rate_limits`、`cached_input_tokens`、`active-jobs`） |
| **14. 跨机 `remote_board` 聚合与 GIF 回放** | 调外部 CLI `--watch` 聚合多机、`gif.js` 导出 | **明确舍弃** | `/codex` 坚持本机零端口、零后台守护、跨平台一致架构，避免引入跨机进程管理与图谱渲染复杂性 |

### 4.2 架构拓扑对比：为什么裁剪掉多方组件才能保住 1 跳缓存效率

```mermaid
flowchart TB
    subgraph SWARM["原生 /swarm (多跳网状群聊 · 适合 3+ 角色深度协同)"]
        SC["Coordinator"] <-->|"board.jsonl (#seq / @mention)"| SW1["Worker-1 (share)"]
        SC <-->|"board.jsonl"| SW2["Worker-2 (share)"]
        SW1 <-->|"@verifier 互评"| SV["Verifier (inherit)"]
        SM["Monitor (Cron */3m)"] -.->|"[stall] 唤醒"| SC
        SN["Narrator (额外 LLM)"] -.->|"写 view.json"| SUI["swarm_board Sidecar"]
    end

    subgraph CODEX["第三模式 /codex (1 跳星型直连 · 极致缓存与低损耗)"]
        CM["AGY 单模型总指挥 (0 常驻 Rules)"] <-->|"1 跳 MCP 工具 (契约 / <=3.5KB 回执)"| CP["Stdio MCP Proxy (零端口/零守护)"]
        CP <-->|"scopeKey 复用 threadId (JSON-RPC)"| CX["离线 Codex CLI (Worktree 隔离)"]
        CP -.->|"visibility=['app'] (0 主模型 Token)"| CUI["MCP App aux_pane 侧栏"]
    end
```

**总结论**：`/swarm` 解决的是**“多 Agent 在复杂未知边界下如何通过共享留言板异步自组织、防碰撞与防死锁”**，因此必须付出协调者短回合、Monitor Cron、Narrator 抽象与频道隔离的协议成本；而 `/codex` 面向**“单人主控 + 确定性离线编码力工”**场景，通过移植 `/swarm` 的**只派不自揽、自包含契约、工作区先审后合、日志指针卸荷、暖线程延续与极简 `aux_pane` 视觉规范**，同时**彻底舍弃共享留言板、频道、常驻 Monitor/Narrator LLM**，把每一次重任务压缩在**单跳 MCP 契约与 `scopeKey` 长线程前缀缓存**之内，从而在保留高可用性的同时实现最低 Token 消耗与最高缓存命中率。
