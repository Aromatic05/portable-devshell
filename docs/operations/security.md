# 安全、审批与 Secret 扫描

portable-devshell 不把安全边界压缩成一个“safe mode”。权限来自多层组合：

```text
OS user / Control socket
provider identity
MCP/Web auth
ObjectCore Space 投影 / [security.control] 委托挂载 / [extensions.<id>] 实例开关
workspace security mode
approval policy
Context / app capability
RevocationLease 与 Worker OperationLease 主动撤销门禁
具体工具自己的路径与输入校验
```

## Tool approval policy

每个 instance 可以配置 `approvalPolicy`。

模式：

```text
disabled
allow
ask
deny
```

语义：

- `disabled` 与 `allow` 的默认决策都是直接允许；
- `ask` 创建 pending Approval，调用等待人工决定；
- `deny` 默认拒绝；
- `rules` 按配置顺序 first-match，命中后覆盖 mode 的默认决策。

Rule 当前使用 exact match：

```text
match = exact
source = all | cli | tui | web | mcp | extension
toolName = 可选的精确工具名
decision = allow | ask | deny
```

source 不匹配或 toolName 不匹配时继续下一条 rule。

pending Approval 默认有有限生命周期；当前 Core 默认 timeout 为 5 分钟。超时、调用取消、Control 重启时孤立的旧 pending request 都不会无限期保持成一个可执行授权。

当前 ToolCall pipeline 把 Approval 实现为 Core `510-approval` Review hook：在 inbound Rewrite 前评估或等待人工决定。Review 只有 `continue/reject`；Extension 不能返回“approve”来授予权限。审批等待尚未取得 target Scheduler reservation，但持有 Instance ingress 生命周期 lease。

Approval 检查的是改写前的工具与输入摘要。之后完整值 Rewrite 可改变 toolName、instance、Context/workspace 和参数，Runtime 不会重新执行 Review/Approval。Host 单独保留 principal、external session bindings、contextMode、extensionId，防止 Extension 通过 Rewrite 伪造这些字段；这不能替代工具与 Context 自身的权限检查。详见 [ToolCall Boundary](../development/toolcall-boundary.md)。

## 人工审批

CLI：

```bash
devshell approval list <instance>
devshell approval show <instance> <approvalId>
devshell approval approve <instance> <approvalId> [--reason <text>] [--remember] [--policy-patch <json>]
devshell approval deny <instance> <approvalId> [--reason <text>] [--remember] [--policy-patch <json>]
```

TUI/Web 也可以处理 Approval，`decidedBy` 会记录来源。

`remember` / `policyPatch` 属于显式策略变更；一次 approve 本身不应悄悄变成永久 allow rule。

Approval record 包含 `callId`、tool、source、input summary、risk level、Context/workspace（存在时）和最终 decision。Approval 的 pending/decision 记录与 target ToolCall Audit 生命周期是不同记录；后者不能保证每次都持久化成功。

## OAuth approval 不等于 Tool approval

OAuth registration/authorization 只决定某个 MCP client 是否获得 access token；拿到 token 后实际 tool call 仍要经过：

```text
Worker tool namespace / tool-specific constraints
workspace/path security
approval policy
```

反过来，批准一个 Tool Approval 也不会授予新的 OAuth scope。

见 [OAuth](oauth.md)。

## `security.mode` 与 `security.remote`

当前 instance `[security]` 包含两项独立边界：

- `security.mode`（`disabled` / `workspace`）：控制当前 Worker 上的路径访问范围。`workspace` 让支持该模式的 worker/path 操作受当前显式 workspace authority 限制；`disabled` 不代表“忽略所有安全检查”，工具自身的类型、路径、symlink、namespace、auth 等检查仍然存在。
- `security.remote`（默认 `["*"]`，可写 `"*"`、精确 Instance 白名单数组或 `[]`）：控制以该 Instance 为入口时的跨 Instance 多租户 ACL。
  - **非传递性**：始终按入口 Instance 的 ACL 校验，不会因目标 Instance 自身允许其他节点而产生传递跳转；
  - **发现与执行同源**：`bash_run` 中的 `devshell` shim（`devshell instance list/status/logs`）、`code_eval` 的 `devshell.instance.*`、`environ_remote`、MCP/`stateless` 与自动端点（Pi / Agent / Shim）的 `instance` 路由共用同一裁决点，未授权 Instance 彻底不可见；
  - **与目标策略叠加**：ACL 决定“能否到达目标”，到达后目标 Instance 自身的 `security.mode`、`approvalPolicy`、`[extensions.<id>]` 与 Worker 权限仍独立生效；在自动管理端点上，首次跨机调用自动附着目标 `homeDirectory`，若目标启用了 `security.mode = "workspace"`，访问范围仍被约束在远程 home 目录内。
- `[security.control].instances`（委托控制面挂载）：控制挂载进该 Instance Context Space 中 `/control/instances` 的实例管理操作集合，可配置 `"*"`、`[]` 或 `["create", "delete", "disable", "enable", "rename", "update"]` 的任意子集。
  - **默认值**：显式配置 `security.control.instances` 始终优先；未配置时，若 `security.remote` 包含 `"*"` 则默认仅挂载 `["create"]`，受限 `remote` ACL 默认 `[]`。
  - **`bind-control` 单调收窄**：Context Space 可通过 `SpaceProjection` 的 `bind-control` 引用为已挂载的控制对象叠加 `CapabilityPermission`，运行时与入口配置取交集（`intersectCapabilityPermissions`），只能收窄操作集合、不能越权放大；`/control/contexts` 永远禁止挂载进 Context Space。
  - **委托创建防提权子集校验**：通过委托 `/control/instances` 创建实例时，Control 严格校验新实例的 `security.remote`（`isRemoteAclSubsetOf`）和有效 `security.control.instances`（`isInstanceControlPermissionsSubsetOf`）都必须是入口实例自身权限的子集，超出即拒绝。

## Owner 降权执行、授权诊断与 `AUTH_AUDIT`

- **Owner 降权执行（`--as`）**：本机 Owner 可使用 `devshell --as <space|ctx> <command...>` 显式降权进入目标 Context Space（支持 `<ctxId>`、`ctx:<ctxId>`、`instance:<name|uuid>` 或 `stateless:<name|uuid>`），以 `audience: "model"` 的视角执行扩展命令、`devshell code` 或 `devshell code --dts`。降权后所有调用均经过与模型一致的 ObjectCore Space 投影、远程 ACL、`[extensions.<id>]` 开关及 `[security.control]` 门禁。
- **授权裁决解释（`devshell auth explain`）**：

```bash
devshell auth explain <path> <method> [--as <space|ctx>] [--json]
```

  该命令由本机 Owner 调用 Control `auth.explain` 路由，在不产生副作用的前提下返回决策结果（`ALLOW` / `DENY`）、裁决层级（`allowed` / `path` / `space` / `remote-acl` / `mask` / `status` / `visibility` / `delegation` / `bundle-permission` / `capability-permission` / `handle`）、目标对象 UUID、错误码及原因说明。
- **结构化 `AUTH_AUDIT` 日志**：`ObjectDispatcher` 在每次对象调用裁决以及 CLI / Code Mode / `--as` 拒绝路径都会向 Control 日志写入 `AUTH_AUDIT <json>` 结构化记录，包含 `timestamp`、`actor`、`effectiveSpace`、`path`、`method`、`decision`、`layer`、`targetUuid` 与 `reason`。

## 主动撤销租约（`RevocationLease` 与 Worker `OperationLease`）

权限收回不仅拦截后续新请求，也通过租约机制主动中止进行中的长生命周期操作：

- **Control `RevocationLeaseManager`**：维护 `active` → `committed` → `notified` → `confirmed-stopped` 状态机并订阅 `ObjectRegistry` 变更事件。当依赖的 Context、Instance、`extensionId` 或策略（如 `remote` ACL 收窄、`mask`、`[extensions.<id>].enabled = false`）变更且 `revalidate()` 失败时，立即中止租约并触发 `onRevoke` 清理。
- **Rust Worker `OperationLeaseRegistry`**：Worker 独立维护带 TTL（默认 30 秒）的 `OperationLease` 注册表，暴露 `worker.operationLease.renew` / `worker.operationLease.revoke`；租约过期或撤销后固定返回 `worker.leaseExpired` 且不可复活。
- **Pre-commit 门禁与资源联动**：
  - **Artifact 传输**：Control 在 `beginArtifactReceive` 绑定 `operationLeaseId` 并在流式传输中续期；Worker 在 `artifact.receive.finish` 最终落盘提交前执行 pre-commit lease 校验，租约失效时返回 `artifact.leaseExpired` 并丢弃临时文件，防止已撤销的传输完成提交。
  - **受管终端（Terminal）**：`terminal.open` 支持绑定 `operationLeaseId`；租约到期或撤销时 Worker 自动强杀受控终端进程。
  - **Browser / Computer 会话**：当实例 generation 退役（`instanceGenerationRetired`）、Context 结束（`contextEnvironmentRetired`）或扩展停用时，会话跟踪器主动关闭对应 Browser/Computer 会话、终止帧流并由 Control 回收关联的 `worker.process` / `worker.execute` 生命周期 lease。

## 进程级 OS 沙箱（`execution.sandbox`）

`security.mode = "workspace"` 约束的是 Worker 文件工具层；若需要对 `bash_run` / PTY 子进程施加内核级文件系统与网络隔离，可在 Instance 配置中按需开启 `[execution.sandbox]`（默认关闭，opt-in）：

```toml
[execution.sandbox]
name = "auto" # auto | landlock | seatbelt | bubblewrap
phase = "process" # process（默认）| daemon

[execution.sandbox.content]
profile = "workspace-write" # workspace-write（默认）| read-only | strict
allowRead = []              # 额外只读绝对路径，支持 ${WORKSPACE} / ${HOME}
allowWrite = []             # 额外读写绝对路径，支持 ${WORKSPACE} / ${HOME}
restrictNetwork = false     # strict 下默认 true；Linux 仅限 TCP（需内核 6.7+ / Landlock ABI v4+），macOS 限制全部非 loopback 协议
allowTcpConnect = []        # restrictNetwork=true 时允许出站 TCP 端口列表
failClosed = true           # 默认 true：内核不支持时拒绝启动而非降级裸跑
```

- **Linux (`landlock`)**：Worker 在 `fork` 后、`exec` 前（`pre_exec`）直接以 async-signal-safe 系统调用施加 Landlock LSM 规则（`landlock_create_ruleset` / `landlock_add_rule` / `landlock_restrict_self`，兼容 ABI v1–v5，零外部依赖，无额外包装子进程，不要求 root 或 user namespace）。
- **macOS (`seatbelt`)**：Worker 将声明式策略编译为 SBPL profile，通过系统内置 `/usr/bin/sandbox-exec -p <profile> -- <cmd...>` 执行。
- **`auto`**：在 Linux 上自动选择 `landlock`，在 macOS 上自动选择 `seatbelt`。
- **Windows**：原生 Windows 不提供内置 OS 进程沙箱；启用 `auto` / `landlock` / `seatbelt` 时默认 `failClosed` 拒绝启动。如需在 Windows 主机上启用进程级沙箱，请使用 WSL2 运行 Linux Worker。
- **`bubblewrap`**：继续保留兼容，`content.args` 透传给 `bwrap` 参数数组；自定义外部沙箱仍可通过 `execution.sandbox` Extension Point 接入。

### 默认边界与已知限制

- **Workspace 根与 Git Worktree**：`${WORKSPACE}` 始终绑定到 Workspace 根目录（而非单次命令的子目录 `cwd`）；当根目录 `.git` 是 worktree 指针文件时，自动放行其指向的 worktree `gitdir` 与 `commondir`，不暴露主仓库工作树。
- **私有 `TMPDIR`**：默认**不**放行全局 `/tmp` 和 `/var/tmp` 写权限（避免暴露同主机的 `ssh-agent` / `tmux` socket），而是为沙箱创建独立 `0700` 临时目录并注入 `TMPDIR` / `TEMP` / `TMP`。
- **Model CLI Socket**：仅放行 `DEVSHELL_MODEL_CLI_SOCKET` 单个 socket 路径本身，不放行其父目录。
- **Linux 已知限制**：Landlock ABI v4+ 的 `restrictNetwork = true` 仅拦截 **TCP** `bind`/`connect`，不拦截 UDP（如 DNS / QUIC）；此外 Linux 运行时需保留 `/proc` 只读以支持子进程访问 `/proc/self/exe`。如需完整的网络命名空间与 `/proc` 隔离，请使用 `bubblewrap` 或容器级沙箱。

## Secret 扫描

Builtin Secret Extension 通过统一的 `capability.objects`（`id: "secret"`）声明并自动投影为本机 CLI、模型 CLI shim 与 Code Mode 能力，同时注册 ToolCall Rewrite。扫描返回 finding metadata；Rewrite 注入/遮蔽凭据，两者不是同一条数据流，也不具有相同的保密保证。

两种扫描入口使用相同命令形式：

```bash
devshell secret scan [directory] [--glob <pattern>] [--limit <n>]
```

| 入口 | 权限与文件位置 | 路径边界 |
| --- | --- | --- |
| 本机 Owner CLI | 仅 local-owner；由 Control 主机上的 Secret Extension 读取本地文件 | 支持绝对目录；相对目录基于 CLI 传入的 workingDirectory，不是 Worker workspace |
| 模型入口 | 受实例级 `[extensions.secret].enabled`（默认启用）与 active Context 约束；用 `worker.execute` 在 invocation 指定的 instance/workspace 打开 session | 仅当前 Worker workspace 内相对目录；拒绝绝对路径、反斜杠、空段、`.`/`..` 路径段（根目录 `.`/`./` 除外） |

模型命令 broker 还验证 active Context 的 instance/workspace attachment 及所属 MCP parent ToolCall 的 provenance，模型不能任意选择扫描主机。模型入口通过 Worker `file_glob` 分页发现文件，再按每批最多 32 个文件调用 `file_read`，读取的内容进入 Secret 扫描逻辑。扫描文件可能位于远程 Worker，不能声称内容只在 Control 主机本地读取或不经过 Worker transport。模型拿到的正常扫描结果只含 finding metadata，不包含命中值或原文件内容。

例如两个入口的成功结果都使用：

```json
{
    "findings": [
        { "type": "github_token", "path": "config/example.txt", "line": 12 }
    ],
    "truncated": false,
    "truncatedFiles": 0
}
```

每条 finding 只有 `type/path/line`，不返回匹配值。这个保证限定于扫描结果格式，不是对内部 Worker 读取、所有日志、Audit 或其他工具输出的统一保密承诺。

检测类别包括 GitHub token、AWS access key 形态、private key header、常见 token/secret/password/api_key 字符串赋值。Generic assignment 会过滤常见 placeholder，减少示例配置误报。

### Discovery 与截断

Native 扫描当前使用内置 walker，没有按 `rg` 是否存在切换的分支。它按分层 ignore scope 处理 `.gitignore/.ignore`（包括 negation），跳过 `.git/.hg/.svn/node_modules` 目录；符号链接目录项不是普通文件/目录，不沿其遍历。不可读取的 candidate 会跳过。

| 限制 | Native | Model |
| --- | --- | --- |
| findings 默认/最大 | 200 / 1000 | 200 / 1000 |
| 最多发现文件 | 20000 | 收集最多 20000 个匹配路径 |
| traversal entries | 50000 | 由 Worker `file_glob` 的发现规则决定 |
| 文件读取 | 最多前 1 MiB；含 NUL 的内容跳过 | 使用 Worker `file_read` 返回内容及其 truncated 标记 |
| `truncatedFiles` | 读取超过 1 MiB 的文本计数 | Worker 返回 `truncated=true` 的文件计数 |

不能将 native walker 的 ignore、二进制过滤、1 MiB 限制直接当成模型入口契约。Model 不另做同样的本地读取，scan 只处理 Worker 实际返回的文本，并去掉 `file_read` 行号前缀。`truncated=false` 也不是全仓库完整扫描证明。

`--glob` 筛选相对扫描目录的路径，例如：

```bash
devshell secret scan . --glob '**/*.toml'
```

### Secret scan 的边界

这是轻量 preflight：pattern 可以漏报或误报，发现、读取和 findings 限制会截断结果；不检查 Git 历史、远程 secret manager 或已删除文件。不能替代专业 secret scanner 或仓库历史审计。

实现：[SecretCapability.ts](../../extensions/secret/src/builtin/SecretCapability.ts)、[SecretScan.ts](../../extensions/secret/src/builtin/scan/SecretScan.ts)。

## Secret 的 ToolCall Rewrite

`toolcall.rewrite / secret`（hook `100-secret-mask`）在 inbound payload 的字符串值中展开 `${SECRET:NAME}`，从当前 hook 的 `context.instance` 对应 env 获取值；引用的名字未配置在 env 中会使 expand 失败。它不把所有 instance env 都解释为 Secret，也不修改对象 key。

Secret 没有 config/env 枚举 capability。Control 仅向 builtin owner `secret` 提供单次调用 scope 内的 `secret.environment` interface：

- inbound 接受 `{ names: [...] }`，验证每个名字的 placeholder 存在于当前完整 payload，只返回对应存在的 env 条目，并记录成功解析的名字；
- outbound 不接受 input，只返回本 scope 已解析名字对应的当前 env 条目；
- interface 不接受独立 instance 参数，使用当前 hook value 的 instance；该字段可能已被前序 Rewrite 改写。

scope 保存名字，不保存 inbound value。每次请求都会重新读取 live config；不能承诺同一调用 inbound/outbound 使用固定 env snapshot。普通 `LANG` 等未通过 placeholder 解析的 env 不会进入 mask set。

Secret 对正常 outbound result/error/progress 的字符串值做 masking：非空值优先匹配较长值，相同 value 使用稳定名字选择 canonical placeholder，已知 placeholder 不重复展开。两方向 Rewrite 都按 hook/id/owner 升序运行；Secret 不是反序栈中的最终出口，后续 hooks 增加的内容不会再次通过 Secret。

**KNOWN 未解决安全偏差：** 当前 target 在 inbound Rewrite 后创建 Audit scope，input 与 inputSummary 可能含已展开的真实 Secret；旧的“Audit 永远只保存 placeholder”保证不成立。env 轮换或删除后，outbound 读取的新 env 可能无法遮蔽旧值；后续 Rewrite 也可能重新引入敏感内容。目标仍是阻止真实 Secret 进入持久化及模型可见通道，这些偏差未因本次文档修订得到修复，不能将扫描结果不含匹配值推广为 ToolCall 全链路安全保证。

## Audit 与执行后失败

ToolCall 默认由 host 记录；`recording=caller` 将记录责任交给 caller。当前 host Audit 是尽力记录，多处存储异常会 abandon active record 并保留执行结果，因此存在丢失或不完整记录的未解决缺口。执行、结果形成、传输 delivery 与 Audit 持久化没有统一原子提交。

Outbound hook 失败时，target 不暴露 raw result，不重跑已失败的 Rewrite；执行已完成时返回 `core.toolResultDeliveryFailed`，`executionCompleted=true`、`failureStage=outboundHook`、`retryable=false`。

**历史缺陷已纳入回归：**早期 `transformResult` 在执行后失败时保留原错误的 `retryable=true`。当前 [ToolCall Adapter 回归](../../packages/core/test/unit/tool/ToolCallAdapterRetryAfterCommitRound6.test.ts) 会产生实际副作用再触发适配失败，验证最终不可重试、执行完成标记和 Audit 归属。本轮在 2026-10-26 独立运行该回归通过。调用方仍不能只凭 failed 状态推断操作没有副作用；取消也不代表回滚。详情参见 [ToolCall Boundary](../development/toolcall-boundary.md)。

## Runtime Debug Patch

`devshell debug` 只允许本机 owner Control socket，并要求 Context scope。它能改变匹配调用的运行行为，因此虽然设计为可回滚保护模式，也只应被当作开发调试能力。

见 [运行时 Debug Patch](../tools/debug.md)。
**Audit 采集点与已知边界：** ToolCall pipeline 在 inbound Rewrite 之前捕获并透传 `auditInput` 给 target 创建 Audit scope，因此 Audit SQLite 的 `input` / `inputSummary` 保存的是展开前的占位符（而非展开后的真实 Secret）。仍需注意：静态 `instance` env 轮换或删除后，outbound 读取的新 env 可能无法遮蔽旧值；后续 Rewrite 也可能重新引入敏感内容。Context 作用域内存 Secret 与文件传输设计见 [Secret 传输与 Context 作用域管理设计方案](../development/secret-transfer-design.md)。
