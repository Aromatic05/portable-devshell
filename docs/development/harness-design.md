# Native Agent Harness（独立双进程多包架构）设计方案

> **状态**：架构设计草案（Parallel Track，独立扩展 ID：`harness`）  
> **适用范围**：下一代原生 Agent Harness 与多 CLI 控制面（WebUI + 独立 TUI + 记忆 + 多 Agent 协作 + Bot 渠道），最终平滑替代旧版 `extensions/agent`（Pi 1.9.0 + vendored `pi-web`）。  
> **前置参考**：[Extension 架构与 ABI 设计](./extension-design.md) · [Transport 通信协议](./transport-protocol.md) · [ToolCall 执行边界](./toolcall-boundary.md) · [端点 Remote 与多租户 ACL 设计](./endpoint-remote-design.md)

---

## 1. 背景、目标与非目标

### 1.1 为什么重写而不是继续修补旧 `extensions/agent`

旧版 `extensions/agent` 采用「深度嵌入 Pi SDK + vendored Next.js `pi-web` + 沙箱内三层子进程套娃」的路线，长期暴露出四类结构性瓶颈：

1. **三层套娃与技术栈分裂**：`Control Daemon ↔ Extension worker_threads 沙箱 ↔ Pi 子进程 / Next.js 16 standalone`，与主仓库 Vite WebUI、Ink TUI 完全割裂，运维/打包/内存开销成倍放大。
2. **掌控力受制于上游黑盒**：会话、压缩、工具循环由外部 SDK 内部持有，导致长期记忆、无损上下文编译、真正可控的 Subagent Fork/Mailbox 与后台 Bot/Cron 只能靠外围 Hook 打补丁。
3. **异构 Agent 无法互通**：无法将用户已有的 **Claude Code / Codex** 等官方订阅 CLI 与自研原生 Agent 纳入同一控制面，也无法让不同 Agent 共享记忆、互相派活与接力。
4. **插件适配成本不可持续**：每接入一款外部 Agent 都要针对其内部扩展 API 与渲染器写大量胶水代码。

### 1.2 设计目标

- **彻底双进程隔离**：Harness 作为独立 OS 进程（`harness-daemon`）运行，不跑在 `packages/control` 的 `worker_threads` 扩展沙箱内，不集成进主 `devshell tui`，故障、OOM、热重启对 DevShell 核心（Control / Worker / Reverse / PTY / MCP）零影响。
- **控制面与执行面双融合**：
  - 吸收 **T3 Code / Orca** 的控制面模型：确定性事件源、多 CLI 驱动、Git Worktree 隔离、Hidden Git Ref Checkpoint、跨端一致投影、统一审批；
  - 补齐 **原生 Agent Harness** 能力：内置完全可控的 Native Engine、跨模型共享记忆、**Per-Thread Scoped MCP Bridge**（向任意受管 CLI 注入 DevShell 多机工具 + 统一记忆 + 异构 Agent 互调）、以及 Bot / 定时自动化渠道。
- **走 Control 本地 IPC 通道**：`harness-daemon` 通过 `portable-devshell` 既有的本地 IPC / Control Channel（`connectControlChannel` + `Endpoint`）复用多机 Instance、PTY、Code Mode、Approval、Secret Vault 与审计，不绕开 Control 权限边界。
- **并行灰度与安全退场**：以独立扩展 ID `harness` 与旧 `extensions/agent` 并行共存，跑通核心验收后再整体退役旧版。

### 1.3 非目标（Non-Goals）

- **不修改或侵入主 `devshell tui`**（基础设施运维 TUI 与 Agent Harness TUI 保持独立入口）。
- **不在 `packages/control` 内写入任何 LLM/Agent 业务逻辑**（Control 保持纯基础设施控制面）。
- **不替外部 CLI 伪造不支持的能力或权限模式**（遵循诚实能力声明原则）。
- **不引入 Next.js 或独立外部数据库服务**（WebUI 静态构建由 `harness-daemon` 直接托管，持久化仅依赖本机 SQLite WAL）。

---

## 2. 架构不变量（Architectural Invariants）

> 本节为强约束红线。任何实现或后续演进如违背以下条目，必须先更新本设计文档并给出明确理由。

- **INV-1（进程与故障隔离）**：`harness-daemon` 必须是独立 OS 进程；其崩溃、阻塞、重启或升级不得影响 `Control Daemon`、已连 Worker 或任何托管 PTY。
- **INV-2（薄壳接入，Core 零侵入）**：DevShell Control 侧仅通过极薄的 `extension-shim` 托管 `harness-daemon` 生命周期、下发 Control 凭据并挂载 `/web/extensions/harness` 反向代理（复用现有 `Gateway.ts` 的 HTTP + WebSocket 代理与 OAuth2 鉴权）。
- **INV-3（状态真相唯一）**：`harness-daemon` 的 SQLite（WAL）是所有 Thread、Turn、Step、Approval、Memory、Schedule 的唯一真相；WebUI、TUI、Bot 均为无状态投影端，不得在客户端合成权威状态。
- **INV-4（编排无 I/O，副作用分道异步）**：Orchestrator 的命令决策与 `EventSink` 数据库事务中严禁执行外部 I/O（CLI 通信、Git、网络、Control RPC）；所有副作用经 Outbox 由按类型分 lane 的 `EffectWorker` 异步执行，确保卡死的 Provider 永不阻塞 `stop` / `abort` / 清理。
- **INV-5（能力驱动，禁止 Provider 特判渗透）**：Orchestrator、WebUI、TUI 只读取 `EngineDriver` 声明的 `Capabilities`，业务代码禁止出现 `if (driverId === "codex")` 之类的分支泄漏。
- **INV-6（零插件侵入，能力统一走 Bridge）**：DevShell 工具、共享记忆与 Agent 互调统一通过 **Per-Thread Scoped MCP Bridge** 注入外部 CLI，不再为外部 Harness 编写深度侵入式内部插件。
- **INV-7（原文与上下文编译分离）**：数据库永久保存无损原始事件流；送给原生模型的上下文由 `ContextCompiler` 每次按预算与 Prompt Cache 前缀策略动态编译，Compaction 不得破坏原文，也不得阻塞用户输入。
- **INV-8（单一控制渠道与权限收敛）**：所有对 Worker/远程 Instance 的执行必须经 `Control Channel` 接受 Control 的 ACL、Approval 与 Audit；外部 CLI 与 Bridge 工具产生的审批请求必须在 Orchestrator 层归一化为同一种 `ApprovalRequest`。

---

## 3. 总体双进程拓扑与通信边界

```text
  WebUI (Browser / Mobile)     独立 TUI (harness-tui)       IM Bots / Cron / Webhook
             │                           │                             │
  HTTP+WS (/web/extensions/harness)   WS / Local IPC              Channel Adapters
             │                           │                             │
             ▼                           │                             │
 ┌───────────────────────────┐           │                             │
 │  portable-devshell        │           │                             │
 │  Control Daemon (进程 A)   │           │                             │
 │  - OAuth2 / Session 鉴权   │           │                             │
 │  - Gateway.ts HTTP+WS反代  │──────────►├─────────────────────────────┤
 │  - 极薄 harness shim 壳    │  (spawn)  ▼                             ▼
 │    (processes + endpoint) │   ┌─────────────────────────────────────────────┐
 │  - Control Local IPC      │◄══│       harness-daemon (独立进程 B)            │
 │    (Instance/PTY/Tool/    │   │  ┌───────────────────────────────────────┐  │
 │     Approval/Vault/Audit) │   │  │ Orchestrator + SQLite EventSink (WAL) │  │
 └─────────────┬─────────────┘   │  │ EffectWorker (分 Lane 异步副作用)      │  │
               │                 │  └──────────┬────────────────┬───────────┘  │
               ▼                 │             │                │              │
    Rust devshell-worker(s)      │   ┌─────────▼─────────┐  ┌───▼───────────┐  │
    (local/ssh/docker/reverse)   │   │ EngineDrivers     │  │ Scoped MCP    │  │
                                 │   │ - Native (进程内)  │  │ Bridge Server │  │
                                 │   │ - Claude Code CLI │◄─┤ (UDS/Loopback)│  │
                                 │   │ - Codex app-server│  │ 1.DevShell工具 │  │
                                 │   │ - Generic ACP     │  │ 2.统一 Memory │  │
                                 │   └───────────────────┘  │ 3.Agent 互调  │  │
                                 │                          └───────────────┘  │
                                 └─────────────────────────────────────────────┘
```

### 3.1 两种运行模式（同一套二进制/入口）

| 模式 | 启动方式 | 鉴权与 Web 入口 | Control 连接 |
| :--- | :--- | :--- | :--- |
| **托管模式（默认）** | 由 Control 内的 `harness` 薄壳 Extension 通过 `ExtensionProcessCapability` 拉起 | 经 Control `Gateway.ts` 反代至 `/web/extensions/harness`（共享主站 OAuth2 + HTTPS 隧道 + gateway token） | 自动注入本地 IPC 路径/环境，零配置直连 |
| **独立模式（开发/脱离运行）** | 直接运行 `devshell-harness daemon` | 本地 loopback token 监听，WebUI 与 TUI 直连 | 可选连接本机或远端 Control（无 Control 时仍可仅用本机工作区 + Native/CLI） |

### 3.2 为什么能零改动复用 Control 侧扩展机制

已验证仓库现有契约完全满足双进程薄壳要求：
- `packages/extension/src/domain/process.ts` 提供 `ExtensionProcessCapability`，可托管子进程生命周期与退出监听；
- `packages/extension/src/domain/web.ts` 提供 `web.applications` 的 `kind: "endpoint"` 动态上游解析；
- `packages/control/src/server/web/extension/application/Gateway.ts` 已原生支持对 `web.applications` 上游执行 **HTTP 与 WebSocket Upgrade 双转发**；
- `@portable-devshell/shared` 已提供 `connectControlChannel`、`Endpoint`、`AutoContextSession`、`createToolTransport`、`createContextTransport` 等完整本地 IPC 客户端原语（现有参考见 `extensions/agent/src/provider/shared/ControlWorkerSession.ts`）。

因此，`harness` 扩展壳本身**不申请 `database` 能力、不承载任何业务逻辑、不注册 `tui.pages`**，仅做三件事：启动/保活 `harness-daemon`、注册 `web.applications` 代理点、可选暴露极简 `capability.objects` 状态查询（供 `devshell doctor` / CLI 查看健康度）。

---

## 4. 仓库布局与多包边界（Dependency DAG）

### 4.1 工作区目录规划

为保证与现有 `pnpm-workspace.yaml`（`packages/*`、`extensions/*`）平滑集成且支持子包独立构建测试，采用扩展内嵌套多包布局（在 `pnpm-workspace.yaml` 中补充 `"extensions/harness/packages/*"`）：

```text
extensions/harness/
├── devshell-extension.json          # 独立扩展清单（id: "harness", capabilities: ["processes"]）
├── package.json                     # 极薄 Extension 壳包（@portable-devshell/harness-extension）
├── src/
│   └── index.ts                     # 仅负责拉起/保活 daemon + 注册 web.applications endpoint
└── packages/
    ├── contracts/                   # @portable-devshell/harness-contracts（纯类型 + Schema + RPC/WS 契约）
    ├── driver-core/                 # @portable-devshell/harness-driver-core（EngineDriver / Capability / 审批抽象）
    ├── bridge-devshell/             # @portable-devshell/harness-bridge-devshell（直连 Control IPC 客户端与工具投影）
    ├── driver-native/               # @portable-devshell/harness-driver-native（自研 Native Harness + ContextCompiler + Replay）
    ├── driver-claude/               # @portable-devshell/harness-driver-claude（Claude Code CLI 驱动）
    ├── driver-codex/                # @portable-devshell/harness-driver-codex（Codex app-server 驱动）
    ├── driver-acp/                  # @portable-devshell/harness-driver-acp（通用严格 ACP 驱动：OpenCode/Pi/Gemini CLI 等）
    ├── daemon/                      # @portable-devshell/harness-daemon（独立常驻服务进程：Orchestrator/SQLite/Bridge/Memory/Bots）
    ├── client-runtime/              # @portable-devshell/harness-client-runtime（WebUI & TUI 共用连接监督、游标同步、投影状态）
    ├── web/                         # @portable-devshell/harness-web（独立 Vite + React 前端，构建产物由 daemon 托管）
    └── tui/                         # @portable-devshell/harness-tui（独立 TUI 客户端，不进入 packages/tui）
```

### 4.2 严格包依赖规则（单向无环）

```text
contracts (零内部依赖，浏览器 / Node 通用)
  ├── driver-core        -> contracts
  ├── bridge-devshell    -> contracts, @portable-devshell/shared
  ├── driver-native      -> contracts, driver-core
  ├── driver-claude      -> contracts, driver-core
  ├── driver-codex       -> contracts, driver-core
  ├── driver-acp         -> contracts, driver-core
  ├── daemon             -> contracts, driver-core, bridge-devshell, driver-*
  ├── client-runtime     -> contracts (纯客户端安全，严禁引用 Node 专属 API)
  ├── web                -> contracts, client-runtime
  └── tui                -> contracts, client-runtime
```

**强制边界**：
1. 任何 `driver-*` 之间禁止互相导入；
2. `web` / `tui` / `client-runtime` 严禁导入 `daemon`、`driver-*` 或 `bridge-devshell`；
3. `packages/control` 与 `packages/tui` 严禁反向依赖 `extensions/harness/**`；
4. 所有依赖规则纳入仓库 `scripts/check-domain-imports.mjs`（或同级校验脚本）作为 CI 门禁。

---

## 5. 核心子系统设计

### 5.1 领域模型与事件源状态机（借鉴 T3 Code）

核心实体层次极简清晰：

- **`Project`**：逻辑项目，关联默认 `Target = { instance, path }`、默认驱动配置、项目级记忆作用域与 Git 策略。
- **`Session`**：一次顶层协作会话，分配全局唯一的短 ID **`sid`**（6–8 位小写无歧义字符，如 Crockford Base32：`a7k2m9`），作为该会话内所有 Agent 的根命名空间 `/<sid>`。
- **`Thread`**：Session 内的单个对话/Agent 节点，内部以不可变 `threadId`（UUID/ULID）为主键，对外映射为规范路径 **`/<sid>/main`** 或 **`/<sid>/main/<name>[/...]`**；记录 `parentThreadId`、`origin: "user" | "agent" | "bot" | "schedule"`、绑定 `Target`（可选独立 Git Worktree）与当前 `DriverInstance`（支持多账号/多配置隔离）。
- **`Turn` / `Run`**：一次模型/CLI 执行周期，含完整状态机：`queued → starting → running → waiting_approval → settling → completed | failed | aborted`。
- **`Item` / `Step`**：标准化展示单元（用户消息、助手正文、思考块、工具调用及流式进度、Diff 摘要、子 Agent 状态卡、审批卡片），屏蔽不同 Driver 的原始 wire 格式。
- **`ApprovalRequest`**：归一化权限审批对象，来源可为 `driver`（CLI 原生确认）或 `bridge`（DevShell 工具审批），统一在任意投影端裁决。

#### 命令 → 事件 → 投影 → 副作用管线

```text
Client / Bot / Bridge / Timer
        │  Command (带 idempotencyKey)
        ▼
  Orchestrator (纯内存确定性校验，零 I/O)
        │  Events + Outbox Effects
        ▼
  EventSink (单次 SQLite WAL 事务：写 events + 更新投影表 + 写 outbox + 写回执)
        ├──► EventBus ──► WebUI / TUI / Bot (增量 delta，带 (seq, eventLogId) 游标)
        └──► EffectWorker (按 lane 并发执行，同 Thread 严格保序)
               ├── lane: driver    -> 驱动 Native / Claude / Codex / ACP
               ├── lane: vcs       -> Worktree 创建、Hidden Git Ref Checkpoint、Diff 计算
               ├── lane: wakeup    -> 子 Thread 完成/发信后自动唤醒父 Thread
               └── lane: channel   -> 推送 Bot 消息 / 审批卡片 / Webhook
```

**关键可靠性细节**：
- **防游标错乱**：所有流式订阅游标携带 `(seq, eventLogId)`；若数据库恢复或窗口滚动导致游标失效，服务端直接下发权威快照。
- **Turn 结束与 Checkpoint 分离**：Provider 返回结束即标记 `Run` 逻辑完成，Turn 末 Checkpoint 作为排在队列后的 Outbox 副作用异步落盘；在 Checkpoint 落盘前，回滚/下一轮请求自动排队等待其完成。
- **不污染 Git 历史**：本机 Git 仓库使用隐藏引用（如 `refs/harness/checkpoints/<threadId>/<turnId>`）保存快照；发起回滚前先校验当前 Driver 是否声明 `capabilities.rollbackConversation === true`，否则拒绝回滚以免代码与上下文撕裂。
- **有界历史与清理**：支持后台清理超期大体积工具原始输出（`StepRetention`），保留最终消息与关键 Artifact 引用，防止 SQLite 无限膨胀。

---

### 5.2 `EngineDriver` 统一抽象与外部订阅 CLI 适配

所有执行引擎（包括内置 Native）实现同一 `EngineDriver` 契约，并通过 `DriverCapabilities` **诚实声明**真实能力：

| 能力项 | Native Engine | Claude Code Driver | Codex Driver | Generic ACP Driver |
| :--- | :---: | :---: | :---: | :---: |
| 底层协议 | 进程内直连 | CLI `stream-json` / SDK | `codex app-server` (JSON-RPC) | 标准 ACP (stdio) |
| 流式输出 / Thinking | 原生 | 原生 | 原生 | 依能力声明 |
| 会话恢复 (`resume`) | 原生（事件源） | 原生 sessionId | 原生 threadId | 依 ACP 声明 |
| 实时插话 (`steer`) | 原生 | 支持则开启 | 支持则开启 | 依能力声明 |
| 真正分支 (`fork`) | 原生（共享事件前缀） | 降级：Portable Handoff | 降级：Portable Handoff | 依能力声明 |
| 权限审批拦截 | 原生（工具执行前） | 拦截并映射统一审批 | 拦截并映射统一审批 | 映射 ACP 权限请求 |
| Per-Thread MCP 注入 | 进程内直调（零 MCP 跳数） | 启动参数 `--mcp-config` | 会话配置注入 MCP | ACP MCP 能力注入 |
| 跨机/沙箱内置工具管控 | 100% 走 DevShell Bridge | 按模式选用 `--disallowedTools` | 按模式配置沙箱/审批策略 | 依能力声明 |

#### 内置工具与 Bridge 工具的分层策略（避免破坏官方 Prompt Cache）

针对每个 `Thread` 的 `executionMode` 显式区分两种策略，不搞“一刀切”：

1. **`local-hybrid`（本机编码默认模式）**：
   - 保留 Claude Code / Codex 经过深度对齐的内置文件与本机 Shell 工具，最大化利用官方 Prompt Cache 与本机编辑准确率；
   - Per-Thread MCP Bridge 仅注入其**缺失的增量能力**：跨机 Instance 工具、长任务持久 PTY、Code Mode (`code_eval`)、Browser/Computer Use、统一 Memory、异构 Agent 互调。
2. **`devshell-strict`（跨机 / 容器 / 强沙箱 / 统一审计模式）**：
   - 显式禁用外部 CLI 的本机文件/Shell 写入能力（在 Driver 支持前提下；不支持强制禁用的 Driver 在该模式下显式报错拒绝，遵循诚实边界）；
   - 所有文件、命令、跨机操作全部经 Per-Thread MCP Bridge 路由至 DevShell Control，完整受控于 DevShell 的 ACL、OS 沙箱与审批策略。

#### 凭据与多实例隔离

- 路由以 **`DriverInstance`（账号/配置实例）** 为主键，而非驱动种类（允许同时挂载多个 Claude/Codex 账号或自定义 API Channel）；
- 拉起外部 CLI 子进程时按实例注入明确环境与凭据目录，剥离宿主环境中未声明的无关 API Key，避免串号。

---

### 5.3 Per-Thread Scoped MCP Bridge 与 `/<sid>/...` 协作寻址（核心差异化）

`harness-daemon` 内置一个轻量本地 MCP Server（支持 UDS / Loopback HTTP），在启动任意受管 Thread 前为其签发一枚**短生命周期、强作用域的 Bearer Token**（绑定 `threadId`、`selfPath`、`sessionId`、`parentThreadId`、`projectId`、`allowedInstances`、`allowedSessions`、`memoryScope`、`role`、`canSpawn`）。

#### 5.3.1 继承并演进的 `/<sid>/...` Agent 寻址规范

继承旧版 `extensions/agent/src/provider/pi/subagent/Namespace.ts` 经过验证的树形路径心智，将写死的 `/root` 升级为短 `session_id`（`<sid>`），既保持模型低认知负担，又原生支持多会话与跨会话协作：

- **规范路径（Canonical Agent Path）**：
  - 根主节点：`/<sid>/main`（例如 `/a7k2m9/main`）；
  - 任意深度子节点：`/<sid>/main/<name>`、`/<sid>/main/<name>/<subname>`（节点名沿用 `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u`）。
- **地址与主键解耦**：
  - 数据库与事件流永远以不可变 `threadId` 为主键，规范路径为 `(sid, path) -> activeThreadId` 的唯一活体索引；
  - 同路径下存在 `alive` Agent 时禁止重名 `spawn`；若旧实例已 `terminated`，允许重名再次 `spawn` 并指向新 `threadId`，历史记录按 `threadId` 完整保留可追溯。
- **相对 / 绝对路径解析规则（相对当前调用者 `selfPath`）**：
  - 无前导 `/`（如 `"codex-review"` 或 `"impl/test"`）：解析为 `${selfPath}/${ref}`，面向当前调用者的子代；
  - 显式父引用（`".."` 或 `"parent"`）：解析为当前调用者的 `parentPath`（根节点无父），方便子 Agent 回报结果而不必硬背父路径；
  - 带前导 `/`（如 `/a7k2m9/main/codex-review` 或 `/b3x9q1/main`）：全局绝对路径寻址。
- **跨 Session ACL（无信息泄漏）**：
  - 默认仅放行本 Session 树（`/<own_sid>/**`）内的后代管理与向直系父节点发信；
  - 访问 `/<other_sid>/**` 必须显式命中 Token 中的 `allowedSessions`（如总控 / Bot Session 或用户手动授权的协作会话），越权与不存在统一返回 `Unknown Agent`，不泄漏其他 Session 存在性。

#### 5.3.2 Bridge 暴露的三类标准化工具组

| 工具组 | 工具集合 | 作用与边界 |
| :--- | :--- | :--- |
| **1. DevShell 执行工具** | `ds_bash_run`、`ds_file_read/edit/glob/grep`、`ds_task_*`、`ds_code_eval`、`ds_browser_*`、`ds_instance_list` | 经 `bridge-devshell` 走 Control 本地 IPC 调用，自动维护 `AutoContextSession` 与短任务 handle；`local-hybrid` 模式下可按需折叠本地重复读写工具 |
| **2. 统一记忆工具** | `memory_search`、`memory_get`、`memory_upsert`、`recall_threads` | 让 Claude Code、Codex、Native Agent 读写**同一套 SQLite 长期记忆与历史会话检索**，切换模型/CLI 不断记忆 |
| **3. 异构 Agent 协作四原语** | `agent_spawn`、`agent_poll`、`agent_interact`、`agent_manage`（+ 可选共享面板 `board_post/read`） | 直接继承现有四工具心智与**渐进式展开策略**（尚无活跃子 Agent 时仅暴露 `agent_spawn`），并把目标升级为 `/<sid>/...` 异构协作 |

四原语相对旧版的最小增量增强：
- **`agent_spawn`**：保留 `name` / `task` / `profile` / `fork`，新增可选 `driver`（`native` / `claude` / `codex` / `acp`）、`worktree`、`executionMode`（`local-hybrid` / `devshell-strict`），立即返回 `{ agent: "/<sid>/...", threadId, self: selfPath, status: "starting" }`；
- **`agent_poll`**：保留 `agents` / `cursor` / `timeoutMs`（上限 `25_000ms` 适配外部 CLI 超时限制），且始终默认包含调用者自身输入事件以防主 Agent 失聪；
- **`agent_interact`**：支持按相对/绝对路径向子 Agent、父节点或授权的跨 Session 节点发信，用 `mode: "followUp" | "steer" | "interrupt"` 替代单一布尔值以诚实匹配 Driver 能力；
- **`agent_manage`**：低频生命周期控制（`interrupt` / `terminate`），禁止对自身或非授权祖先执行。

#### 5.3.3 异构 Agent 互调的防超时与自动唤醒协议

为解决外部 CLI 对单次 MCP tool call 的超时限制（避免 `agent_poll` 长阻塞断链）：

1. **非阻塞派生 + 短轮询兜底**：`agent_spawn` 永远立即返回；`agent_poll` 仅用于短窗口等待增量事件；
2. **Orchestrator 自动唤醒（Reactive Wakeup）**：
   - 当子路径完成、失败、或子 Agent 通过 `agent_interact("parent", ...)` 汇报时，Orchestrator 生成 `child_report` 事件并投递 `wakeup` lane 副作用；
   - 若父 Thread 为 **Native Engine**：直接注入系统通知并唤醒下一轮；
   - 若父 Thread 为 **外部 CLI（Claude Code / Codex）**：若其处于 `running`，按其能力选择 `steer` 或排队；若其处于 `idle`，Orchestrator 自动以结构化通知消息发起一轮 `followUp` Turn 唤醒父 CLI 继续推进（带最大自动唤醒深度/预算上限，防止死循环烧额度）。

---

### 5.4 内置 Native Agent Harness（`driver-native`）

作为完全自主掌控的一等公民引擎，同时承担「主力编程 Agent / 多 Agent 协调者 / 长期记忆管家 / Bot 常驻大脑」四种角色：

1. **多协议 Model Channel 层**：原生支持 OpenAI Responses API（含 Freeform/Lark Grammar 约束解码）、Anthropic Messages API、Gemini API，以及兼容网关、Fallback 路由与 Token/费用预算控制。
2. **解耦的 `ContextCompiler`**：
   - 原文事件永不修改；每次请求模型前按稳定前缀顺序编译：
     `[1. System Prompt & 静态工具定义（吃满 Prompt Cache）] → [2. 项目/工作区规则与活跃 Skills] → [3. 记忆召回片段（可配置固定或按需注入）] → [4. Compaction 结构化摘要] → [5. 近期无损对话与工具结果]`；
   - 支持用户边跑边追问（`Enter` 实时 steer / `Alt+Enter` 排队下轮），且 Compaction 异步计算、永不卡死输入队列。
3. **跨模型共享 Memory 引擎（位于 `daemon`）**：
   - 统一落库于 SQLite（FTS5 全文索引 + 可选本地/API Embedding 向量检索）；
   - 分层作用域：`global`（个人偏好与长期习惯） / `project`（仓库约定与架构决策） / `thread`（任务内工作记忆）；
   - 支持手动编辑、审计溯源（记录由哪个 Thread/Turn 写入）与一键遗忘。
4. **确定性 Replay 测试（借鉴 `formlight-agent`）**：
   - `driver-native` 测试夹具提供 `ScriptedModelChannel`（经 `channelFactory` 注入）与基于 SQLite 事件流的录制/回放器，可在零 API 消耗下对多轮工具调用、Steer 打断、Compaction、子 Agent 互调与错误恢复做 CI 回归测试。

---

### 5.5 Bot 与自动化渠道（`daemon` 内的 Ingress/Egress 层）

因为 `harness-daemon` 天然常驻且事件源化，Bot 与后台任务不再需要独立架构，抽象为极薄的 **Channel Adapter**：

- **IM Channels**（Telegram / 飞书 / QQ / Discord，后续按插件包按需启用）：
  - 入站：将消息/图片/语音转成目标 Thread 的 `sendMessage` 命令（支持按会话/群组路由到固定或新建 Thread）；
  - 出站：订阅 Thread 事件流，渲染进度摘要、最终结果与**交互式审批按钮**（点同意/拒绝直接回写 `resolveApproval` 命令）。
- **Triggers（Cron / Webhook / Goal Loop）**：
  - 定时或事件触发器向指定 Project/Thread 投递 Command，支持“复用常驻 Thread”或“每次新建隔离 Thread”，并受独立步数/费用预算上限约束。

---

### 5.6 多端投影：独立 WebUI（对标 T3 Code）与独立 TUI

两者共享 `packages/client-runtime`（直接参考 T3 Code `packages/client-runtime` 的单一连接监督 Supervisor、断线先探测再切换、HTTP Token 续期不杀 WS 长连接、以及 `(seq, eventLogId)` 增量续传）：

- **独立 WebUI（`extensions/harness/packages/web`，重点参考 `pingdotgg/t3code` 的 UI 与性能工程）**：
  - **技术栈与托管**：Vite + React + Tailwind（彻底告别 Next.js standalone 与 574 文件 vendored 债务），静态构建产物由 `harness-daemon` 直接提供，经 Control `/web/extensions/harness` 同源代理访问；
  - **三栏核心工作台（对标 T3 Code + Orca）**：
    - 左栏：Project / Instance + Session/Thread 树（直观呈现 `/<sid>/main/...` 父子协作层级、Driver 徽标、Worktree 分支、待审批红点，采用 T3 Code 的 **Partial Shell Snapshot** 按需拉取，不一次拉全量闲置子线程）；
    - 中栏：高性能流式对话、可折叠工具/Thinking 卡片、统一审批条（支持一键批准/拒绝/回退）、多槽位 Composer（借鉴 T3 Code `ComposerBanner` 槽位组合与 `formlight-agent` 的 `Enter` 追加本轮 / `Alt+Enter` 排队下轮）；
    - 右栏：可切换 Git Diff Review（借鉴 T3 Code 一键 Commit/Push/PR + Orca 行级代码批注回传）、文件预览、关联的 DevShell PTY 终端、Memory 检视面板；
  - **前端工程纪律（直接吸收 T3 Code `10_web-ui.md`）**：
    - 统一基础原语组件（`components/ui` 只按 `variant`/`size` 选用，不在业务侧到处覆盖样式）；
    - 大型常驻组件（`ChatView` / `ChatComposer`）避免 V8 闭包共享渲染 scope 导致旧 render 驻留内存，对向外传递的回调统一使用稳定引用封装（`useStableCallback` + 模块级工厂）；
    - 文本方向与路径渲染规范（路径/命令/分支固定 `dir="ltr"`，自然语言截断使用 `dir="auto"`），保证长流式输出下掉帧即 Bug；
  - **品牌边界**：代码与交互模式可充分参考 T3 Code，但**严禁复用 T3 Code 的名称、Logo、图标与品牌视觉资产**，统一使用 `portable-devshell` 自有标识。
- **独立 TUI（`extensions/harness/packages/tui`）**：
  - 完全独立于主 `packages/tui`，通过 `devshell-harness tui`（或 `devshell harness tui` 透传）启动；
  - 消费同一套 `client-runtime`，支持键盘快速切换 `/<sid>/...` 节点、流式阅读、原地一键审批与随时接管，适合本机终端与 SSH 场景。

---

## 6. 安全与运维边界

1. **认证链路**：
   - 经 Control 代理访问时，强制复用 Control 的 OAuth2 / Session 认证，Control 与 `harness-daemon` 之间校验随机生成的每启动周期 `gatewayToken`；
   - `harness-daemon` 默认仅监听 `127.0.0.1` 或本地 UDS，绝不默认暴露 `0.0.0.0`。
2. **Per-Thread Bridge 最小权限**：
   - 每个 Thread 的 MCP Bridge Token 严格限制可见 Instance 列表、最大子 Agent 派生深度（默认 `maxDepth = 2`）、最大并发子 Agent 数与预算上限，防止递归自我复制失控。
3. **Secret 隔离**：
   - 模型 API Key 与 Bot Token 加密存放在 `harness-daemon` 独立配置/凭据存储中（或按需读取 DevShell Secret Vault），绝不写入事件日志、Memory 或 Prompt 历史，审计日志自动脱敏。
4. **独立数据目录与故障恢复**：
   - 所有状态收敛在 `~/.devshell/extensions/harness/`（或 `DEVSHELL_HARNESS_HOME`）：`harness.db`（SQLite WAL）、`artifacts/`、`logs/`；
   - 进程重启时，Orchestrator 自动将未终结的孤儿 Run 标记为 `interrupted` 并清理悬空子进程，不盲目重放已失去进程句柄的副作用。

---

## 7. 参考项目与代码 / UI 借鉴矩阵

实现阶段应**主动大量参考以下成熟项目的架构与交互细节**，避免重复造轮子，同时严格遵守各项目的许可证与商标边界：

| 参考项目 | 许可证 / 合规提示 | 重点参考的模块与设计 |
| :--- | :--- | :--- |
| **[`pingdotgg/t3code`](https://github.com/pingdotgg/t3code)**（首选参考） | **MIT**（代码可参考/借鉴；**严禁使用 T3 Code 商标、名称、Logo 与品牌视觉**） | **WebUI 整体交互与视觉层级**（三栏工作台、Thread 树、Diff Review、Composer 槽位、原语规范、防 V8 闭包内存泄漏）；`packages/client-runtime` 连接监督与 Partial Snapshot；`orchestration-v2`（Orchestrator + `EventSink` + `EffectWorker` 分 lane）；`packages/provider-core` / `effect-codex-app-server` / `provider-acp`；Hidden Git Ref Checkpoint |
| **Orca**（Stably AI） | **MIT** | 多 Worktree 并行调度面板、行级 Diff 审查批注直接打回 Agent、Coordinator 自动拆解派发给异构 CLI 并汇总合并的体验 |
| **[`fwerkor/local-shell-mcp`](https://github.com/fwerkor/local-shell-mcp)** | 按仓库 LICENSE 核对后借鉴设计 | Controller 统一持有的 SQLite 状态模型、多协议 Model Channels（含虚拟路由/权重/Fallback）、无损原文 + 独立 Compaction、Goals 与定时自动化会话 |
| **[`Rukkhadevata123/formlight-agent`](https://github.com/Rukkhadevata123/formlight-agent)** | 按仓库 LICENSE 核对后借鉴设计 | `--replay` 离线确定性回放测试框架、OpenAI Responses API 原生流式、`Enter` 追加本轮 / `Alt+Enter` 排队下轮的简洁交互与显式预算控制 |
| **[`miyu-agent/miyu`](https://github.com/miyu-agent/miyu)** | **AGPL-3.0-or-later**（仅参考架构理念与产品交互，**严禁直接拷贝其源码**） | 极简轻量化核心 + 可插拔外围包模式（将 IM Bot 如 Telegram/QQ 与语音等作为独立外围模块，不膨胀核心内核） |

---

## 8. 分阶段实施与旧 `extensions/agent` 退役路线

遵循「并行新起 → 闭环验证 → 灰度切换 → 清理退役」四阶段推进，确保全过程对主仓库零破坏：

| 阶段 | 核心交付 | 验收门禁（Done 定义） |
| :--- | :--- | :--- |
| **Phase 0：骨架与双进程通路** | 建立 `extensions/harness` 多包骨架 + 极薄 Extension 壳；打通 `Control → harness-daemon` 拉起保活、`/web/extensions/harness` HTTP+WS 反代、`bridge-devshell` 本地 IPC 建连 | Control 启动/重启/关闭干净管理 daemon；杀掉 daemon 不影响主 Control/Worker/主 TUI；`typecheck` + `check:domain-imports` 全绿 |
| **Phase 1：内核 + Native + Replay** | 完成 `contracts`、SQLite `EventSink` + `EffectWorker`、`driver-native`（至少支持 OpenAI Responses + Anthropic）、`ContextCompiler` 与离线 Replay 测试 | 离线 Replay 回归覆盖多轮工具调用、Steer、Abort、Compaction、重启恢复；`bridge-devshell` 可直调本机及远程 Worker 工具 |
| **Phase 2：外部 CLI 驱动 + Bridge 互调** | 实现 `driver-claude`、`driver-codex`、Per-Thread Scoped MCP Bridge（`/<sid>/...` 寻址 + DevShell 工具 + 统一 Memory + `agent_spawn/poll/interact/manage` + 自动唤醒）、统一审批与 Hidden Git Ref Checkpoint | 端到端跑通：**Native 调度 Claude Code 写代码 → 调 Codex 审查 → 共享 Memory 检索 → 统一审批确认 → 回滚 Checkpoint** |
| **Phase 3：双端投影（T3 级 WebUI + 独立 TUI）** | 完成 `client-runtime`、参考 T3 Code 打造的独立 Vite WebUI（含 Diff Review / Thread 树 / 审批 / PTY 面板）、独立 `harness-tui` | 同一 Thread 在 WebUI 与独立 TUI 实时双向同步、断线按 `(seq, eventLogId)` 无损续传、手机端经 Control OAuth2 审批顺畅 |
| **Phase 4：Bot/自动化 + ACP + 旧版退役** | 补齐 `driver-acp`（吃掉 OpenCode/Pi/Gemini CLI）、首个 IM Bot 渠道与 Cron Trigger；将默认推荐切至 `harness`，观察稳定后删除 `extensions/agent`（含 Pi 适配与 vendored `pi-web`）及 `scripts/package-agent.mjs` 旧逻辑 | 新扩展覆盖旧 `extensions/agent` 全部核心场景（保留独立 MCP Shim 若外部静态配置仍需）；CI、发布打包与文档索引同步清理完毕 |

---

## 9. 文档维护约定（防腐化规则）

为保证本文档长期可维护、与代码同步演进，遵循以下维护规则：

1. **只记录契约与边界，不粘贴易腐细节**：本文档不写具体字段全量代码清单或逐行实现；完整字段定义以 `extensions/harness/packages/contracts` 源码为准。
2. **变更联动清单**：
   - 新增/删除子包或调整包依赖方向 → 同步更新 **第 4 节** 与 `check:domain-imports`；
   - 调整 `EngineDriver` 能力矩阵或新增第一方 Driver → 同步更新 **第 5.2 节**；
   - 变更 `/<sid>/...` 寻址、Bridge 工具集、跨 Session ACL 或唤醒策略 → 同步更新 **第 5.3 节** 与 **第 6 节**；
   - 每个 Phase 验收完成后 → 更新 **第 8 节** 状态并在文档顶部补充当前里程碑。
3. **架构决策变更（ADR 轻量记录）**：若后续决定打破任一 `INV-*` 不变量（例如引入远程集群部署或多节点共享数据库），必须在文末追加带日期的变更记录，说明弃用原因与替代约束。
