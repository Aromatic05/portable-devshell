# portable-devshell

`portable-devshell` 把本地、SSH、容器和反向连接目标统一成可管理的 **instance**，并通过 CLI、TUI、WebUI、MCP 和 Code Mode 暴露同一套开发环境能力。

一个长期运行的 TypeScript Control daemon 管理实例、配置、审批、审计、Context、Workspace、OAuth 与 HTTP host；每个目标环境运行独立的 Rust worker daemon。工具调用共享 Review/Rewrite/Target/Execute/Audit 边界，执行由 Worker 或 Control-owned callback 承担。

## 主要能力

- `local`、`ssh`、`docker`、`podman`、`reverse` 五种 provider。
- 内置 OS 进程沙箱（Linux Landlock、macOS Seatbelt、`auto`、`bubblewrap`，原生 Windows 默认 `failClosed` 并引导 WSL2）。
- 统一 `[network]` 单端口 TLS 复用与 Reverse 局域网/内网无感直连升级、中心协调的 Endpoint/Route 点对点路由（支持 Z3 形式化验证）。
- 每个 instance 独立 worker、生命周期、日志、审批策略和 MCP endpoint。
- workspace 不持久化到 instance；CLI 操作显式给出路径，MCP 通过 Context 为每个 instance 绑定 workspace。
- `bash_run`、`file_*`、`task_*`、Artifact、Workspace、Agent Memory 和可选跨实例连接。
- 统一的 Process Host：Pipe / 自研 PTY、持久终端、人机接管与 durable Wait，不再依赖 tmux。
- Code Mode：基于 QuickJS-NG 的 `devshell code` / `code_eval`，通过原生对象组合工具调用。
- 可选 Agent Extension：Pi 原生接入、精简模型工具投影、task handle、Freeform / Lark grammar 及 MCP Shim。
- 可选 Browser Extension：真实 Chrome/Edge 接入、独立 Headless Chromium profile、`devshell.browser` Code Mode、Screencast 和 WebUI 人机协作（独立产品目录分发）。
- 可选 Computer Use Extension：跨平台图形桌面操作（Linux X11 / Wayland 含 niri、macOS ScreenCaptureKit、Windows），遵循 Accessibility First + Screenshot Fallback，提供 `devshell.computer`、QuickJS CLI 与 WebUI 人机接管。
- MCP TypeScript SDK v2；支持 2026-07-28 语义，拒绝 legacy 协议请求。
- request-scoped SSE keepalive，使长时间 `tools/call` 不因 HTTP idle timeout 被提前切断。
- 多来源 OAuth、加密 Secret Vault、文件/目录级只读 Artifact 分享与跨实例传输、Extension 依赖 DAG 与类型化服务（`services.provides`）、分层 Agent Skills、Secret 扫描、运行时 Debug Patch。
- 全屏 TUI、WebUI（含 xterm.js WebGL2 终端接管）、完整 Control CLI 以及离线/在线分层诊断命令 `devshell doctor`。

## 安装

发布包支持 Linux、macOS 和 Windows 的 x86-64 / arm64。主程序需要 Node.js 24.12.0 或更高版本（Extension Database capability 需要该版本的 SQLite enforcement API）；Release 安装不要求 pnpm 或 Rust。

Unix：

```bash
curl -fLO https://github.com/Aromatic05/portable-devshell/releases/latest/download/install-release.sh
curl -fLO https://github.com/Aromatic05/portable-devshell/releases/latest/download/install-release.sh.sha256

if command -v sha256sum >/dev/null 2>&1; then
  sha256sum -c install-release.sh.sha256
else
  shasum -a 256 -c install-release.sh.sha256
fi

sh install-release.sh
```

Windows PowerShell：

```powershell
Invoke-WebRequest https://github.com/Aromatic05/portable-devshell/releases/latest/download/install-release.ps1 -OutFile install-release.ps1
Invoke-WebRequest https://github.com/Aromatic05/portable-devshell/releases/latest/download/install-release.ps1.sha256 -OutFile install-release.ps1.sha256
$expected = ((Get-Content install-release.ps1.sha256 -TotalCount 1) -split '\s+')[0].ToLowerInvariant()
$actual = (Get-FileHash -Algorithm SHA256 install-release.ps1).Hash.ToLowerInvariant()
if ($actual -ne $expected) { throw "SHA-256 verification failed" }
powershell -ExecutionPolicy Bypass -File .\install-release.ps1
```

从源码：

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm install:local
```

升级时安装器会在版本切换前记录 Control 管理的运行中实例，在新版本启动后恢复它们；Reverse instance 仍由远端自行重连。

完整说明见 [安装与升级](docs/getting-started/installation.md)。

## 快速开始

```bash
devshell start
devshell instance create
devshell instance start demo-local
devshell instance status demo-local
```

实例名必须包含连字符，例如 `demo-local`。

验证 worker：

```bash
devshell instance call demo-local /absolute/path/to/project bash_run '{"command":"pwd","waitMs":30000}'
```

打开 TUI：

```bash
devshell tui
```

完整流程见 [快速开始](docs/getting-started/quickstart.md)。

## MCP

全局 MCP host 与目标 instance 的 MCP 都启用后，默认 endpoint 为：

```text
http://127.0.0.1:17890/<instance>/mcp
```

MCP `tools/list` 合并 Worker schema、Control runtime primitive 和 Extension `mcp.tools` 声明；Extension contribution 变化会更新 catalog，不再按 instance group/capability 配置裁剪。模型通过
`bash_run` 中的 Context-bound `devshell` 使用 Extension command；可用 root
由当前 instance 的 `[extensions].model` allowlist 决定：

```toml
[mcp]
enabled = true

[extensions]
model = ["artifact", "comment", "instance", "mcp", "recall", "secret", "skill"]
```

跨 instance Context attachment 使用固定 MCP runtime primitive `environ_remote`。模型先通过
`devshell instance list` / `devshell instance status <instance>` 获取当前 Context 下的 opaque
instance handle，再调用 `environ_remote` 的 `attach` command。`mask` command 可以永久屏蔽当前
Context 对某个 remote instance 的访问，直到该 Context 结束；不存在 unmask。旧
`instance_connect` 不再暴露。model command 不会 fallback 到 native/builtin CLI。

Workspace App/Goal/Wait recovery 可以按 instance 独立关闭，而不停止 Worker 或 MCP runtime：

```toml
[workspace]
enabled = false
```

MCP 模式由 URL 选择：`/<instance>/mcp` 和 `/<instance>/mcp/openai-session` 用于 OpenAI 会话，`/<instance>/mcp/agy-session` 用于 agy，`/<instance>/mcp/explicit` 用于 Gemini Web 和通用 MCP 客户端。这三种模式共用 Context 服务，自动会话模式不向模型暴露 `ctxId`。第四种 `/<instance>/mcp/stateless` 不绑定 Context，提供全部 8 个 Worker 基础工具（Bash、File、Task、Terminal），路径使用 Worker 绝对路径。

`bash_run(waitMs >= 180000)` 当前产品同步窗口统一为 **180 秒**。除 `environ_info` 外的 `tools/call` 使用 request-scoped SSE 和 1 秒 keepalive；其他请求使用 auto handler，keepalive 为 15 秒；如果 task 在 180 秒内结束，tool call 直接返回结果，否则转成 durable Wait，由 Workspace 继续跟踪而不停止 task。

explicit、agy-session 和 stateless 使用精简 Schema 与文本结果；openai-session 保留面向 MCP App 的输出契约。工具返回格式不等同于 Worker 原始 RPC 结构。Pi 与 MCP Shim 还提供会话内短任务 handle。

详细说明见 [MCP](docs/concepts/mcp.md)、[Context](docs/concepts/context.md) 和 [Workspace](docs/concepts/workspace.md)。

## Code Mode 与 Agent

```bash
devshell code --dts
devshell code --dts file
devshell code -i demo-local -w /absolute/path/to/project 'await devshell.file.glob({patterns:["./src/**/*.rs"]})'
```

脚本在 Control 的 QuickJS-NG runtime 中执行，工具方法仍走原有执行边界。通过 `devshell.help()` 或 `--dts` 获取实际对象声明；MCP 模型通过 `code_eval` 使用受 Context 约束的对象。详见 [Code Mode](docs/tools/code.md)。

安装 Agent Extension 后可管理 Pi Provider。在目标工作目录执行 `pi`，即可通过 DevShell 的 Pi adapter 使用其工具（默认启用 Code Mode 与跨机路由，按需用 `DEVSHELL_AGENT_CODE_MODE=0` 关闭）。详见 [Agent 接入](docs/getting-started/agent.md) 和 [Agent 安装](docs/getting-started/installation.md#安装-agent-extension)。

Browser Use 与 Computer Use 均需独立安装 Extension 与目标 Worker 对应的平台 runtime，不会随核心安装自动启用。详见 [Browser Use](docs/tools/browser.md) 和 [Computer Use](docs/tools/computer.md)。

## 公网与 OAuth

公网 endpoint 应使用 HTTPS 和认证。常见拓扑是 Control 仅监听 loopback，由 Nginx、FRP 或 Cloudflare Tunnel 提供公网 HTTPS：

```toml
# ~/.devshell/control/config.toml
[mcp]
enabled = true
listenHost = "127.0.0.1"
listenPort = 17890
publicBaseUrl = "https://devshell.example.com"
```

instance 再独立选择 `auth = "oauth2"`。fresh `devshell init` 默认生成 token，用于浏览器授权页的 registration / authorization 审批；只有配置 `approval = "tui"` 才需走 TUI/CLI 审批。当前使用 CIMD，不开放公共 DCR；已有预注册客户端及其 refresh/revoke 状态继续保留。

参见 [OAuth 与公网暴露](docs/operations/oauth.md) 和 [ChatGPT 公网隧道](docs/operations/chatgpt-tunnels.md)。

## 文档

- [文档索引](docs/README.md)
- [系统架构](docs/concepts/architecture.md)
- [MCP](docs/concepts/mcp.md)
- [Context](docs/concepts/context.md)
- [Workspace](docs/concepts/workspace.md)
- [Control 管理面](docs/operations/control-plane.md)
- [配置与运行目录](docs/operations/configuration.md)
- [安全、审批与 Secret 扫描](docs/operations/security.md)
- [Process 与终端工具](docs/tools/process.md)
- [文件工具](docs/tools/file.md)
- [Code Mode](docs/tools/code.md)
- [Agent 接入](docs/getting-started/agent.md)
- [Browser Use](docs/tools/browser.md)
- [Computer Use](docs/tools/computer.md)
- [1.1.0 版本说明](docs/releases/v1.1.0.md)
- [Agent Skills](docs/tools/skills.md)
- [验收与发布门禁](docs/development/acceptance.md)
