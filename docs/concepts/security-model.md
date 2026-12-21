# 安全模型与权限边界

Portable Devshell 的安全设计遵循**纵深防御（Defense in Depth）**与**职责清晰分层**原则：认证、命名空间授权、工具调用审批、密钥管理以及宿主机/容器隔离分别由不同层承担，互不替代，也不假设单一防线永不失效。

本文面向用户与运维/开发者，说明 `v1.4.0` 的整体安全边界；具体配置项见 [配置说明](../operations/configuration.md) 与 [安全运维指南](../operations/security.md)，ToolCall 内部管线细节见 [ToolCall Boundary](../development/toolcall-boundary.md)。

---

## 四层纵深防御总览

```text
[第 1 层：接入认证与传输保护]
  OAuth2 (PKCE + 一次性刷新轮换) / Bearer Token / Pair Code / Web Session
  单端口 TLS 1.3 + SPKI SHA-256 固定（Reverse Worker）/ 本机 IPC Socket 权限
        │
        ▼
[第 2 层：ObjectCore 命名空间与策略裁决]
  Root Namespace vs Context Space（非传递 bind mount）
  security.remote 白名单 + Context mask（单调收敛）+ RevocationLease 实时撤权
        │
        ▼
[第 3 层：Core ToolCall 管线、审批与密钥库]
  inbound Review（人工审批等待，不占并发槽）→ inbound Rewrite（密钥注入）
  Secret Vault 作用域隔离 + outbound Rewrite（敏感输出脱敏）→ Audit 审计
        │
        ▼
[第 4 层：Worker 执行端边界与 OS 沙箱]
  WorkspaceSecurityPolicy（路径越界/符号链接逃逸拦截）
  可选 OS 级沙箱（Linux Landlock / bubblewrap、macOS Seatbelt、Windows fail-closed）
```

> **重要边界**：第 2 层的 Instance 隔离属于**对象调用与逻辑管理边界**。如果两个 `local` 实例以同一个操作系统用户运行且未开启 OS 沙箱或容器隔离，即使它们在 DevShell 对象树里互不可达，也不能据此推断它们的子进程无法读写同一宿主机磁盘文件。文件、进程和凭证的物理隔离始终由操作系统权限、Sandbox 或容器负责。

---

## 第 1 层：身份认证与传输安全

### 客户端与管理面认证

Control 支持多类认证通道，并按主体角色（`Actor`）映射权限：

- **Owner 会话**：本机受信任 IPC Socket，以及通过 OAuth2、Bearer Token、Pair Code 或 Web Session 完成完整 Owner 认证的会话。Owner 平权访问 Root Namespace，所有操作均带认证通道标识进入审计。
- **MCP / Agent 会话**：接入具体实例端点（如 `/<inst>/mcp` 或 `/<inst>/mcp/stateless`）的客户端，以 `mcp-client` 身份进入受入口策略裁剪的 Context Space，无法越级访问 `/control/*`（除非显式配置了细粒度 `[security.control].instances` 委托）。
- **OAuth2 安全加固**：
  - 授权码流程强制 PKCE。
  - Refresh Token 采用**一次性原子轮换（Single-Use Atomic Rotation）**；一旦检测到已使用过的旧 Refresh Token 被重放，Control 立即吊销整个令牌族（Token Family），迫使重新认证。
  - JWKS 密钥发布采用原子硬链接替换，避免并发读取到半写入状态。

### 节点间传输保护

- **Unified 单端口 TLS**：开启 `[network] mode = "unified"` 后，HTTP/MCP/WebSocket 管理与反向连接收敛到统一 TLS 端口，支持自签或外部证书。
- **SPKI SHA-256 证书固定**：Reverse Worker 建立长连接时校验证书公钥指纹（SPKI Pinning），防止中间人劫持或误连不可信 Control。
- **容器归属校验**：Docker / Podman Provider 在复用或操作目标容器前，校验 `Container ID + StartedAt` 二元组，防止容器被销毁重建后复用同名容器造成越权操作。

---

## 第 2 层：ObjectCore 授权、非传递访问与插件委托

### 入口白名单与单调 `mask`

- **入口白名单（`security.remote`）**：跨实例访问必须由**原始入口实例**显式允许。A 允许 B 且 B 允许 C 时，从 A 进入的会话仍只能看到 A 和 B，看不到 C。
- **单调收敛（`mask`）**：Context 可以主动屏蔽某些实例或能力以缩小攻击面（例如屏蔽写文件或屏蔽某个远端节点）。`mask` 不可在 Context 内部撤销，且在 Context 经历 TTL 休眠与恢复后依然生效。
- **策略变更实时生效**：当管理员收紧 `security.remote`、禁用插件或触发 `mask` 时，Control 立即失效投影缓存并对活跃长操作触发 `RevocationLease` 撤权；已缓存的旧句柄与 `.d.ts` 声明不能绕过新策略。

### 插件安全与最小委托（`install = trust`）

DevShell 采用明确的**安装即信任 + 运行时最小委托**模型：

- 安装插件时由管理员决定信任边界；每个实例可通过 `[extensions.<id>]` 独立控制是否启用插件及其细粒度权限。
- 当插件在一次调用中回调其他 DevShell 能力时，宿主签发一个短生命周期、不透明的 `invocationToken`，精确绑定**本次调用、插件身份、上游 `actor`、`effectiveSpace` 与已裁剪的委托范围**。
- 插件能行使的有效权限严格等于：**调用者当前有效权限 ∩ 插件声明且获准的依赖权限**。
  - 内置插件与第三方插件遵循完全相同的规则，内置插件也不能借 Owner 身份调用未声明获准的能力（例如只获准 `file.read` 的插件不能借机调用 `secret`）。
  - 跨插件链式调用逐层取交集，绝不恢复上游权限；调用结束或取消后 `invocationToken` 立即失效。

---

## 第 3 层：ToolCall 审批管线与密钥库（Secret Vault）

### 两条执行路径的信任分工

在 `v1.4.0` 中，模型和用户调用的能力根据落点分为两条路径，安全职责各自闭环：

| 维度 | Worker 原生工具（如 `file_*`、`bash_run`、`task_*`） | Extension 能力对象（如 `secret`、`artifact`、`browser`） |
| --- | --- | --- |
| 执行落点 | Worker 进程（直接接触目标机文件系统与进程） | Control 进程内处理器（必要时再按委托访问 Worker） |
| 必经管线 | `ObjectCore` 空间可见性 → **Core ToolCall 管线**（Review / 审批 / Rewrite / Scheduler / Audit）→ Worker 执行 | `ObjectCore` 空间与方法级鉴权（`ObjectDispatcher`）→ 处理器内部权限/领域归属校验 → 审计 |
| 关键防护 | 人工审批门控、并发调度限流、敏感输出脱敏、Worker 路径与沙箱限制 | 最小权限委托（`invocationToken`）、领域资源归属校验、禁用插件存量清理隔离 |

### Core Approval 与不可重试边界

Core ToolCall 管线（详见 [ToolCall Boundary](../development/toolcall-boundary.md)）把安全门控放在执行之前，并保证关键语义：

- **人工审批不占执行槽**：命中高风险策略的调用会在 `inbound Review` 阶段挂起等待用户在 CLI / TUI / Web UI / Android 端确认；等待期间**不占用 Worker Scheduler 并发槽位**，且 Extension 无法伪造或越权批准审批（Extension 只能 `continue` 或 `reject`）。
- **Host 权威字段防篡改**：传给 Extension Rewrite hook 的调用上下文会剥离 `principal`、`externalBindings`、`contextMode`、`extensionId` 等宿主权威字段，即使插件返回了同名注入也会被宿主丢弃并恢复原值。
- **执行后失败不误报可重试**：一旦底层命令或文件修改已完成，若后续 `postExecution` 或 `outboundHook`（如脱敏、审计写盘）出错，结果会明确标记 `executionCompleted = true` 且 `retryable = false`，避免调用方或模型盲目重试导致重复副作用。

### Secret Vault（密钥库）

`secret` 插件将敏感凭据集中托管在 `<controlHome>/secrets/`，避免把 API Key、Token 或密码明文塞进模型上下文：

- **四级作用域**：
  - `control`：控制面全局密钥。
  - `instance`：绑定到具体实例的密钥。
  - `extension:<id>`：特定插件专用密钥。
  - `context:<ctxId>`：仅随当前会话存活的临时内存密钥（会话销毁即清除，Stateless 端点禁止写入）。
- **三级可见性**：
  - `model-hidden`：模型不可见，仅由受信任管线或插件按需引用。
  - `model-blind`：模型可通过占位引用触发注入（由 `inbound Rewrite` 在调用边界展开，同时 `outbound Rewrite` 中的 `100-secret-mask` 自动将返回值和日志里的真实密钥值打码脱敏），模型全程看不到明文。
  - `user-only`：仅 Owner 可读写，不对模型或受限上下文暴露。

---

## 第 4 层：Worker 执行边界与 OS 沙箱

当调用真正抵达目标机器上的 Worker 进程时，还有最后一道本地防线：

### WorkspaceSecurityPolicy

Worker 对文件读写、搜索和命令工作目录执行路径规范化与策略校验：

- 校验真实解析后的规范路径（Canonical Path），防止通过 `../` 或符号链接（Symlink）逃逸出允许的工作区范围。
- 根据实例配置限制只读路径、禁止访问的敏感目录以及外部路径访问策略。

### 可选 OS 级执行沙箱（`[execution.sandbox]`）

对于需要更强进程隔离的场景，可在实例配置中显式开启 `[execution.sandbox]`：

- **Linux**：基于内核 **Landlock** 或 **`bubblewrap`（`bwrap`）** 限制子进程可见的文件系统路径、只读挂载与网络能力。
- **macOS**：基于系统 **Seatbelt（`sandbox-exec`）** 施加文件与网络访问策略。
- **Windows**：默认采用 **fail-closed（安全失败）** 策略——当配置要求开启沙箱但当前宿主环境不满足原生隔离条件时直接拒绝执行，而非静默降级为无沙箱运行；推荐配合 WSL2 或容器 Provider 实现强隔离。

---

## 相关文档

- [对象与能力模型（Object-Capability）](./object-capability.md)
- [Context 模型](./context.md)
- [安全运维指南](../operations/security.md)
- [ToolCall Boundary](../development/toolcall-boundary.md)
- [配置说明](../operations/configuration.md)
