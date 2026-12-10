# MCP

`portable-devshell` 为每个启用 MCP 的 instance 暴露一个独立 endpoint：

```text
/<instance>/mcp
```

例如：

```text
http://127.0.0.1:17890/demo-local/mcp
```

MCP 负责把 Control/Worker 能力映射成 Host 可以调用的工具；Context、Workspace、审批、审计和 task 生命周期仍由 portable-devshell 自己维护。

## Endpoint 出现条件

必须同时满足：

1. 全局 `[mcp].enabled = true`；
2. 目标 instance 的 `[mcp].enabled = true`；
3. instance 已经注册到当前 Control。

全局配置管理 HTTP host 与 OAuth 审批模式/token；endpoint 的 auth 由 instance 选择。Control 持有真实 TCP listener，MCP 取得可撤销 lease，不拥有 listener：

```toml
# ~/.devshell/control/config.toml
[mcp]
enabled = true
listenHost = "127.0.0.1"
listenPort = 17890
publicBaseUrl = "http://127.0.0.1:17890"
```

认证和 model Extension ACL 属于各 instance：

```toml
# ~/.devshell/control/instances/demo-local.toml
version = 4
name = "demo-local"
enabled = true
provider = "local"

[mcp]
enabled = true
auth = "none"
path = "/demo-local/mcp"

[extensions]
model = ["artifact", "comment", "instance", "mcp", "recall", "secret", "skill"]
```

这是 version 4 instance 配置示例；需要模型显式携带 `ctxId` 的通用 Host 使用 `/<instance>/mcp/explicit`。MCP `tools/list` 本身合并 Worker、Control primitive 与 Extension `mcp.tools` 声明，不由 `[extensions].model` 裁剪。

`path` 由 instance 名生成，当前契约固定为 `/<instance>/mcp`。

## MCP v2 与 2026-07-28

当前 server 基于 MCP TypeScript SDK v2 的 `createMcpHandler`。

2026-07-28 请求按新的 stateless protocol core 服务：不依赖 `initialize`/`initialized` 握手，也不依赖 `Mcp-Session-Id`。portable-devshell 自己的 Context 仍然可以跨请求保持，因为它是应用状态，不是 transport session。

SDK 同时处理 2026-07-28 请求和受支持的旧 Streamable HTTP 握手。协议版本协商不会改变 URL 决定的 Context 模式。

## 长调用 transport

MCP 按请求选择两个共享 event bus 的 handler：

| 请求 | responseMode | keepAliveMs | legacy |
| --- | --- | --- | --- |
| `tools/call`，但工具不是 `environ_info` | `sse` | `1000` | `reject` |
| 其他请求（含 `environ_info`） | `auto` | `15000` | `reject` |

长调用的 request-scoped SSE 在调用期间持续发送 keepalive comment frame；auto handler 不意味着每个响应都是 SSE。

这个设计不是为了把工具改成流式输出，而是为了保证**同一个长时间 `tools/call` 可以真实阻塞**，不会因为 HTTP 链路长时间没有 response bytes 而被中间 Host/代理当成 idle connection 关闭。

当前产品把 `bash_run(waitMs >= 180000)` 的同步窗口统一设为 **180 秒**：

```text
0s ----------------------------- 180s
       同一个 tools/call 阻塞
       SSE 每 1s keepalive
                                   |
                                   +-- task 未完成 -> durable handoff
```

历史链路实验曾观察到 175 秒调用同步返回、190 秒 task 在约 180 秒返回 `detached: true`；这些是当时环境的观测，本次文档修订未重跑。当前实现的同步窗口仍是 180 秒，handoff 后底层 task 继续运行。这里的 180 秒是 portable-devshell 的产品窗口，不是 OpenAI 公布的 MCP hard limit。

详见 [Workspace](workspace.md) 与 [Process 与终端工具](../tools/process.md)。

## Context selector

同一 instance 的 MCP URL 同时提供四个模式：

- `/<instance>/mcp` 与 `/<instance>/mcp/openai-session`：OpenAI 会话绑定，保留 MCP App 私有能力；裸 URL 仍使用原 OAuth resource。手动管理模式，成对暴露 `environ_info` 与 `environ_remote`。
- `/<instance>/mcp/agy-session`：agy 对话绑定。只提供会话绑定，不承诺客户端自动唤醒或续跑。手动管理模式，成对暴露 `environ_info` 与 `environ_remote`。
- `/<instance>/mcp/explicit`：Gemini Web / 通用客户端，显式传递 `ctxId`。手动管理模式，成对暴露 `environ_info` 与 `environ_remote`。
- `/<instance>/mcp/stateless`：不绑定会话或工作目录，成对隐藏 `environ_info` 与 `environ_remote`，不提供 MCP App。提供全部 8 个 Worker 基础工具（`bash_run`、`file_read`、`file_edit`、`file_glob`、`file_grep`、`task_input`、`task_inspect`、`task_manage`）以及无状态 `code_eval`（执行 `source` 时需显式传入绝对路径 `workspace`，查 `describe` 时可省略），支持受入口 `[security].remote` ACL 约束的可选 `instance` 跨机路由，且在 `bash_run` 中同样注入 `devshell` model shim（用于 `devshell instance list/status/logs`、`devshell skill`、`devshell artifact` 等非持久 Context 命令）。

URL 选择 Context 模式，不按 request metadata 切换。OAuth audience 按完整 URL 校验。完整模型见 [Context](context.md)。

### 模型可见输出

- explicit、agy-session、stateless：工具声明移除 App presentation、outputSchema 和冗余元数据；返回 `content` 文本及必要的原生非文本内容，不重复返回 `structuredContent`。保留执行错误、Comment、任务恢复信息与经出站 Rewrite 的原生呈现。
- openai-session：保留 App 所需的结构化数据和 UI 交互。当前实现中关闭 App 后 Catalog 使用轻量声明，但 Binding 仍按 openai-session 输出结构化结果；不要把该组合与 explicit 的纯文本输出等同。
- Pi 与 Agent MCP Shim 在这些工具之上应用共享模型投影，包括短任务 handle；直接连接 Control MCP endpoint 的客户端仍使用原任务 ID。

这些都是模型呈现层变化，不修改工具实际执行或 Audit 的原始结构。自编 MCP 客户端应按所用 endpoint 的当前输出契约处理结果，而不是假设所有工具都返回相同的 JSON envelope。

`code_eval` 是 Control 的程序化工具入口：在有 Context 的路由中按当前 Context 执行 JavaScript，在 `stateless` 路由中也可无状态调用（执行 `source` 时需显式提供目标 Worker 上的绝对路径 `workspace`）。`code_eval` 不在工具外层注入 `instance` 参数，跨 Instance 编排在脚本内通过 `devshell.instance(...)` 完成并受入口 `[security].remote` ACL 约束。使用 `describe` 获取对象声明；详见 [Code Mode](../tools/code.md)。

`stateless` 由 URL 选定，不需要新 TOML 字段。文件参数必须使用目标 Worker 上的绝对路径，`bash_run` 及 `task_manage` 的 create 操作必须显式提供绝对 `cwd`；当入口 Instance 的 `[security].remote` 允许跨 Instance 访问时，8 个工具均支持可选 `instance` 参数直接路由到受允许目标的 stateless 作用域（不创建 Context，也不附着默认 `homeDirectory`）。搜索 cursor 可以跨调用继续，不建立 Context 读取快照。Stateless Process Host 资源使用 Instance 下独立于 Workspace 的作用域，按 task/terminal ID 访问；list 仅列出该命名空间，等待超时后由调用者继续读取任务，不创建 Context Wait。`file_edit` 不要求先读，但不改变目标 Worker 的权限；`security.mode = "workspace"` 仍拒绝绝对文件访问和绝对 `cwd`。`bash_run` 返回的 `stdoutRecovery` / `stderrRecovery` 文本路径（对应 Worker 的 `stdoutPath` / `stderrPath`）可原样交给后续 `file_read`；调用者不需要原会话或 Context。

## 认证

每个 instance 独立选择：

```text
none
token
oauth2
```

`none` 只适合受信本地/内网边界；公网 endpoint 应使用 HTTPS 与认证。

`token` 是 portable-devshell 的静态 bearer 模式，适用于支持自定义 bearer token 的通用 MCP client。

`oauth2` 使用 portable-devshell 自带 OAuth resource server/authorization flow；它也是云端 Host 的推荐路径。OAuth v2 路径执行 issuer/resource/scope 校验，具体部署见 [OAuth 与公网暴露](../operations/oauth.md)。

## MCP catalog、Extension contribution 与 command ACL

MCP endpoint 不再用 instance 配置中的 group/capability 去动态裁剪 `tools/list`。Control 合并固定的 protocol/runtime primitive、当前 Worker tool schema 和 Extension `mcp.tools` 静态声明。Extension contribution 的安装、移除或声明变化会同步增删 catalog 和 executor；`[extensions].model` 则只授权 shell model command，不能代替 MCP tool contribution 的生命周期或执行检查。

主要边界是：

| Domain            | MCP model-facing surface                                                                       |
| ----------------- | ---------------------------------------------------------------------------------------------- |
| Environment       | `environ_info`、`environ_remote`                                                               |
| Code Mode         | `code_eval`（JS 组合编排与对象自省；`stateless` 模式执行 `source` 时需传绝对 `workspace`）   |
| Worker shell/file | `bash_run`、`file_read`、`file_edit`、`file_glob`、`file_grep` 等 Worker primitive             |
| Artifact          | 不暴露独立 MCP 工具；图片与保留输出由 `file_read` 统一读取并联动 Control `ArtifactImageStore` |
| Task / Terminal   | `task_input`、`task_inspect`、`task_manage`                           |
| Goal              | `workspace_goal`（最终目标管理）                                                      |
| Comment           | Comment `mcp.tools` 提供 `progress_report`（面向用户的进度报告）                        |
| Workspace         | `mcpapp_open` 重新呈现入口；`mcpapp_action` / `mcpapp_reentry` 为 App-only                       |
| Instance          | 无固定 MCP 管理 tool；model Extension 只负责 discovery/status/logs 与 opaque handle projection |

Worker catalog 的 description 只描述 canonical capability 契约；MCP endpoint 在暴露 Worker tool 时独立投影面向 ChatGPT/MCP consumer 的使用说明。这个投影不回写 Worker，也不与 Agent Extension 的 model description 共用实现。

跨 instance bootstrap 受入口 Instance 的 `[security].remote` ACL 统一约束（默认 `["*"]` 允许全部受管 Instance，可收窄为精确白名单数组或 `[]`；ACL 非传递；当 `[security].remote = []` 时，手动 MCP 端点一并隐藏 `environ_remote` 与 `instance` 路由参数）。手动管理端点上分成两步：model-facing `devshell instance list/status/logs` 仅按入口 ACL 过滤并返回当前 Context 可见的 managed instance，为非 primary instance 返回 opaque handle；随后固定 MCP `environ_remote` 使用该 handle 及绝对 `workspace` 路径修改 Context environment。它采用稳定的开放 command envelope，当前命令为 `help`、`attach`、`mask`，command 不写进 JSON Schema enum，因此以后增加子命令不要求刷新 tool schema。`mask` 对当前 Context 不可撤销，并从 model discovery 与所有 routed tool 中屏蔽对应 instance。模型侧 `devshell instance create` 仅在入口 `[security].remote` 包含 `"*"` 时放行，受限白名单或 `[]` 会在 Control 侧拒绝；其他 owner 生命周期管理仍由原生 `devshell instance ...` / TUI 负责。

可扩展命令走另一条数据面。`bash_run` 启动的进程环境中存在 Context-bound `devshell` shim；它只解析 `cli.model-commands`，并按当前 instance 的 `[extensions].model` allowlist 授权。例如：

```toml
[extensions]
model = ["instance", "artifact"]
```

当前 bundled 默认是 `artifact / comment / instance / mcp / recall / secret / skill`；独立安装的 Extension（例如 `agent`）需要显式加入。`environ_info` 会报告当前 Context 实际可用的 model `devshell` root，并提示使用 `devshell --help` / `devshell <command> --help`。model command 找不到或不在 ACL 中时不会 fallback 到原生 builtin CLI。

Artifact 分享与跨实例传输属于 Artifact Extension command，不再是 MCP tool。人类本地使用 `devshell artifact ...`；模型只有在 `artifact` 被当前 instance 的 model Extension ACL 允许时，才能通过 shell 中的 `devshell artifact ...` 调用。

## Workspace App 工具边界

模型侧正常调用 `environ_info` 完成 Context 与 Workspace bootstrap。启用 Workspace 后，`mcpapp_open` 仅用于显式重新呈现/恢复界面，并不是每次工具调用的前置步骤。独立 Ask/Question Store 和 `workspace_ask` / `mcpapp_ask` 已退役，不是当前模型工具。

App 通过带隐藏 capability 的 Live Workspace route 读取 `snapshot` / `watch`；修改 Approval 和 Goal 人工控制状态使用 app-only `mcpapp_action`，自动模型恢复使用 app-only `mcpapp_reentry`。这些写入仍由 ToolCall Pipeline 验证和审计，不允许普通模型直接调用，也不会将领域内部的 Goal/Wait DTO 交给 UI 自行修改。Inline ToolCall/Interaction 与 Fullscreen Workspace 使用不同的 presentation resource。

详见 [Workspace](workspace.md)。

## Skills、Project memory 与环境信息

`environ_info` 使用紧凑 `comment` 提示报告当前 Workspace、Alert 与 Memory 的必要信息；Memory 的 `init` / `inherit` 指引由 Comment Extension 提供，不另建结构化 Memory 状态字段。Skills 统一通过 `~/.devshell/skills/`、model `devshell skill` 或 Code Mode `devshell.skill` 发现与读取，`environ_info` 不返回 `skillsDirectory` 字段。

Worker handshake 本身只提供通用的 `homeDirectory + platform`；MCP builtin module 通过通用 Worker Resource Host 准备 `skill/managed` collection；当前 `environ_info` 不返回 `skillsDirectory` 字段。Worker handshake 不理解 Skill。

Skill 的 native 命令读取 Control-host catalog；Context-bound model 命令通过 Worker session 读取当前 workspace 的 project Skills，再合并 Control-host managed/global catalog。native catalog 的发现优先级是：

```text
project  <workspace>/.agents/skills
managed  ~/.devshell/skills
global   $XDG_CONFIG_HOME/agents/skills
```

`skill list/search` 只加载轻量 metadata；`skill load/inspect` 才加载完整 `SKILL.md`，`skill read` 按需读取附属文件。需要把某项 Skill 安装到目标 Worker 时显式执行 `skill get <name> <instance>`；Skill Extension 对选中目录做内容快照，通过 Worker Resource Host 取得 instance-scoped `skill/managed` collection，再由 Artifact 基础设施原子传输到该 collection 的 `<name>` entry。

Skill 不再绑定 provider 生命周期。local、SSH、Docker、Podman 和 self-managed Reverse 都使用同一条 Extension assets + Worker control + Artifact transfer 路径。

## 请求取消

MCP v2 的 per-request HTTP stream cancellation 会传播成当前 request 的 AbortSignal；当前 endpoint 拒绝 legacy 协议路径。

工具按自身安全点处理：

```text
排队 / 等待审批    立即取消
bash_run           若仍在启动调用的等待阶段，终止对应进程
file read/search   在读取/扫描安全点停止
file_edit          已完成的原子子操作不回滚
artifact read      停止读取并释放 lease
task_input         只停止本次等待；已启动 task 继续运行，读取游标互相独立
```

取消不是事务回滚协议。durable Wait 的 Stop waiting 仅停止观察，不终止 Process Host 持有的任务。

## 旧 recipient 兼容

已经被 Host 缓存的旧工具名不会重新进入 `tools/list`。

server 对一小部分历史 recipient 保留隐藏兼容：能安全等价转换的会路由到当前动作；已经迁到 CLI 的工具返回结构化 stale-tool 提示。新 Agent 不应该依赖这些名字。

## 手动验证

使用支持 2026-07-28 的真实 MCP client 读取 `tools/list`，再按该 endpoint 实际 schema 调用 `environ_info`。OAuth endpoint 应先完成认证；通用客户端使用 `/<instance>/mcp/explicit`。

网络层可单独验证 OAuth discovery/challenge，见 [OAuth](../operations/oauth.md)。验证旧版客户端时，也要在目标 URL 上测试相应的 `tools/list` 和 `tools/call`。不要把 `Mcp-Session-Id` 当作 portable-devshell Context。

## 本地与公网

Control 不根据 `listenHost` / `publicBaseUrl` 推断防火墙和网络信任边界。

- 本机测试可以使用 loopback + `auth = "none"`；
- 公网 endpoint 应使用 HTTPS；
- `publicBaseUrl` 必须与外部实际 URL 一致，尤其是 OAuth metadata、callback 和 Workspace App origin；
- 反向代理必须允许长时间 SSE response，不应缓存 MCP/OAuth 响应。

部署说明见 [OAuth](../operations/oauth.md) 和 [ChatGPT 公网隧道](../operations/chatgpt-tunnels.md)。
