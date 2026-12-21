# portable-devshell 文档中心

面向 `1.4.0` 运行模型整理的使用指南与参考文档。已发布版本与二进制资产以 GitHub Release 为准。

## 1. 快速上手

- [安装与升级](getting-started/installation.md)：Release 一键安装、源码安装、版本升级与卸载。
- [快速开始](getting-started/quickstart.md)：`devshell init` 预设、首次启动自检、打开 TUI 与验证 Worker。
- [客户端接入](getting-started/clients.md)：Claude Code、Cursor、Codex、Gemini Web、ChatGPT 与 agy 的复制即用配置。
- [Agent 接入](getting-started/agent.md)：Pi 1.9.0 原生工具投影、内置 MD3 `pi-web`、Code Mode 与通用 MCP Shim。

## 2. 核心工具与扩展

- [文件工具](tools/file.md)：文本/代码阅读、多模态读取（图片 / PDF / `.ipynb`）、搜索与有序补丁编辑（`file_read` / `file_edit` / `file_glob` / `file_grep`）。
- [进程与终端工具](tools/process.md)：自研 Pipe / PTY 托管、持久终端、人机接管与 durable Wait。
- [Code Mode](tools/code.md)：基于 QuickJS-NG 的 `devshell code` / `code_eval` 程序化组合调用。
- [Browser Use](tools/browser.md)：真实 Chrome/Edge 与无头 Chromium 控制、Screencast 与 WebUI 人机接管。
- [Computer Use](tools/computer.md)：跨平台图形桌面操作（Linux X11 / Wayland 含 niri、macOS ScreenCaptureKit、Windows），无障碍优先 + 截屏回退。
- [Web Research](tools/web.md)：Worker 侧网络抓取、SSRF 防护、搜索降级链、HTML/PDF/arXiv 解析与目录型 Artifact 落盘。
- [Artifact](tools/artifacts.md)：文件/目录级只读 Artifact、图片查看、分享与跨实例传输。
- [Agent Skills](tools/skills.md)：分层 Skills 目录、同步与按需加载。
- [运行时 Debug Patch](tools/debug.md)：本地 owner-only、可回滚的运行时调试补丁。

## 3. 安全、运维与排障

- [故障排查 (`devshell doctor`)](operations/troubleshooting.md)：离线/在线分层诊断与高频问题一步定位。
- [安全、审批与 OS 沙箱](operations/security.md)：Tool Approval、Workspace 边界、跨机 ACL、Secret Vault 与内置进程沙箱（Landlock / Seatbelt）。
- [Control 管理面](operations/control-plane.md)：CLI / TUI / WebUI、overview、watch、审计与实例管理。
- [配置与运行目录](operations/configuration.md)：`config.toml`、`instances/*.toml`、运行目录与 Worker 目标。
- [OAuth 与公网暴露](operations/oauth.md)：OAuth2（CIMD）、审批码与反向代理要求。
- [公网隧道示例](operations/chatgpt-tunnels.md)：Cloudflare Tunnel / Nginx / FRP 配置示例。
- [Reverse Worker](operations/reverse-connections.md)：多设备邀请、入口迁移、原生用户服务、单端口 TLS 复用、局域网直连升级与重连。
- [Android 客户端](operations/android.md)：分架构 APK、二维码配对、原生终端接管、轻量 Android Worker 与本地 Arch Linux（Root 容器 / 无 Root PRoot）。
- [Windows 平台说明](operations/windows.md)：Windows 客户端/Worker 能力及 WSL2 沙箱说明。

## 4. 核心概念

- [系统架构](concepts/architecture.md)：Control、Core、Worker、Provider 与扩展边界。
- [Object-Capability 与空间投影](concepts/object-capability.md)：统一对象树、`EffectiveSpace` 隔离、无信息泄漏、`RevocationLease` 与 `install = trust`。
- [分层安全与信任模型](concepts/security-model.md)：四层纵深防护、Secret 隔离以及 Worker 工具与扩展对象的调用分流。
- [进程托管、终端与长任务模型](concepts/process-and-runtime.md)：自研 Process Host、Pipe/PTY 统一四原语、`cursor` 续读、180 秒 Durable Wait 与人机接管。
- [网络拓扑、Provider 与传输协议](concepts/network-and-transport.md)：五种 Provider、Protobuf Envelope、统一 `[network]`、Reverse 直连与 WebRTC 穿透。
- [MCP 协议与路由](concepts/mcp.md)：Endpoint 模式、工具目录、认证与长调用 SSE keepalive。
- [Context](concepts/context.md)：上下文绑定、跨实例附着（`environ_remote`）与生命周期。
- [Workspace](concepts/workspace.md)：MCP App、Goal、Agent Memory、Wait 与审批协作。
- [Extensions 扩展体系](concepts/extensions.md)：扩展安装与沙箱隔离、依赖 DAG、`capability.objects` 统一投影与 `objects` 跨扩展调用。

## 5. 贡献者与内部架构设计

维护者设计方案、通信协议规范、版本兼容策略与历史验收/发布记录已集中收口在：

- [开发与架构设计索引](development/README.md)
- [贡献指南](../CONTRIBUTING.md)
- [安全策略](../SECURITY.md)
