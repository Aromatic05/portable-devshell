# Control 管理面

portable-devshell 的 CLI、TUI 和 Web 都是同一个 Control daemon 的管理客户端。它们共享 instance registry、配置、审批、审计、Context、Goal、Artifact 和 OAuth 状态，不各自维护第二套真相。工作计划保存在 Context 绑定的 Agent Memory 中。

查看总帮助或某一组命令的当前参数：

```bash
devshell help
devshell <command> --help
```

## 生命周期

```bash
devshell status [--memory]
devshell start [--no-sandbox]
devshell restart [--no-sandbox]
devshell stop
devshell logs
```

`restart` 与简单的 `stop && start` 语义不同：它会记录当前由 Control 管理的运行中 instance，并在 Control 恢复后重新启动应恢复的 managed instance。self-managed Reverse instance 不由 Control 强制启动。

- `devshell status --memory` 输出当前 Control 进程的内存诊断快照（RSS、V8 heap used/total/limit、external/arrayBuffers 以及活跃 Extension 概况）。
- `devshell start --no-sandbox` / `devshell restart --no-sandbox` 为完全信任的 Extension 显式开启主 Isolate 运行模式（仅对本次 Control 进程生效，不改变 Worker 沙箱或 Code Mode QuickJS 隔离；详见 [Extension ABI](../concepts/extensions.md#host-dependencies-与-sandbox)）。
- 在支持 systemd 的 Linux 环境中，Control 与 Worker 守护进程会自动隔离到独立的 transient systemd scope 中启动，并记录终止信号，避免终端或登录会话退出时连带回收后台守护进程。该机制为 best-effort，可通过启动环境变量 `DEVSHELL_SYSTEMD_SCOPE=0` 禁用；不能确认 cgroup 迁移时不会报告隔离成功。
Control 默认使用 Node.js `--max-semi-space-size=8`（MiB），限制短生命周期对象的 Young Generation 高水位，不额外限制 Old Generation。启动器通过 Control 自身的命令行传递该参数，不修改工具子进程的 `NODE_OPTIONS`。若需要调整内存与吞吐量的取舍，可以在启动或重启时提供标准 Node.js 参数，例如 `NODE_OPTIONS="--max-semi-space-size=32" devshell restart`。已明确设置的 `--max-semi-space-size` 或 `--max-heap-size` 优先于默认值；该调整仅在下一次启动 Control 时生效。

## Operational overview

```bash
devshell overview
```

返回当前 Control 的聚合视图：

```text
Control PID / uptime / system resources
instance health
最近 tool activity
最近 24h failed/timed-out calls
pending tool approvals
pending OAuth approvals
alerts
```

健康状态是：

```text
healthy
attention
critical
```

`overview` 是实时聚合，不是另一个持久数据库。单个 collector 读取失败会产生 `overview.partial` alert，而不是让整个 overview 消失。

## 配置

```bash
devshell config get
devshell config validate <jsonDraft>
devshell config update <jsonUpdate>
devshell config instance patch <instance> <jsonPatch>
devshell config mcp patch <jsonPatch>
devshell config web patch <jsonPatch>
```

推荐通过这些 API 修改配置：Control 会 normalize、validate、preflight 并尽量 hot apply。完整字段见 [配置与运行目录](configuration.md)。

## Instance 管理

```bash
devshell instance create
devshell instance list [--tag <tag>]
devshell instance status <instance>
devshell instance start <instance>
devshell instance stop <instance>
devshell instance logs <instance>
devshell instance enable <instance>
devshell instance disable <instance>
devshell instance delete <instance>
devshell instance cleanup list
devshell instance cleanup retry <instance>
devshell instance env list
devshell instance env show [--instance <name>] [--workspace <abs-path>]
devshell instance env set <target>=<abs-workspace> [...] [--instance <name>] [--workspace <abs-path>] [--description <text>] [--target-description <target>=<text>]
devshell instance env unset <target> [--instance <name>] [--workspace <abs-path>]
devshell instance env delete [--instance <name>] [--workspace <abs-path>]
devshell instance env validate [--instance <name>] [--workspace <abs-path>]
devshell instance invite list
devshell instance invite create [--label <text>] [--max-uses <n>] [--ttl <seconds>]
devshell instance invite revoke <inviteId>
devshell instance migration status
devshell instance migration start <controllerUrl> [--spki-sha256 <pin>]
devshell instance migration cancel
```

`devshell instance env ...` 用于管理集中存储在 `~/.devshell/control/environments/<sha256>.toml` 的多设备工作区声明：将主工作区与关联目标 Instance 的绝对路径绑定后，MCP `environ_info` 会按入口 `[security].remote` ACL 自动加载并附着这些关联机器（支持正向与反向匹配，切换工作区时自动清理过期自动绑定并保留手动附加实例）。

`devshell mobile` 用于在终端生成 Android 客户端配对二维码，自动按公网 / 局域网 / 本机回环选择入口地址，并在 `oauth2` 模式下签发一次性配对码（详见 [Android 客户端说明](android.md)）。

CLI `instance call` 是绕过 MCP Host、直接通过 Control/Core 调 worker 的诊断入口：

```bash
devshell instance call <instance> <absolute-workspace> <toolName> '<jsonInput>'
```

它仍经过 Review（含 Approval）→ inbound Rewrite → Target/Execute → outbound Rewrite/Review 与 Audit。Control `call` RPC 不携带 signal/progress，`callStream` 使用 Packet Stream 承载取消和进度；两者不同于内部 Worker RPC。`recording = "caller"` 时 Target 不承担 host Audit。

删除会保留失败的 cleanup debt；`cleanup list` 查看债务，`cleanup retry <instance>` 重试清理，不恢复 instance 注册。Reverse 是 self-managed，Control 删除不会代替远端 owner 的永久清理；需要永久退役时，在远端先 `devshell-worker stop --instance <name>`，再 `devshell-worker retire --instance <name>`，后者会清理该实例的配置、artifact、日志与 Process Host runtime。

Reverse instance 还有 device code/token 生命周期命令，见 [Reverse Worker](reverse-connections.md)。

## Watch

```bash
devshell watch status <instance>
devshell watch logs <instance>
```

`watch` 用于持续观察，而 `instance status/logs` 是一次性读取。自动化脚本需要有限输出时优先使用一次性接口，避免无界 stream。

## Tool audit

```bash
devshell tool calls <instance>
devshell tool calls <instance> <callId>
devshell tool calls <instance> --limit <n>
devshell tool calls <instance> --before <callId>
devshell tool calls <instance> --after <callId>
```

ToolCall 是跨入口统一的逻辑调用记录。内部为了实现 process wait、artifact transfer 或兼容路由而产生的子步骤不应伪装成多条用户级 ToolCall。

记录至少用于关联：

```text
callId
instance
toolName
source
Context/workspace（存在时）
started/completed state
result or error
purpose / explanation provenance（存在时）
```

Audit 尽力持久化；部分存储失败不会改变执行结果，不保证完整记录。输入记录来自 inbound Rewrite 后的值。执行成功不等于发布成功，failed 也不等于无副作用；执行后 adapter 的不可重试语义有[独立回归](../development/toolcall-boundary.md)，但调用方依旧不能仅凭失败就自动重试已经发生副作用的操作。

审计存储与保留策略见 [配置与运行目录](configuration.md)。

## Approval

```bash
devshell approval list <instance>
devshell approval show <instance> <approvalId>
devshell approval approve <instance> <approvalId> [--reason <text>] [--remember] [--policy-patch <json>]
devshell approval deny <instance> <approvalId> [--reason <text>] [--remember] [--policy-patch <json>]
```

审批策略和 OAuth 审批是两套不同状态机。工具执行审批见 [安全、审批与 Secret 扫描](security.md)，OAuth 见 [OAuth](oauth.md)。

## Context

```bash
devshell context list
devshell context messages <instance> [ctxId]
devshell context send <instance> <ctxId> <text>
devshell context disable <ctxId>
devshell context renew <ctxId>
```

这些命令是管理/诊断接口；模型在 `openai-session` 模式下不需要看到内部 `ctxId`。见 [Context](../concepts/context.md)。

## Goal 与 Agent Memory

Goal 表示当前 Context 的最终目标，不存储步骤清单。模型通过 `workspace_goal` 创建、更新和完成 Goal；通过 `devshell memory init <name>` 或 `devshell memory inherit <name>` 绑定记录计划与 Checkpoint 的持久化目录。`progress_report` 仅负责向用户报告进度。

TUI 的 Goals 页面展示权威快照（WebUI 独立的顶层 Goals 页面已在 `1.4.0` 退役）；用户 Pause/Resume/Stop 操作通过 MCP App 和领域服务执行，不由管理界面直接写入目标状态。详细机制见 [Workspace](../concepts/workspace.md)。

## Artifact

公开分享、跨实例 transfer 的人工管理都在 Control plane：

```bash
devshell artifact --help
```

完整说明见 [Artifact](../tools/artifacts.md)。

## TUI

```bash
devshell tui
```

TUI 是同一 Control RPC 的交互式前端，适合：

- instance 配置/状态（支持 `description`、`tags`、`security.remote` 与全局 `mcp.modelOutput` 配置编辑）、Reverse 多设备邀请（`i`）与 Controller 地址迁移（`g`）以及 Reverse / 直连链路诊断；
- tool approval；
- OAuth approval；
- audit/log（含 stateless scope 视图、多模态 `file_read` 审计图片预览，并自动排除扩展内部 worker 调用）；
- Workspace Goal 与 Artifact 状态（支持显式 Reveal 已有分享链接与准确活跃计数）；
- 长时间观察。

它不会把页面状态直接写进 worker；实际操作仍通过 Control service。

## Web

Web UI 由全局 `[web]` 配置控制，监听与认证独立于 MCP：

```toml
[web]
enabled = true
listenHost = "127.0.0.1"
listenPort = 17891
publicBaseUrl = "http://127.0.0.1:17891/web"
auth = "none"
```

Control 是物理 Listener owner，按 host:port 共享监听；MCP/Web/Artifact/Reverse 取得可撤销 lease。Web 缺省继承 MCP 地址；不同地址可独立监听，同地址共享 Listener。stop 释放 active lease，最后一个停止才关闭监听；dispose 永久撤销 routes。

Web 支持 `none`、`token`、`oauth2`。公网部署同样应由部署者明确选择认证和反向代理边界；Control 不根据公网/内网自动替换你的安全策略。

WebUI 采用 **Material Design 3** 设计语言（支持亮/暗色主题切换与移动端窄屏适配），以模块化 **Object Explorer** 为核心管理界面，按统一对象树浏览和操作实例、全局与实例配置（含 `description`、`tags`、`security.remote`、`mcp.modelOutput`）、扩展（`/extensions`，含 Access 隧道端点与扩展商店安装/升级/卸载）、Reverse 多设备邀请与 Controller 地址迁移、Secret / Artifact / Context / 审计日志（含 stateless scope 与多模态图片快照预览），同时保留 **Device** 二维码配对（`MobilePairCard`）、连接诊断弹窗与内置 **Terminal** 页面（基于 xterm.js + WebGL2、Nerd Font 与 TrueColor 渲染，在 Android 客户端内嵌 WebUI 中可一键转入原生终端），支持查看和接管 **Shells**（持久终端）与 **Sessions**（运行中任务）。安装 Agent Extension 并使用 `pi` Provider 时，还会在 `/web/extensions/agent` 挂载内置的 MD3 风格 `pi-web` 应用。

## Debug / Secret / Skill

Debug 是受保护的 local-owner 管理能力；Secret/Skill 还提供 Context-bound shell model command，其授权由 instance model Extension ACL 决定，不能统称为 owner-only：

```text
devshell debug ...
devshell secret ...
devshell skill ...
```

其中 Secret 与 Skill 都以 builtin Extension 运行在 Control，并通过标准 ExtensionHost/Generation/command ABI 装载；CLI 只保留命令入口和 caller context 注入。model Secret 扫描当前 Worker workspace，model Skill 读取 Worker project Skills 并合并 Control-host managed/global catalog；native 命令使用各自的 owner/cwd 边界。Secret 另注册 ToolCall Rewrite 做引用展开与输出 masking。Debug 仍是 Control 自身的受保护调试能力。

分别见：

- [运行时 Debug Patch](../tools/debug.md)
- [安全、审批与 Secret 扫描](security.md)
- [Agent Skills](../tools/skills.md)
`instance list --tag <tag>` 按实例配置中的 `tags` 过滤；搭配 `description` 用于多机资产检索，并可与 `devshell skill push --tag <tag>` 配合进行批量 Skill 推送。
