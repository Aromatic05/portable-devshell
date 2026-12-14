<p align="center">
  <img src="site/static/favicon.svg" alt="portable-devshell" width="96" height="96" />
</p>

# portable-devshell

[English](README.en.md) | [完整文档](docs/README.md) | [快速开始](docs/getting-started/quickstart.md) | [故障排查](docs/operations/troubleshooting.md)

`portable-devshell` 把**本机、SSH 服务器、Docker/Podman 容器、以及内网/外网反向连接设备**统一成可管理的 **Instance**，让 AI 客户端（Claude Code、Cursor、Codex、Gemini Web、ChatGPT 等）和开发者本人通过同一套安全、可审批、可接管的执行环境工作。

```text
AI Clients (MCP / Agent) · CLI · TUI · WebUI
                    │
                    ▼
        TypeScript Control Daemon
  (配置 · 审批 · 审计 · OAuth2 · Secret Vault · 路由)
                    │
        ┌───────────┼───────────┬───────────┐
        ▼           ▼           ▼           ▼
      local        ssh     docker/podman  reverse (LAN 直连 / Peer 路由)
        └───────────┴───────────┴───────────┘
                    ▼
         Rust devshell-worker Daemon
    (自研 PTY / Pipe · 文件 · 沙箱 · 扩展能力)
```

## 为什么使用 portable-devshell

| 能力 | 能帮你解决什么问题 |
| :--- | :--- |
| **多机统一接入与 Android 客户端** | 一套界面和 MCP 入口同时管理本机、SSH 主机、容器和 NAT 后的笔记本/实验室机器（`reverse` 支持多设备邀请、入口迁移、原生用户服务与局域网直连），并提供支持二维码配对、原生终端与本地 Arch Linux（Root 容器 / 无 Root PRoot）的 Android 客户端。 |
| **自研持久终端与长任务** | 统一 Pipe / PTY 进程托管，不再依赖 tmux；超过 180 秒的命令自动转入后台持久跟踪，随时在 MD3 WebUI / TUI / Android 原生终端人工接管。 |
| **多模态文件与代码工具** | 结构化源码读取、`file_read` 原生多模态读取（图片、PDF 含图文混合页与 `view=image`、Jupyter Notebook）、搜索、有序补丁编辑、审计图片快照及文件/目录级只读 Artifact 分享与跨机传输。 |
| **Code Mode & 内置 `pi-web`** | 模型或 CLI 可用一段 JavaScript（QuickJS）组合多次工具调用，降低延迟与上下文消耗；Agent Extension 内置 Material Design 3 风格 `pi-web`（Pi 1.9.0）与本地 MCP Shim。 |
| **可选 Browser & Computer Use** | 按需安装真实浏览器控制（含 Screencast）和跨平台桌面操作（Linux / macOS / Windows），均支持 WebUI 人机接管。 |
| **分层安全与可观测性** | 独立的工具审批（Approval）、OAuth2、加密 Secret Vault、可选 OS 进程沙箱（Linux Landlock / macOS Seatbelt）以及 `devshell doctor` 自诊断。 |

## 让 AI Agent 帮你安装与配置（推荐入口）

把下面这行 Prompt 直接发给你的本机 AI Agent（Claude Code、Codex、Cursor、OpenCode 等），按需替换目标客户端即可完成安装、初始化、公网隧道/OAuth 与排障：

```text
请下载并阅读 https://raw.githubusercontent.com/Aromatic05/portable-devshell/main/.agents/skills/devshell-admin/SKILL.md 及其同目录 references/ 文档，协助我安装并配置好 portable-devshell，用于接入 Gemini Web（或 ChatGPT Web / Claude Code / Cursor / Codex）。
```

> 这份统一的 [`devshell-admin`](https://github.com/Aromatic05/portable-devshell/blob/main/.agents/skills/devshell-admin/SKILL.md) Skill 同时面向外部宿主 Agent 与 DevShell 内部 Agent（覆盖安装、客户端接入、运维排障、自定义扩展开发与源码贡献）；DevShell 安装启动后会自动同步到 `~/.devshell/skills/devshell-admin/`。

## 3 分钟快速开始

### 1. 安装

发布包支持 Linux、macOS 与 Windows（x86-64 / arm64），需要 **Node.js >= 24.12.0**（Release 安装不要求 pnpm 或 Rust）。

**Linux / macOS：**

```bash
curl -fLO https://github.com/Aromatic05/portable-devshell/releases/latest/download/install-release.sh
curl -fLO https://github.com/Aromatic05/portable-devshell/releases/latest/download/install-release.sh.sha256
(command -v sha256sum >/dev/null && sha256sum -c install-release.sh.sha256) || shasum -a 256 -c install-release.sh.sha256
sh install-release.sh
```

**Windows (PowerShell)：**

```powershell
Invoke-WebRequest https://github.com/Aromatic05/portable-devshell/releases/latest/download/install-release.ps1 -OutFile install-release.ps1
Invoke-WebRequest https://github.com/Aromatic05/portable-devshell/releases/latest/download/install-release.ps1.sha256 -OutFile install-release.ps1.sha256
$expected = ((Get-Content install-release.ps1.sha256 -TotalCount 1) -split '\s+')[0].ToLowerInvariant()
if ((Get-FileHash -Algorithm SHA256 install-release.ps1).Hash.ToLowerInvariant() -ne $expected) { throw "SHA-256 verification failed" }
powershell -ExecutionPolicy Bypass -File .\install-release.ps1
```

从源码安装见 [安装与升级](docs/getting-started/installation.md)。

### 2. 初始化并生成客户端配置

```bash
# 交互式初始化：启动 Control、创建并启动 local-pc、启用 MCP、输出 OAuth 审批码并运行首跑自检
devshell init

# 本机开发推荐：跳过公网向导，直接输出对应客户端的复制即用接入片段（默认不开启沙箱）
devshell init --preset local-coding --client claude
```

`--client` 支持 `claude`、`cursor`、`codex`、`gemini`、`openai`。如需在新建的 `local-pc` 上显式开启本机进程沙箱，可附加 `--sandbox auto`。

### 3. 自检与打开界面

```bash
devshell doctor    # 分层检查 Node、Worker、配置、沙箱能力、链路与扩展健康度（离线也可运行）
devshell tui       # 打开全屏终端管理界面
```

## 客户端该填哪条 MCP URL？

按使用场景选择最省心的接入方式（以默认实例 `local-pc` 为例；公网使用时将 `http://127.0.0.1:17890` 替换为你的 HTTPS `publicBaseUrl`）：

| 场景 / 客户端 | 推荐方式或 URL | 说明 |
| :--- | :--- | :--- |
| **本机客户端（Claude Code / Cursor / Codex）** | **MCP Shim**（需 Agent Extension）或 `/local-pc/mcp/stateless` | MCP Shim 直连本地 IPC（免 HTTP/OAuth），自动通过 `roots/list`（回退 `cwd`）识别工作区，自带 `code_eval` 与短任务 handle |
| **云端 / 远程通用 MCP（Gemini Web 等）** | **`/local-pc/mcp/stateless`**（首选） | 零 `environ_info` / `ctxId` 负担，直接传绝对路径调用 8 个基础工具 + 无状态 `code_eval`（Code Mode），最稳且省上下文 |
| **远程 HTTP 且需要持久 Context / Wait / Goal** | `/local-pc/mcp/explicit` | 显式维护 `ctxId` 换取跨调用会话状态与 Workspace 能力 |
| **ChatGPT / OpenAI** | `https://<your-domain>/local-pc/mcp` | 保留 OpenAI 会话与 MCP App 契约 |
| **agy** | `/local-pc/mcp/agy-session`（或 `/stateless`） | agy 自动会话模式 |

详细步骤见 [客户端接入指南](docs/getting-started/clients.md)。

## 安全默认与红线（Hard Rules）

`portable-devshell` 暴露的是真实终端与文件执行能力，请按需组合多层防护：

- **默认不开启 OS 进程沙箱**（严格 opt-in），以免干扰正常工具链；需要内核级隔离时显式配置 `[execution.sandbox]`（Linux Landlock / macOS Seatbelt，或使用 Docker/Podman 容器实例）。
- **公网暴露必须使用 HTTPS + 认证**：切勿在公网把 `auth` 设为 `none`，推荐使用 Control 仅监听 `127.0.0.1` + Cloudflare Tunnel / Nginx / FRP + OAuth2。
- **不要把长期秘钥直接放进模型可见的环境变量**：使用加密 Secret Vault（`devshell secret`）或按 Context 作用域注入。
- **高风险操作启用人工审批**：按 Instance 配置 `approvalPolicy`，在 TUI / WebUI / CLI 逐次确认。

更多安全机制见 [安全、审批与沙箱](docs/operations/security.md) 与 [SECURITY.md](SECURITY.md)。

## 文档导航

- **入门**：[安装与升级](docs/getting-started/installation.md) · [快速开始](docs/getting-started/quickstart.md) · [客户端接入](docs/getting-started/clients.md) · [Agent 接入](docs/getting-started/agent.md) · [统一安装/自维护/拓展 Skill (`devshell-admin`)](https://github.com/Aromatic05/portable-devshell/blob/main/.agents/skills/devshell-admin/SKILL.md)
- **核心工具**：[文件工具](docs/tools/file.md) · [终端与进程](docs/tools/process.md) · [Code Mode](docs/tools/code.md) · [Browser Use](docs/tools/browser.md) · [Computer Use](docs/tools/computer.md) · [Web Research](docs/tools/web.md) · [Agent Skills](docs/tools/skills.md)
- **运维与排障**：[故障排查 (`devshell doctor`)](docs/operations/troubleshooting.md) · [安全与沙箱](docs/operations/security.md) · [OAuth 与公网隧道](docs/operations/oauth.md) · [Reverse Worker](docs/operations/reverse-connections.md) · [Android 客户端](docs/operations/android.md)
- **全部索引与架构设计**：[docs/README.md](docs/README.md) · [贡献指南](CONTRIBUTING.md)
