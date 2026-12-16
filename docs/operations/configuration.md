# 配置与运行目录

这份文档记录当前 1.x 系列的持久配置、运行路径和运维入口。命令参数以当前 `devshell <command> --help` 为准；配置结构以 Control 的 normalize/validate 结果为准。

## 支持平台

```text
Linux x86-64
Linux arm64
macOS x86-64
macOS arm64
Windows x86-64
Windows arm64
```

主程序使用 Node.js 24 系列或更新版本；内置 Comment/Agent 使用的 Database capability 要求 **Node.js ≥24.12.0**（必须提供 SQLite authorizer 与 defensive API），不能使用任意早期 Node 24。Windows 提供完整 client 和 worker，`bash_run` 使用 PowerShell，Process Host 使用原生 Pipe/ConPTY，模型任务和人工 Attach 共享进程资源。

## 配置路径

```text
全局配置                 ~/.devshell/control/config.toml
实例配置目录             ~/.devshell/control/instances/
单个实例配置             ~/.devshell/control/instances/<instance>.toml
OAuth 持久化             ~/.devshell/control/oauth/
control 日志             ~/.devshell/control/logs/control.log
```

第一次执行 `devshell start` 会创建默认全局配置；新的本地安装优先使用 `devshell init` 完成 Control、首个 local instance、MCP OAuth2 与可选 Access 配置。

## 运行目录

优先使用：

```text
$XDG_RUNTIME_DIR/portable-devshell/control.sock
```

Windows control 使用当前用户专属 Named Pipe：

```text
\\.\pipe\portable-devshell-control-<user>
```

当 `XDG_RUNTIME_DIR` 未设置时，control 与客户端使用同一套用户专属临时目录解析规则：

```text
<TMPDIR>/portable-devshell-<uid>/control.sock
```

因此 macOS 不需要手动设置 `XDG_RUNTIME_DIR`。Windows 不使用 Unix socket；每个 worker instance 使用 `\\.\pipe\devshell-worker-<user>-<instance>`。

Worker 和 Process Host 按 Instance 隔离；进程资源进一步按 Workspace 或 Stateless 作用域隔离。Unix 使用本地 socket，Windows 使用 Named Pipe 和 ConPTY。

## 初始化、迁移与升级

```text
devshell init
devshell migrate
devshell update [version]
```

`devshell init` 是 first run 产品入口；`devshell migrate` 显式执行仍受支持的 persistent schema migration；`devshell update` 默认更新到 latest，也可以指定 `x.y.z` release。升级与兼容性边界见 [Version 与 Compatibility Lifecycle](../development/compatibility.md)。

## Control 管理命令

CLI 的主要 Control 管理面包括：

```text
devshell overview
devshell mobile
devshell auth --help
devshell config --help
devshell approval --help
devshell oauth --help
devshell context --help
devshell debug --help
devshell tool --help
devshell todo --help
devshell instance --help
devshell watch --help
devshell artifact --help
devshell secret --help
devshell skill --help
```

全局命令前缀简写与启动行为：

- `--as <space|ctx>`：本机 Owner 降权执行前缀（支持 `<ctxId>`、`ctx:<ctxId>`、`instance:<name|uuid>`、`stateless:<name|uuid>`），可用于扩展命令、`devshell code` 与 `devshell code --dts`（例如 `devshell --as stateless:local-pc web status`）。
- `@<instance>`：目标实例前缀简写（例如 `devshell @local-pc web status`、`devshell @local-pc code ...`），等价于传 `--instance <name>`，支持实例作用域扩展命令、`code`、`doctor`、`extension install/update` 及 `instance env`。
- `devshell start`：启动 Control 后默认自动启动所有 `enabled = true` 的本地（`provider = "local"`）实例；传 `devshell start --no-instances` 可跳过本地实例自动启动。

这些命令都通过 Control RPC 执行。各命令的完整参数以对应的 `--help` 输出为准。

配置修改优先使用 Control 自己的配置 API：

```text
devshell config get
devshell config validate <jsonDraft>
devshell config update <jsonUpdate>
devshell config instance patch <instance> <jsonPatch>
devshell config mcp patch <jsonPatch>
devshell config web patch <jsonPatch>
```

Control 会先 normalize、validate、preflight，再对支持的变更执行 runtime apply；返回结果会说明是否仍需要 Control restart。不要把“修改配置”固定等价成 `stop` + `start`。

## 全局配置

全局文件只配置 control、MCP listener 和 Web 管理界面。MCP 认证不在全局文件中配置，而是由每个 instance 独立决定。

```toml
version = 2

[control]
artifactDirectTransfer = false
# defaultInstance = "local-pc"
logLevel = "info"

[mcp]
enabled = false
listenHost = "127.0.0.1"
listenPort = 17890
publicBaseUrl = "http://127.0.0.1:17890"
# 可选：除 publicBaseUrl 与本机监听 origin 外额外允许的 OAuth resource 来源
# additionalBaseUrls = ["https://devshell.tailnet.ts.net"]

# 可选：覆盖轻量 MCP 端点的模型输出 token 预算
# [mcp.modelOutput]
# defaultTokens = 8192
# maxTokens = 32768
# [mcp.modelOutput.byTool]
# file_read = 16384

[web]
enabled = false
listenHost = "127.0.0.1"
listenPort = 17890
publicBaseUrl = "http://127.0.0.1:17890"
auth = "none"
```

`[control].defaultInstance` 与确定性默认本地实例 / cwd 绑定：

- 未显式传入 `@<instance>`、`--instance <name>` 或 `DEVSHELL_INSTANCE` 时，Control 按确定性顺序解析默认目标实例：
  1. 若配置了 `[control].defaultInstance`，优先使用该实例；若它指向不存在或已禁用的实例，Control 会明确报错而**不会**静默回退到其他实例；
  2. 否则从所有已启用且在线（`live`）的 `provider = "local"` 实例中，按 `createdAt` 升序（相同则按 `name` 字典序）选择首个；
  3. 仅在允许单实例回退的 CLI 命令中，若全局只存在唯一一个已启用的非本地实例，则自动选中该实例；存在多个候选时要求显式指定。
- **本地 cwd 绑定**：针对 `provider = "local"` 实例执行本机 Owner 扩展命令或 `devshell code` 时，Control 接收 CLI 传入的 `workingDirectory`，在未显式传 `--workspace` 时作为本地默认工作目录上下文。

Web 的默认 `listenHost` / `listenPort` 继承 MCP listener，因此两者默认都落在 `127.0.0.1:17890`。当 MCP 与 Web 同时启用且 endpoint 完全相同时，Control 复用同一个 HTTP host；只有显式把 Web 改到例如 `17891` 时才创建独立 listener。

`publicBaseUrl` 的 patch 语义区分“省略”和 `null`：

- MCP patch 省略该字段时保留现值；显式 `null` 会清除显式公网基址；
- Web patch 省略时保留现值；显式 `null` 会回到基于当前 `listenHost` / `listenPort` 推导的本地基址。

这对于临时撤掉反向代理/公网域名很重要，不需要为了“恢复默认”伪造一个 loopback URL 覆盖旧公网值。

`[mcp].additionalBaseUrls` 用于声明除 `publicBaseUrl` 与当前本地监听 origin 之外、额外受信任的 OAuth resource 来源（详见 [OAuth 与公网暴露](oauth.md)）。`[mcp.modelOutput]` 用于调整轻量 MCP 端点的模型输出预算（`defaultTokens`、`maxTokens` 及按工具名覆盖的 `byTool`）。

Web 认证支持 `none`、`token` 和 `oauth2`。`token` 模式直接在 `[web]` 中配置至少 32 字节的随机 token：

```toml
[web]
enabled = true
listenHost = "127.0.0.1"
listenPort = 17891
publicBaseUrl = "https://devshell.example.com/web"
auth = "token"
token = "replace-with-a-random-secret-of-at-least-32-bytes"
```

Web OAuth 使用独立的 `[web.oauth2]`：

```toml
[web]
enabled = true
listenHost = "127.0.0.1"
listenPort = 17891
publicBaseUrl = "https://devshell.example.com/web"
auth = "oauth2"

[web.oauth2]
resourceName = "portable-devshell-web"
requiredScopes = ["web"]
documentationUrl = "https://devshell.example.com/docs"
```

## 统一网络与 WebRTC 配置

全局配置文件支持可选的 `[network]` 段，用于控制统一端口监听、局域网/直连候选地址广播以及 WebRTC UDP 传输边界：

```toml
[network]
mode = "unified" # "legacy" | "unified"
listenHost = "0.0.0.0"
listenPort = 17890
publicBaseUrl = "https://devshell.example.com"
direct = true
advertisePorts = ["192.168.1.10:17890"]
stunServers = ["stun:stun.l.google.com:19302"]
includeInterfaces = []
excludeInterfaces = []
udpPortMin = 40000
udpPortMax = 40100
iceCandidates = ["203.0.113.10", "devshell.example.com:40000"]
```

关键约束与热重载语义：

- `mode = "unified"` 要求已启用的 `[mcp]` 与 `[web]` 共享 `[network]` 的 `listenHost` / `listenPort`，且禁止 `web.auth = "none"`（必须配置 `token` 或 `oauth2`）。
- `advertisePorts`：声明用于 Reverse Worker 直连探测的候选地址（支持 `host`、`host:port`、`[ipv6]:port` 或完整 `wss://` URL）；通过配置 API 修改时支持**热重载**并立即向在线 Reverse Worker 广播新候选。
- `udpPortMin` / `udpPortMax`：限定 WebRTC 媒体/数据通道使用的 UDP 端口范围（1–65535，两者必须同时配置且 `udpPortMin <= udpPortMax`），支持**热重载**；单端口（`udpPortMin == udpPortMax`）会同时绑定 IPv4 与 IPv6。
- `iceCandidates`：显式声明供 WebRTC ICE 使用的外部候选地址（支持 IP、主机名、`host:port` 或 `[ipv6]:port`，不含 URL scheme），支持**热重载**，适合 NAT / 端口映射或云服务器弹性公网 IP 场景。

## Instance MCP 认证

每个 instance 的 MCP endpoint 独立配置认证，因此同一个 listener 可以同时存在匿名、token 和 OAuth endpoint。

匿名 instance：

```toml
[mcp]
enabled = true
auth = "none"
path = "/demo-local/mcp"
```

Token instance：

```toml
[mcp]
enabled = true
auth = "token"
token = "replace-with-a-random-secret-of-at-least-32-bytes"
path = "/demo-token/mcp"
```

OAuth instance：

```toml
[mcp]
enabled = true
auth = "oauth2"
path = "/demo-oauth/mcp"

[mcp.oauth2]
resourceName = "demo-oauth"
requiredScopes = ["mcp"]
documentationUrl = "https://devshell.example.com/docs"
```

Token 以明文保存在权限为 `0600` 的用户配置文件中。配置视图和 TUI 会用 `********` 遮蔽已有 token；提交该占位符会保留原 token。

## 本地实例配置

```toml
version = 4
name = "demo-local"
# id = "550e8400-e29b-41d4-a716-446655440000" # Control 管理的稳定 UUIDv4 标识
# description = "Primary Linux workstation"
# tags = ["local", "workstation"]
enabled = true
provider = "local"

[mcp]
enabled = true
auth = "none"
path = "/demo-local/mcp"

# 可选：按实例禁用指定 Extension 的能力对象（省略或 true 表示启用）
# [extensions.browser]
# enabled = false

[workspace]
enabled = false

[security]
mode = "workspace"
remote = ["*"]

# 可选：声明挂载到 Context Space 中 /control/instances 的实例管理操作
# [security.control]
# instances = ["create"]

[alerts]
intervalMs = 30000
maxUncommittedChanges = 100
workerMemoryBytes = 1073741824

[[alerts.scripts]]
id = "project-health"
command = ["project-health", "--json"]
timeoutMs = 5000
```

常用字段：

- `version`：全局配置当前为 `2`，实例配置当前为 `4`；
- `id`：实例的持久化 UUIDv4 标识，由 Control 自动分配和维护；重命名仅改变 `name`，ObjectCore 引用、策略与租约归属基于 `id` 保持稳定；
- `name`：必须包含连字符；
- `description` / `tags`：可选的实例说明与标签数组，用于 `devshell instance list --tag <tag>` 筛选、`devshell skill push --tag <tag>` 批量推送及 Web/TUI 资产展示；
- `provider`：`local`、`ssh`、`docker`、`podman`、`reverse`；
- instance 配置不包含持久化默认 workspace path。worker 启动与实例生命周期不绑定项目目录；MCP Context 通过 `environ_info` 选择 primary instance 的绝对 workspace。其他 managed instance 由 model-facing `devshell instance list/status` 返回 Context-scoped opaque handle，再通过固定 MCP `environ_remote(command="attach", handle=..., workspace=...)` 附加；`mask` 会在当前 Context 中永久屏蔽该 remote instance，直到 Context 结束；
- `[workspace].enabled`：是否启用该 instance 的 Workspace App、Goal/Approval/Wait 交互与自动 re-entry。fresh instance 默认 `false`；旧 version 2/3 instance 迁移时为保持历史行为写成 `true`。设为 `false` 会 retire 已存在的 Workspace presentation/recovery state，但不会关闭 MCP endpoint、停止 Worker 或移除 bash/file/task/terminal runtime primitive；
- `[mcp].enabled`：是否注册该 instance 的 MCP endpoint；
- `[mcp].auth`：该 instance 独立使用 `none`、`token` 或 `oauth2`；
- MCP Context 模式由请求 URL 选择，不是实例配置开关。已有 version 4 TOML 中的 `contextMode` 在读取时移除，保存后不再输出；完整语义见 [Context](../concepts/context.md)；
- `[mcp].token`：仅在 `auth = "token"` 时使用，至少 32 UTF-8 字节；
- `[mcp].path`：固定为 `/<instance>/mcp`，不可自定义；它是模式路由的基路径，也是 OpenAI 会话别名；
- `[extensions.<id>].enabled`：按实例开关某个 Extension 在该实例上的能力对象（默认启用；设为 `false` 后，模型与普通调用均不可见该扩展在此实例上的能力，本机 Owner root 仍可通过维护切面调用声明了 `maintenanceWhenDisabled: true` 的只读/维护方法）。已安装且启用的扩展默认对模型开放，旧版 `[extensions].model` 白名单已退役，读取旧配置文件时会自动忽略并在写回时移除；
- `[security].mode`：`disabled` 或 `workspace`；
- `[security].remote`：跨 Instance 访问控制列表（ACL），配置可写 `"*"` 或字符串数组，归一化落盘为 `string[]`，默认 `["*"]`（允许访问所有受管 Instance）；可收窄为精确 Instance 白名单（例如 `["build-box", "gpu-node"]`）或 `[]`（禁止跨 Instance 访问）。ACL 非传递，始终按当前会话/请求入口 Instance 裁决，同时控制发现面（`devshell instance list/status/logs`、`devshell.instance.*`）与执行面（`environ_remote`、MCP/`stateless`/自动端点路由与 `code_eval`）；
- `[security.control].instances`：声明挂载到该实例 Context Space 中 `/control/instances` 的实例管理操作，可写 `"*"`、`[]` 或 `["create", "delete", "disable", "enable", "rename", "update"]` 的子集。未显式配置时，若 `security.remote` 包含 `"*"` 则默认允许 `["create"]`，受限 `remote` 默认 `[]`；通过委托创建新实例时，其 `security.remote` 与有效 `security.control.instances` 均不得超出入口实例权限；
- `[alerts].intervalMs`：活跃 workspace 的后台 alert probe 周期，至少 `1000` ms；MCP Context 的有效工具调用会刷新该 workspace 的活跃租约，连续 24 小时无有效调用后停止 probe 并移除状态；
- `[alerts].maxUncommittedChanges`：Git 未提交条目数量阈值，必须为非负整数；
- `[alerts].workerMemoryBytes`：worker RSS 阈值，配置时必须为正整数；
- `[[alerts.scripts]]`：可选自定义 probe。`id` 与 `command` 必须非空，`timeoutMs` 必须为正整数。脚本工作目录为当前 workspace，并收到 `DEVSHELL_ALERT_WORKSPACE`；stdout 应输出由 `{code,text}` 对象组成的 JSON 数组。

Web auth 和 instance MCP auth 完全独立：修改 `[web]` 不会改变任何 instance endpoint；不同 instance 也可以使用不同认证模式和 token。

全局 version 1 配置仅作为旧格式迁移入口读取。旧 `[mcp.auth]` 会在迁移时下沉到 instance，写回后成为全局 version 2；旧 instance version 2/3 会迁移为 version 4，删除旧的持久化 workspace path，并丢弃已经退役的 `[mcp.tools]` group/capability policy。version 4 的 Workspace fresh default 为 disabled；`[workspace]` 只接受 `enabled`，不是项目路径。

## Execution providers

Instance 的 `execution` 配置选择 Worker 执行环境与 sandbox；它与 instance transport `provider`、`security.mode` 分别建模。环境是数组，sandbox 只有一个对象：

```toml
[[execution.environment]]
order = 100
name = "variables"
content = { set = { PROJECT_MODE = "development" } }
phase = "process"
```

- `execution.environment[]`：每项必须有 `order`、`name`、`content`；`order` 是 1–999 的整数，在数组内唯一，normalize 后升序执行。
- `execution.sandbox`：单一 `{ name, content, phase? }`，没有 `order`；不支持 sandbox 数组或链式叠加。
- `name` 必须匹配 `^[a-z][a-z0-9-]*$`；`content` 是 provider-owned JSON，必须提供且不能是空字符串，具体结构由 provider 校验。
- 两者 `phase` 都可省略，Worker 默认 `process`；`daemon` 用于启动 Worker daemon 的环境/包装，`process` 用于工具子进程。daemon phase 不随每次工具 cwd 重新求值；Windows 当前拒绝需要 daemon-phase provider 的启动。

`variables` 环境和 `bubblewrap` sandbox 是 Core primitive；其他名字必须解析到 enabled Extension 的 `execution.environment` / `execution.sandbox` registration。Control 在 Worker start 时编译 driver snapshot，目标 Worker 执行求值，Control 不执行 provider 的环境脚本。环境 Extension 可在 manifest 中声明 `automatic: true`，启用后便自动参与工具进程环境准备，无需逐个 Instance 配置；显式环境项仍可覆盖同名自动项。随包 Direnv 即采用此方式：启用 Extension 后，Worker 对工具工作目录运行 `direnv export json`，无需在 Instance 的 `execution.environment` 中重复指定 Direnv。现有 Worker 的 driver snapshot 在下次启动时更新。

## SSH 实例

```toml
version = 4
name = "demo-ssh"
enabled = true
provider = "ssh"

[ssh]
command = "ssh user@example-host"

[mcp]
enabled = true
```

worker 由 control 自动检测、上传并安装到远端用户目录。

## 容器实例

容器 provider 支持：

```text
发行版预设
Dockerfile
Compose
已有镜像
已有但已停止的容器
```

不把任意正在运行的容器作为首选创建模型。具体字段建议通过 `devshell instance create` 或 TUI 生成，避免手写复杂容器配置。

## 工具调度

实例可在 `[tools.scheduler]` 下配置全局和按 execution session 的并发、队列限制。当前实现支持排队，不再采用旧设计中的固定单并发无队列模型。这里的 scheduler session 不是 MCP protocol session，也不是 portable-devshell Context。

## 审计存储

每个实例的结构化 events、logs、tool calls 和 approvals 统一保存在：

```text
~/.devshell/<instance>/control-worker/audit.sqlite3
```

可以在实例配置中限制保留时间和存储容量：

```toml
[logs]
retentionDays = 7
maxBytes = 67108864
eventBufferSize = 100
```

`retentionDays` 默认 7 天，`maxBytes` 默认 64 MiB、最小 1 MiB。超过保留时间的记录会被删除；SQLite 数据库文件超过容量上限时，从最旧的审计记录开始淘汰并回收数据库页。`eventBufferSize` 只控制内存中的事件 replay 窗口，不控制 SQLite 持久化容量。小于 8 KiB 的 stdout/stderr 日志正文继续内联为 TEXT；更大的正文与 JSON 元数据分离存入 BLOB，高压缩收益内容使用 Zstd level 1，低收益内容使用 identity BLOB，读取接口会透明恢复原始 `message`。

模型提供的 tool-call `purpose` / `explanation` 属于 Control provenance，不下传 Worker。它使用独立的 hot/cold 生命周期：hot journal 位于 `~/.devshell/control/tool-call-provenance.jsonl`，默认达到 8 MiB 后压缩为 Zstd level 1 的 `tool-call-provenance.jsonl.archive/*.jsonl.zst`；cold 总量默认限制为 64 MiB，默认保留 7 天。运行时只常驻 hot provenance，查询历史 tool call 时通过 `instance + callId` 索引按需读取 cold archive。容量淘汰从最旧 cold archive 开始，不改变 Worker `audit.sqlite3` 的生命周期或权限边界。

升级时，旧的 `events.jsonl`、`logs.jsonl` 和 `tool-calls.jsonl` 会在首次打开实例时事务导入 SQLite，导入成功后删除旧文件。审批记录仅使用 SQLite 存储，旧的 `approvals.jsonl` 不再导入。

## 实例状态与数据

```text
实例事件与审计     ~/.devshell/<instance>/control-worker/audit.sqlite3
worker 配置与状态   ~/.devshell/<instance>/
Process Host         Instance runtime 目录中的 process endpoint；输出捕获位于 Worker state 目录
worker 实体          ~/.devshell/workers/<target>/<sha256>/devshell-worker
各 target 软链       ~/.devshell/bin/devshell-worker-<target>
本机默认软链          ~/.devshell/bin/devshell-worker
```

## Extension 持久化目录

以下使用默认 Control home；`PORTABLE_DEVSHELL_HOME` 会改变 Control home 下的路径。Extension code/data 另按 data home 解析：优先 `$XDG_DATA_HOME`，Unix 缺省 `~/.local/share`，Windows 缺省 `%LOCALAPPDATA%`（缺省时 `%USERPROFILE%\AppData\Local`）。

```text
<data home>/portable-devshell/extensions/<id>/<generation>/    immutable code
<data home>/portable-devshell/extension-data/<id>/             persistent data / owned SQLite
~/.devshell/control/extensions/registry.json                  selected generation / enabled state
~/.devshell/control/extensions/state/<id>/config.json          Extension-owned config
<Control runtime dir>/extensions/<id>/<generation>/run-<UUID>/  one activation incarnation
```

普通 Extension remove 保留 data/state；`remove --purge` 删除它们。Runtime directory 每次 activation 独立，不应当作持久存储。Core config 的 scoped grant `config.coreAccess` 不会把 Core 值复制到 owned `config.json`；两者 authority 见[Extension ABI](../concepts/extensions.md)。

## Worker 目标

| portable-devshell target | Rust target                  | 分发方式 |
| ------------------------ | ---------------------------- | -------- |
| `linux-x64`              | `x86_64-unknown-linux-musl`  | Core Release（按需下载） |
| `linux-arm64`            | `aarch64-unknown-linux-musl` | Core Release（按需下载） |
| `darwin-x64`             | `x86_64-apple-darwin`        | Core Release（按需下载） |
| `darwin-arm64`           | `aarch64-apple-darwin`       | Core Release（按需下载） |
| `windows-x64`            | `x86_64-pc-windows-msvc`     | Core Release（按需下载） |
| `windows-arm64`          | `aarch64-pc-windows-msvc`    | Core Release（按需下载） |
| `android-x64`            | `x86_64-linux-android`       | 随 Android x64 APK 内置  |
| `android-arm64`          | `aarch64-linux-android`      | 随 Android arm64 APK 内置 |

## Worker 覆盖变量

```text
PORTABLE_DEVSHELL_WORKER_LINUX_X64_PATH
PORTABLE_DEVSHELL_WORKER_LINUX_ARM64_PATH
PORTABLE_DEVSHELL_WORKER_DARWIN_X64_PATH
PORTABLE_DEVSHELL_WORKER_DARWIN_ARM64_PATH
PORTABLE_DEVSHELL_WORKER_WINDOWS_X64_PATH
PORTABLE_DEVSHELL_WORKER_WINDOWS_ARM64_PATH
```

Release 下载相关变量：

```text
PORTABLE_DEVSHELL_WORKER_RELEASE_REPOSITORY
PORTABLE_DEVSHELL_WORKER_RELEASE_BASE_URL
PORTABLE_DEVSHELL_WORKER_RELEASE_TAG
PORTABLE_DEVSHELL_WORKER_CACHE_DIR
```

安装相关变量：

```text
PORTABLE_DEVSHELL_INSTALL_ROOT
PORTABLE_DEVSHELL_BIN_DIR
PORTABLE_DEVSHELL_HOME
PORTABLE_DEVSHELL_VERSION
PORTABLE_DEVSHELL_RELEASE_REPOSITORY
PORTABLE_DEVSHELL_RELEASE_BASE_URL
```

安装时只准备当前主机 target 的 worker。Unix 的 `~/.devshell/bin/devshell-worker` 和 Windows 的 `%USERPROFILE%\.devshell\bin\devshell-worker.exe` 用于 control 主机上的默认执行；其他目标由 provider 探测后从对应 Release 按需下载、校验并传输。

## 进一步阅读

- [安装与升级](../getting-started/installation.md)
- [系统架构](../concepts/architecture.md)
- [MCP](../concepts/mcp.md)
- [Context](../concepts/context.md)
- [OAuth](oauth.md)
- [Reverse Worker](reverse-connections.md)
- [Android 客户端](android.md)
