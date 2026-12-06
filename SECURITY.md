# 安全策略（Security Policy）

`portable-devshell` 旨在为 AI 客户端与开发者提供受控的真实执行环境（Shell、文件、跨机路由、可选浏览器与桌面操作）。请在使用和部署时遵循以下信任边界与安全实践。

## 信任边界与默认防护

- **分层边界**：权限控制由 OS 用户/Control Socket 权限、Provider 身份、MCP/Web 认证（OAuth2/CIMD）、Workspace 路径边界、跨机 ACL（`security.remote`）、Tool Approval 审批策略、Secret Vault 与可选 OS 进程沙箱共同构成。
- **OS 进程沙箱默认关闭（Opt-in）**：默认不强制开启 Landlock / Seatbelt，以免阻断常规开发工具链；如需运行不可信代码或收紧进程边界，请在实例配置中显式启用 `[execution.sandbox]`（Linux Landlock / macOS Seatbelt）或使用 Docker/Podman 容器实例。
- **已知平台限制**：Linux Landlock ABI v4+ 的 `restrictNetwork` 仅限制出站/入站 TCP，不限制 UDP（DNS / QUIC）；原生 Windows 暂不提供内置 OS 进程沙箱（建议在 WSL2 中运行 Linux Worker）。

## 部署红线

1. 切勿在公网环境中将 MCP `auth` 设为 `none`。
2. 公网暴露必须经过 HTTPS（如 Cloudflare Tunnel、Nginx 或 FRP），并保持 Control 监听 `127.0.0.1`。
3. 不要把长期 API Key、SSH 私钥或云凭据直接写入模型可见的环境变量；请使用 Secret Vault（`devshell secret`）或按 Context 作用域注入。
4. 对生产主机或高风险目录建议启用 `approvalPolicy` 人工审批。

详细安全配置见 [docs/operations/security.md](docs/operations/security.md)。

## 漏洞上报

如果你发现安全漏洞（例如路径穿越、权限绕过、跨实例 ACL 泄漏、认证缺陷或沙箱逃逸）：

- **请勿在公开 Issue 中直接披露可利用细节**；
- 请通过 GitHub 仓库的 **Security Advisories（Private vulnerability reporting）** 私密提交，或直接联系维护者；
- 上报时请尽量附上受影响版本、最小复现步骤与预期安全边界说明。
