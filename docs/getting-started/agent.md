# Agent 接入

Agent Extension 独立于 Core Release 安装，负责 Provider 管理、嵌入式 Web 界面（`pi-web`）与模型交互适配。当前 Pi adapter 基于 Pi **1.9.0** 的接口开发；Provider runtime 由客户端单独安装和更新（`devshell agent provider update pi` 会同步更新受管的 Pi 安装），实际安装版本以 provider 状态为准。

## Pi 原生接入

先按 [安装与升级](installation.md#安装-agent-extension) 安装 Agent Extension，再选择 Provider：

```bash
devshell agent provider list
devshell agent provider install pi
devshell agent provider default pi
```

进入目标工作目录执行 `pi`。DevShell 管理的 Pi launcher 默认加载 DevShell extension 并禁用 Pi builtin tools，避免向模型暴露重复的文件和 shell 工具。不会覆盖原本不归 DevShell 管理的 `pi` 命令。

默认工作区是启动 Pi 的当前目录；adapter 优先选择名为 local 或符合条件的本地 Provider Instance。存在多个无法唯一选择的 Instance 时，应显式指定目标：

```bash
DEVSHELL_AGENT_TARGET="demo-local:/absolute/path/to/project" pi
```

Windows PowerShell 可以先设置 `$env:DEVSHELL_AGENT_TARGET` 再执行 `pi`。

Code Mode（`code_eval`）和跨 Instance 远程路由默认启用，且受入口 Instance 的 `[security].remote` ACL 约束（默认 `["*"]`）。如需关闭，可通过环境变量显式退回：

```bash
DEVSHELL_AGENT_CODE_MODE=0 pi
DEVSHELL_AGENT_REMOTE=0 pi
```

只有在需要保留 Pi builtin tools 时才显式设置 `DEVSHELL_PI_BUILTIN_TOOLS=1`，否则使用默认工具替换行为。

## 模型工具与结果

核心投影包含八个 Worker 工具，默认同时启用 `code_eval`：

```text
bash_run
file_read
file_edit
file_glob
file_grep
task_input
task_inspect
task_manage
code_eval
```

作为自动管理端点，Pi 与通用 MCP Shim 均由 Control/adapter 自动管理本地与远程 Context，因此**成对隐藏 `environ_info` 与 `environ_remote`**，也不要求模型在每次调用中重复附带 `ctxId`。跨 Instance 调用直接通过工具上的可选 `instance` 参数（`file_edit` 通过 Freeform 首行 `instance: <name>`，`code_eval` 通过内部 `devshell.instance(name)`）触发；首次访问某个被 ACL 允许的远程 Instance 时，Control 会按需自动附着该远程 Worker 的 `homeDirectory`。原始业务执行仍通过 DevShell，而不是 Pi 在本地另写一套文件或终端实现。

任务 handle 是每个 agent session 内的整数映射。例如模型得到 `task=1` 后：

```json
{"task":1,"input":["git status","Enter"]}
```

轮询只需传 `{"task":1}`；adapter 默认复用上次返回的 cursor。显式 cursor 可用于特定位置读取。handle 不可跨 session 使用，也不能直接交给普通 MCP endpoint 或底层 Worker。关于任务退出、关闭与输入 token 的语义，见 [Process 与终端工具](../tools/process.md)。

模型结果以精简文本呈现，保留必要的输出、错误及恢复信息；执行及 UI 所需结构化结果不因模型投影而丢失。`file_read` 以及支持图片返回的扩展 MCP 工具所产生的原生 `image` 内容块会端到端透传给 Pi、通用 MCP Shim 与 OpenCode，无需额外的图片读取专用工具。

## 内置 `pi-web` Web 界面

当 Agent Extension 已安装、Control 启用了 `[web]` 且默认 Provider 为 `pi`（且已包含构建产物）时，Agent Extension 会在主 WebUI 的 `/web/extensions/agent` 路径自动拉起并挂载适配自 `pi-web` 的独立 Web 应用：

- 界面已完整适配 **Material Design 3** 亮/暗色主题、surface / shape / FAB 与 sheet 交互层，与主 WebUI 风格一致；
- 支持直接在浏览器中切换 DevShell 工作区、新建或接续 Pi 会话、配置模型与 Provider 认证、浏览文件与 Git Diff 以及管理 MCP；
- `pi-web` 由 Agent Extension 托管生命周期并经主 WebUI 同源认证代理，不要求用户另行配置独立端口或认证机制。

## Freeform 与约束解码

Pi adapter 对符合条件的 `code_eval` 和 `file_edit` 声明 constrained sampling：

| 工具 | Freeform 输入 |
| --- | --- |
| `code_eval` | 直接提交 JS 源码，不加 JSON 或 Markdown fence；Lark 规则为非空源码文本，不负责完整 JavaScript 语法校验；跨 Instance 通过脚本内 `devshell.instance(name)` 调用 |
| `file_edit` | Lark 约束的 Begin Patch / End Patch 变更集，包含 Add、Rewrite、Delete、Update 和 Move to；启用远程路由时支持在 `*** Begin Patch` 前附加可选首行 `instance: <name>` |

支持相应 OpenAI grammar custom-tool 能力的 Provider 使用原始文本输入；不支持的 Provider 走普通 JSON function calling（仍支持在 `changes` 首行携带可选 `instance: <name>`）。Freeform 只是模型采样与传输适配，Pi adapter 在剥离首行 `instance:` 后将其作为结构化 `{ instance, changes }` 转发给 Control，Worker 仍执行完整参数、ACL、权限、补丁及并发验证。远程关闭时若传入 `instance:` 首行会被显式拒绝，不会静默写入本地工作区。

Pi 当前的 Add/Rewrite grammar 使用逐行 `+` 前缀（如需操作远程 Instance，可在首行添加 `instance: <name>`）：

```text
instance: build-box
*** Begin Patch
*** Add File: /tmp/example.txt
+hello
*** End Patch
```

Worker JSON 入口还支持普通原文，不能因此省略 Pi grammar 要求的前缀。详见 [文件工具](../tools/file.md) 与 [Code Mode](../tools/code.md)。

## 通用 MCP Shim

本地 AI 客户端（Claude Code、Cursor、Codex 等）推荐使用 Agent Extension 提供的自动管理 **MCP Shim**。它直接通过 Control 通道接入本地或远端 Control（自动托管本地与远程 `homeDirectory` Context 并校验入口 `[security].remote` ACL，即使未启用 HTTP MCP 或 OAuth 也可使用），成对隐藏 `environ_info` 与 `environ_remote`，默认开启 `code_eval` 与跨 Instance 路由，并提供短任务 handle 与精简结果投影。

工作区解析采用渐进降级策略：
1. 若显式传入 `--workspace` / `--target` / `PORTABLE_DEVSHELL_WORKSPACE`，始终优先使用显式工作区；
2. 未显式指定时，若下游客户端在 MCP `initialize` 中声明了 `capabilities.roots`，Shim 会在握手完成后自动调用 `roots/list` 绑定首个 `file://` 工作区，并监听 `notifications/roots/list_changed` 动态切换（兼容桌面端与多项目 IDE）；
3. 若客户端不支持 `roots`（如 `agy` 或部分精简客户端），无缝回退到子进程启动时的 `process.cwd()`。

源码构建环境中，完成 [源码安装所需依赖](installation.md#从源码安装) 和 `pnpm build` 后，可使用 CLI entrypoint：

```bash
node extensions/agent/dist/provider/mcp/CliEntry.js --target demo-local:/absolute/path/to/project
```

Agent package 同时声明了 `devshell-agent-mcp` bin；只有该 bin 已实际安装在 PATH 时才直接使用该命令。标准 Core 安装不会自动安装 Shim 或第三方 Provider runtime。

常用选项：

| 选项 | 作用 |
| --- | --- |
| `--target <instance>:<workspace>` | 通过 Control 通道绑定目标 `<instance>:<workspace>` |
| `--instance <name> --workspace <path>` | 分别指定目标 Instance 和工作区 |
| `--control-url <url> --control-token <token>` | 连接远端 Control 通道（也可由 `DEVSHELL_CONTROL_URL` / `DEVSHELL_CONTROL_TOKEN` 提供） |
| `--code-mode / --no-code-mode` | 启用（默认）或关闭 `code_eval` |
| `--remote / --no-remote` | 启用（默认，受入口 ACL 约束）或关闭跨 Instance 路由 |
| `--transport stdio / http` | 下游协议，默认 stdio |

避免把远端 Control 凭据写入仓库或共享的客户端配置。完整参数使用 CLI 的 `--help` 查看。HTTP 模式默认绑定 loopback；Shim 并不替代上游认证，也不授予额外 Instance 权限。

直接连接 Control MCP 的客户端仍可按 [客户端接入](clients.md) 使用 explicit、agy-session 或 stateless，不要求安装 Agent Extension。
