# 端点 Remote 支持、多租户 ACL 与默认 Code Mode 设计方案

> **演进说明（`v1.4.0`）**：跨实例 ACL、Context `mask` 与控制面权限裁决已在 `v1.4.0` 统一收口到 `ObjectCore` 空间投影模型，且 `/mcp/stateless` 已支持无状态 `code_eval`；最新授权与投影规范请以 [Object-Capability 架构设计](./object-capability-design.md) 为准。

本文档定义 `portable-devshell` 跨所有模型端点统一 **Remote 跨机执行**、**多租户跨 Instance ACL**、**默认 Code Mode** 与 **Pi Freeform 适配** 的架构规范与实施清单。

---

## 1. 设计目标与核心不变量

### 1.1 目标

1. **底层通道统一，模型可见面薄投影**：
   - Control 在模型不可见的底层通道中**透传** Worker 的原始结构化结果、流式进度（`onProgress`）、结构化错误与 canonical tool catalog，并合并 Control 原生工具（`code_eval`、`environ_info`、`environ_remote`）；
   - Control 统一收口 Context 生命周期、跨 Instance 路由与多租户 ACL 裁决；
   - 模型投影（schema 裁剪、结果纯文本压缩、会话内短整数 `taskHandles`、Pi Freeform 语法壳）保留在共享投影库 `@portable-devshell/shared` 与各消费端最外层，避免在 Control RPC 中写死单一呈现格式。
2. **`environ_info` 与 `environ_remote` 成对出现（对称不变量）**：
   - **手动管理环境的端点**（模型需显式调用 `environ_info`）：成对暴露 `environ_remote`，主环境与远程环境均由模型显式管理；
   - **自动管理环境的端点**（外层自动托管主环境、隐藏 `environ_info`）：成对隐藏 `environ_remote`，远程环境同样由外层/Control 自动托管；
   - **无状态端点**（`/stateless`，无 `environ_info`）：不暴露 `environ_remote`，直接通过绝对路径与可选 `instance` 执行。
3. **默认放开 Remote 与 Code Mode**：
   - 所有受支持端点默认启用跨 Instance 执行与 `code_eval`（`/stateless` 保持无 Context、无 `code_eval` 的纯基础 Worker 工具集合）；
   - 保留显式关闭开关（如 `--no-code-mode` / `DEVSHELL_AGENT_CODE_MODE=0`），以及通过 ACL 将单入口收窄为 `[]`。
4. **安全边界与协议形态正交**：
   - 能否发现和路由到目标 Instance，统一由入口 Instance 的 **跨 Instance ACL**（叠加 Context `mask` 及目标侧 `approvalPolicy` / `security.mode`）裁决，而非按端点 URL 或本地/远程形态硬编码放行或禁用。

### 1.2 非目标

- 不让 Pi 经由 `ExplicitMcpShim` / HTTP `/mcp/explicit` 转发（会丢失 TUI diff 渲染、工作区资源加载所需的结构化数据与流式进度，并强依赖开启 HTTP MCP）；
- 不新增专用的 `/<instance>/mcp/freeform` MCP 端点（标准 MCP 协议不包含 Lark constrained sampling 语义）；
- 不引入有状态的“当前活跃远程切换”（如 `environ_remote(command="use")`），避免并发 tool calls 产生跨机竞态；
- 不改变“Instance 配置不持久化默认 workspace”的既有架构不变量。

---

## 2. 全端点契约矩阵

| 端点 / 入口 | 环境管理模式 | `environ_info` / `environ_remote` | Worker 工具 `instance` 参数 | `code_eval` 默认状态 | `file_edit` 形态 | 远程默认 workspace |
| --- | --- | --- | --- | --- | --- | --- |
| `/<inst>/mcp` (`openai-session`) | 手动 | **成对暴露** | 暴露（ACL 校验） | 开启 | JSON | 无（需 `environ_remote attach`） |
| `/<inst>/mcp/agy-session` | 手动 | **成对暴露** | 暴露（ACL 校验） | 开启 | JSON | 无（需 `environ_remote attach`） |
| `/<inst>/mcp/explicit` | 手动 | **成对暴露** | 暴露（ACL 校验） | 开启 | JSON | 无（需 `environ_remote attach`） |
| `/<inst>/mcp/stateless` | 无状态 | **成对隐藏** | 暴露（ACL 校验） | 关闭（无 Context） | JSON（绝对路径） | 无（每次必传绝对路径 / `cwd`） |
| Pi 原生 (`StandaloneClient`) | 自动 | **成对隐藏** | 暴露（ACL 校验） | **默认开启** | **Freeform**（首行可选 `instance: <name>`） | 自动附着远程 `homeDirectory` |
| 嵌入式 Agent / OpenCode (`AgentToolAdapter`) | 自动 | **成对隐藏** | 暴露（ACL 校验） | **默认开启** | Pi 走 Freeform / OpenCode 走 JSON | 自动附着远程 `homeDirectory` |
| `ExplicitMcpShim` (`devshell-agent-mcp`) | 自动 | **成对隐藏** | 暴露（ACL 校验） | **默认开启** | JSON | 自动附着远程 `homeDirectory` |

> 说明：`openai-session` 与 `agy-session` 虽通过客户端 metadata 自动绑定 `ctxId`，但仍要求模型显式调用 `environ_info(workspace)` 初始化工作区，因此按 `environ_info` / `environ_remote` 成对原则归入**手动环境管理端点**。

---

## 3. 跨 Instance 多租户 ACL 模型

### 3.1 配置格式（兼容 v4 TOML）

在 Instance 配置的 `[security]` 节中新增 `remote` 字段，不升级配置文件版本号（保持 `version = 4`）：

```toml
# ~/.devshell/control/instances/<name>.toml
[security]
mode = "disabled"
remote = ["*"] # 全部受管 instance；可收窄为 ["aromatic-pc", "build-box"] 或 []
```

类型与归一化规则：

| 输入写法 | 归一化落盘值 | 语义 |
| --- | --- | --- |
| 省略（缺省 / 存量配置） | `["*"]` | 默认放开，允许访问 Control 下的所有受管 Instance |
| `"*"` 或 `["*"]` | `["*"]` | 允许访问所有受管 Instance（`*` 不在合法 Instance 名字符集内，零歧义） |
| `["worker-a", "worker-b"]` | `["worker-a", "worker-b"]` | 精确白名单，仅允许列表中的目标 Instance |
| `[]` | `[]` | 禁止跨 Instance 访问（仅允许当前入口 Instance 自身） |

校验约束：
- 内部存储与序列化统一为去重后的 `string[]`；
- 非 `"*"` 条目必须符合合法 Instance 命名规则；
- 若数组同时包含 `"*"` 与其他名称，归一化为 `["*"]` 或在语义校验阶段提示冲突（实现时以规范化或显式报错择一固定）；
- 访问入口 Instance 自身始终允许，不受 `security.remote` 拦截。

### 3.2 裁决语义与统一校验点

在 Control 侧提供单一权威判定能力（例如 `InstanceAccessPolicy` / `assertRemoteInstanceAllowed(entryInstance, targetInstance)` 与 `filterAllowedRemoteInstances(entryInstance, candidates)`）：

1. **非传递性（Non-transitive）**：
   - ACL 始终绑定在**会话/请求的入口 Instance** 上；
   - 若入口 A 允许 B、B 允许 C，从 A 发起的任何调用（含 `code_eval`、远程 `bash_run` 等）仍按 A 的 ACL 校验，不能经 B 跳到 C。
2. **发现与执行同源**：
   - **发现面**：`bash_run` 中模型侧 `devshell` shim 的 `devshell instance list/status/logs`（经 [Broker.ts](../../packages/control/src/extension/api/point/cli/command/Broker.ts) 与 [InstanceCapability.ts](../../extensions/instance/src/builtin/InstanceCapability.ts)）以及 Code Mode 的 `devshell.instance.list/status/logs`（原 `packages/control/src/code/registry/ControlNativeProvider.ts`，现由统一 `SpaceProjection` 驱动）严格按入口 ACL 过滤显示，未授权 Instance 彻底不可见；
   - **执行面**：`environ_remote(attach/mask)`、MCP `instance` 路由、`/stateless` `instance` 路由、`code_eval` 的 `devshell.instance(...)`、自动端点工具路由全部经过同一校验点。
3. **实例创建门禁（仅 `"*"` 允许 `devshell instance create`）**：
   - 模型侧 `devshell instance create` 仅在入口 Instance 的 `security.remote` 包含 `"*"`（即全量管理权限）时允许执行；
   - `security.remote` 为精确白名单数组或 `[]` 时，Control 侧必须拒绝 `devshell instance create`（防止受限租户通过新建 Instance 绕过自身 ACL 边界）。
4. **与 Context `mask` 及目标侧策略叠加**：
   - 手动端点中，有效权限 = `入口 ACL ∩ (非 Context masked)`；`mask` 依然是当前 Context 的单调不可逆自限权；
   - 目标 Instance 自身的 `approvalPolicy`、`security.mode` 和 Worker 权限在目标执行前独立生效（ACL 裁决“能否到达”，目标策略裁决“到达后能否执行”）。
5. **本地自动端点一致性**：
   - Pi 原生与嵌入式 Agent 同样遵循其绑定入口 Instance 的 `security.remote` ACL（默认 `["*"]` 自动放开；多租户或受限场景下收窄入口配置即对所有端点生效）。
6. **不泄露未授权目标信息**：
   - 请求未授权目标时返回统一的权限/目标不可用错误，不暴露目标是否存在、在线状态或主机配置。

---

## 4. 自动端点的远程默认 Workspace 规则

### 4.1 生效范围

**仅在自动管理端点生效**（Pi 原生、嵌入式 Agent / OpenCode、`ExplicitMcpShim`）。  
手动管理端点（`openai-session` / `agy-session` / `explicit`）保持既有语义：未 `environ_remote(attach, handle, workspace)` 的远程 Instance 仍返回明确错误要求先 attach。

### 4.2 懒加载自动附着流程（`homeDirectory`）

当自动管理端点的会话首次将 ToolCall 路由到非入口远程 Instance `T` 时：

```text
ToolCall(instance = T, ...)
  │
  ├─ 1. 校验入口 Instance ACL 是否允许 T
  ├─ 2. 若当前 Context 已存在 T 的有效 attachment → 直接使用
  ├─ 3. 否则自动 attach T：
  │      a. acquireReference(ctxId, T)（按需拉起 SSH/容器；离线 reverse 返回既有 reverseSelfManagedOffline）
  │      b. 读取 T 的 Worker handshake.homeDirectory
  │      c. prepareWorkspace(homeDirectory) 并持久化到当前 Context.environments
  └─ 4. 执行本次 ToolCall
```

### 4.3 边界与自愈行为

1. **Context 过期与重建自愈**：
   - 当底层 Context 过期或重建时，主工作区和后续访问到的远程 Instance 均按同一机制自动恢复，彻底消除此前 `ExplicitMcpShim` 在 `ctxId` 续期后丢失手动远程 attach 状态的问题。
2. **与目标 `security.mode` 的交互**：
   - 目标 `security.mode = "disabled"`：相对路径基于远程 `homeDirectory`，同时允许直接访问任意绝对路径（如 `/srv/app`）；
   - 目标 `security.mode = "workspace"`：自动绑定到 `homeDirectory` 会自然将访问范围限制在远程家目录内；越界错误文案需明确提示远程自动托管默认绑定了 home 目录并受目标 `security.mode = "workspace"` 约束。
3. **防止盲扫大型 `$HOME`**：
   - 工具 `instance` 参数说明中明确提示：跨机调用默认工作目录为目标机器 home 目录，远程 `file_glob` / `file_grep` / `file_edit` 建议优先传入具体目录或绝对路径。
4. **`stateless` 端点行为**：
   - `/stateless` 不创建 Context，也不附着 `homeDirectory`；
   - 经入口 ACL 校验通过后，直接将带绝对 `path` / 绝对 `cwd` 的工具调用分发至目标 Instance 的 stateless 作用域执行。

---

## 5. Control 底层通道统一与消费端分层

```text
Worker (单机 canonical schema / 原始结构化结果 / 流式进度)
        ▲
        │
Control 统一执行与会话层（模型不可见）
  - 透传 Worker 原始结构化结果、进度、错误与 tool catalog
  - 合并 Control 工具（code_eval / environ_info / environ_remote）
  - 统一收口 Context 生命周期（自动托管 / 手动管理）
  - 统一收口跨 Instance 路由与入口 ACL 校验
        ▲                                      ▲
        │ Control Channel / 统一会话 API        │ HTTP MCP
┌───────┴──────────────────────────┐    ┌──────┴────────────────────────┐
│ 共享 Agent 会话内核               │    │ 原生 MCP 端点                  │
│ (自动 Context + 自动 remote 路由  │    │ - openai-session (手+App)     │
│  + 原始结构化结果/进度透传)       │    │ - agy-session (手+文本)        │
└───┬──────────────┬───────────┬───┘    │ - explicit (手+ctxId+文本)     │
    │              │           │        │ - stateless (无状态+ACL路由)   │
    ▼              ▼           ▼        └───────────────────────────────┘
Pi Adapter     OpenCode    ExplicitMcpShim
- 消费原始结构  - 消费原始   - 对外暴露 stdio/http MCP
  画 TUI diff    结果与工具  - 套 AgentProjection 压文本
- 加载项目资源  - 套共享投影 - 隐藏 environ_info &
- 套共享投影                 environ_remote
  + taskHandles              (连远端无 Control 通道时
- 加 Freeform 壳              可继续兼容上游 /explicit)
```

关键收敛点：
- **Pi 原生（[StandaloneClient.ts](../../extensions/agent/src/provider/pi/adapt/StandaloneClient.ts)）与嵌入式 Agent（[AgentToolAdapter.ts](../../extensions/agent/src/builtin/AgentToolAdapter.ts)）** 接入 Control 的 Context-backed 统一会话能力，不再死绑单实例 `control.tool(instance)` / 单实例 `workerDelegate`；
- 接入后，Pi 与嵌入式 Agent 内的 `code_eval` 自然拥有活跃 `ctxId` 与入口 ACL，消除当时 `packages/control/src/code/Service.ts:102-105` 因无 Context 导致的跨机失败；
- **`ExplicitMcpShim` 移除手动 `--remote` 暴露 `environ_remote` 的特例**：隐藏 `environ_info` 的同时也隐藏 `environ_remote`，所有 Worker 工具在入口 ACL 允许时默认带可选 `instance` 参数并走自动附着。

---

## 6. Freeform 工具的 Remote 适配规范

### 6.1 `code_eval`

- **无需外层 `instance` 参数**：Freeform 载荷保持纯 JS 源码，跨机编排原生通过 `devshell.instance(...)` 完成；
- 在自动管理端点（无 `environ_remote`、无 opaque handle 流程）中，支持在入口 ACL 允许的范围内直接通过 `devshell.instance.list()` 发现可见 Instance 并以 `devshell.instance({ name, workspace? })`（省略 `workspace` 时自动回退到远程 `homeDirectory`）或既有 `{ handle, workspace }` 调用。

### 6.2 `bash_run`

- 保持标准 JSON function calling schema，包含可选 `instance` 参数，不做单字符串 Freeform。

### 6.3 `file_edit`（Pi Freeform 首行可选 `instance:` 信封）

不再因工具 schema 含 `instance` 而放弃 OpenAI Lark constrained sampling（解除当前 [Bridge.ts:357-359](../../extensions/agent/src/provider/pi/adapt/Bridge.ts#L357-L359) 的退化限制）：

1. **协议格式**：位置固定在整份补丁第一行（`*** Begin Patch` 之前），默认目标时省略，路由远程时显式声明：
   ```text
   instance: aromatic-pc
   *** Begin Patch
   *** Update File: /srv/app/src/index.ts
   @@
   -old
   +new
   *** End Patch
   ```
2. **Lark Grammar（启用远程路由时）**：
   ```lark
   start: instance_header? begin_patch operation+ end_patch
   instance_header: "instance: " INSTANCE LF
   INSTANCE: /[A-Za-z0-9][A-Za-z0-9._-]*/
   ```
   - 首字符严格 LL(1) 分叉（`i` vs `*`），无回溯歧义；
   - 入口 ACL 为 `[]`（无任何远程可用）时，继续使用不含 `instance_header` 的纯补丁 grammar。
3. **解析与防呆规则**：
   - Pi Adapter 在 `execute()` 中检查 `changes` 首行是否匹配 `/^instance:\s*([^\r\n]+)\r?\n/`：
     - 匹配且当前会话允许远程路由：校验名称合法性，剥离第一行，将 `{ instance, changes: rest }` 提交给 Control（底层 Worker 补丁解析器零改动）；
     - 匹配但当前会话不允许远程路由（如 ACL 为 `[]`）：**显式报错拒绝**，严禁静默丢弃 `instance:` 行而误改主工作区文件；
   - 非 grammar Provider 降级到 JSON function calling 时，同样兼容 `changes` 首行 `instance: <name>\n`（或在支持 JSON 参数的路径接受标准 `instance` 字段，两者同时出现且冲突时直接报错）。

---

## 7. 改动清单（按阶段）

### Phase 1：配置模型与跨 Instance ACL（Shared + Control）

- [packages/shared/src/control/config/Model.ts](../../packages/shared/src/control/config/Model.ts)
  - 在 `ControlInstanceSecurityConfig` 中新增 `remote: string[]`（以及 draft/patch 兼容 `string | string[]`）。
- [packages/shared/src/control/config/Parse.ts](../../packages/shared/src/control/config/Parse.ts)、[Normalize.ts](../../packages/shared/src/control/config/Normalize.ts)、[Validate.ts](../../packages/shared/src/control/config/Validate.ts)
  - 解析 `"*"` / `string[]` 并归一化为 `string[]`（默认 `["*"]`），校验非 `"*"` Instance 名称格式。
- [packages/control/src/config/store/document/Instance.ts](../../packages/control/src/config/store/document/Instance.ts)
  - v4 TOML 读写支持 `[security].remote`，存量无该字段文件默认归一化为 `["*"]`。
- [packages/control/src/instance/](../../packages/control/src/instance/)（新增或扩展访问策略模块）
  - 提供单一权威的 `assertRemoteInstanceAllowed(entryInstance, targetInstance)` 与 `filterAllowedRemoteInstances(entryInstance, candidates)`。
- CLI / TUI / Web 配置展示与编辑（[packages/cli/src/](../../packages/cli/src/)、[packages/tui/src/](../../packages/tui/src/)、[packages/web/src/](../../packages/web/src/)）
  - 支持查看与修改 `security.remote`。

### Phase 2：Control 统一自动托管与多实例执行（Context + Code Mode + CLI Broker + Worker Capability）

- [packages/control/src/context/service/Scope.ts](../../packages/control/src/context/service/Scope.ts)、[packages/control/src/context/service/index.ts](../../packages/control/src/context/service/index.ts)、[packages/control/src/context/tool/Runtime.ts](../../packages/control/src/context/tool/Runtime.ts)
  - 为自动管理模式增加 `ensureAutoRemoteAttached(ctxId, entryInstance, targetInstance)`：校验入口 ACL -> `acquireReference` -> 读取 Worker `homeDirectory` -> `prepareWorkspace(homeDirectory)`；
  - 保持手动端点（`environ_remote`）的显式 attach 校验，同时叠加入口 ACL 检查；
  - `security.mode = "workspace"` 越界时补充清晰错误提示。
- `packages/control/src/code/Service.ts`、`packages/control/src/code/registry/ControlNativeProvider.ts`、`packages/control/src/code/tool/Installer.ts`（后收敛至统一对象能力与 `SpaceProjection`）
  - `devshell.instance.list/status/logs` 与 `devshell.instance(...)` 接入入口 ACL 过滤与校验；
  - 自动管理会话支持按名称（省略 `workspace` 时自动回退远程 `homeDirectory`）解析跨机目标。
- [packages/control/src/extension/api/point/cli/command/Broker.ts](../../packages/control/src/extension/api/point/cli/command/Broker.ts) & [extensions/instance/src/builtin/InstanceCapability.ts](../../extensions/instance/src/builtin/InstanceCapability.ts)
  - `devshell` shim 的 `devshell instance list/status/logs` 在 Control 侧（`instanceReference` / Broker 边界）严格按入口 ACL 过滤显示；在自动管理端点中可展示可见目标状态而不强制要求 `environ_remote` handle 流程；
  - 对 `devshell instance create` 强制校验入口 `security.remote` 必须包含 `"*"`，非 `"*"` 时在 Control 侧直接拒绝。
- [packages/control/src/extension/api/cap/worker/index.ts](../../packages/control/src/extension/api/cap/worker/index.ts) & Control Tool Session / Route
  - 支持基于入口 Instance + 自动 Context 的多实例 ToolCall 分发，透传原始结构化结果、流式 `onProgress` 与结构化错误，供 Pi 与嵌入式 Agent 统一消费。

### Phase 3：MCP 端点规范化（`packages/mcp`）

- [packages/mcp/src/protocol/tool/Catalog.ts](../../packages/mcp/src/protocol/tool/Catalog.ts)
  - 解除 `stateless` 硬编码关闭 `instanceRoutingEnabled` 的限制，改为按入口 ACL（`security.remote.length > 0`）决定是否向 Worker 工具注入可选 `instance` 参数；
  - 入口 ACL 为 `[]` 时，所有 MCP 端点自动隐藏不必要的 `instance` 参数（手动端点若仍保留 `environ_remote` 也与 ACL 联动）。
- [packages/mcp/src/protocol/dispatch/Dispatch.ts](../../packages/mcp/src/protocol/dispatch/Dispatch.ts)
  - 为 `stateless` 与 Context-bound 端点统一增加入口 ACL 校验；`stateless` 允许在 ACL 范围内跨 `instance` 路由（仍要求绝对路径 / `cwd`，不创建 Context）。
- [packages/mcp/src/server/Host.ts](../../packages/mcp/src/server/Host.ts) & [packages/control/src/server/mcp/Runtime.ts](../../packages/control/src/server/mcp/Runtime.ts)（原 `Endpoint.ts`）
  - 将入口 Instance 的 remote ACL / 动态配置能力接入 `McpEndpoint`。

### Phase 4：Agent 共享投影、Pi Freeform 与 `ExplicitMcpShim` 收敛

- [packages/shared/src/execution/toolcall/AgentProjection.ts](../../packages/shared/src/execution/toolcall/AgentProjection.ts)
  - `isAgentCodeModeEnabled` 改为**默认 `true`**（显式 `0`/`false`/`no`/`off` 关闭）；
  - 贯彻 `environ_info` / `environ_remote` 成对隐藏：在自动管理投影中同时隐藏两者，默认保留 Worker 工具的 `instance` 路由参数（当入口允许 remote 时），在 `instance` 描述中提示默认目录为目标机器 home。
- [extensions/agent/src/provider/pi/adapt/Bridge.ts](../../extensions/agent/src/provider/pi/adapt/Bridge.ts)
  - 为启用 remote 的 `file_edit` 提供带 `instance_header?` 的 Lark grammar；
  - 在 `execute()` 中解析并剥离首行 `instance: <name>\n`，未启用 remote 时出现 `instance:` 首行显式报错拒绝。
- [extensions/agent/src/provider/pi/adapt/StandaloneClient.ts](../../extensions/agent/src/provider/pi/adapt/StandaloneClient.ts) & [extensions/agent/src/builtin/AgentToolAdapter.ts](../../extensions/agent/src/builtin/AgentToolAdapter.ts)
  - 切换至 Control 统一 Context-backed 多实例会话，默认开启 `codeMode` 与自动 remote 路由，保持原始结构化结果/进度透传给 Pi TUI 渲染与 `WorkspaceResources`。
- [extensions/agent/src/provider/mcp/ExplicitMcpShim.ts](../../extensions/agent/src/provider/mcp/ExplicitMcpShim.ts) & [CliEntry.ts](../../extensions/agent/src/provider/mcp/CliEntry.ts)
  - 移除暴露 `environ_remote` 的半自动开关语义；默认开启 `codeMode` 与自动 remote（走底层自动 attach + 过期自动恢复），隐藏 `environ_info` 和 `environ_remote`。

### Phase 5：测试与用户文档更新

- **单元测试与集成测试**：
  - 配置解析/归一化/校验测试（`security.remote` 省略、`"*"`、`["*"]`、`[]`、白名单、非法名）；
  - Control ACL 单元测试（非传递性、发现与执行同源、`devshell` shim `instance list` 按 ACL 过滤、非 `"*"` 拒绝 `devshell instance create`、`mask` 叠加、目标 `approvalPolicy` / `security.mode` 独立生效）；
  - 自动端点远程默认 `homeDirectory` 附着与 Context 过期重建恢复测试；
  - MCP `/stateless` 跨 Instance ACL 放行与拒绝测试；
  - `AgentProjection`、`ExplicitMcpShim`、Pi `file_edit` 首行 `instance:` Freeform 解析/防呆/语法测试；
  - Pi 原生 `code_eval` 跨机编排回归测试。
- **用户文档同步**：
  - [docs/concepts/mcp.md](../concepts/mcp.md)、[docs/concepts/context.md](../concepts/context.md)、[docs/getting-started/agent.md](../getting-started/agent.md)、[docs/getting-started/clients.md](../getting-started/clients.md)、[docs/tools/code.md](../tools/code.md)、[docs/operations/configuration.md](../operations/configuration.md)、[docs/operations/security.md](../operations/security.md)。
