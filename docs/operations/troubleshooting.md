# 故障排查指南

遇到启动失败、MCP 连不上、沙箱报错或扩展异常时，第一步先运行分层诊断：

```bash
devshell doctor
```

`devshell doctor` 支持在 **Control 未启动或配置损坏时离线运行**，也支持按模块过滤或输出脱敏 JSON（适合提 Issue）：

```bash
devshell doctor --section host,config,sandbox
devshell doctor --instance local-pc
devshell --output json doctor
```

## 常见问题速查

### 1. Node.js 版本不足

- **现象**：启动 Control 或 `devshell doctor` 报 `host.node_version` 失败。
- **原因**：Extension Database Capability 依赖 Node.js 24.12.0+ 的 SQLite enforcement API。
- **解决**：升级到 **Node.js >= 24.12.0**（推荐使用 `nvm`、`fnm` 或官方二进制）。

### 2. 找不到 `devshell-worker` 或版本不匹配

- **现象**：`host.worker_binary` 报缺失或版本与 CLI 不一致。
- **解决**：
  - Release 安装：运行 `devshell update` 重新同步 CLI 与 Worker；
  - 源码开发：运行 `pnpm build:worker`，或通过 `DEVSHELL_WORKER_BIN` 指定二进制路径。

### 3. `config.toml` 或 `instances/*.toml` 校验失败

- **现象**：Control 无法启动，或 `config.disk_validation` 报告具体文件与字段错误（例如 `sandbox.content` 拼写错误）。
- **解决**：按 `doctor` 指出的路径修正对应 TOML 文件，再运行 `devshell doctor --section config` 复验；无需手改权限或临时文件。

### 4. `/tmp` 下残留旧的 `devshell-worker-*` 目录

- **现象**：`host.orphan_tmp` 提示存在无活跃 socket 的孤儿临时目录。
- **解决**：运行安全幂等清理：

```bash
devshell doctor --fix
```

`--fix` 仅清理属于当前用户、无活跃 `*.sock` 且超过 60 秒的孤儿目录，绝不会触碰运行中的实例或修改配置文件。

### 5. MCP 客户端连不上或提示未授权

- **检查 1（服务与监听）**：运行 `devshell doctor --section control,network`，确认 Control 在线、MCP 已启用且公网场景使用了 HTTPS。
- **检查 2（URL 路径）**：确认填的是带实例名的完整路径（如 `/local-pc/mcp/explicit`），而不是 Control 根地址。
- **检查 3（OAuth 待审批）**：运行 `devshell oauth list` 查看是否有挂起的 registration/authorization 请求，或使用 `devshell init` 输出的 approval token 在浏览器完成确认。

### 6. OS 进程沙箱报错或无法启动

- **Linux**：运行 `devshell doctor --section sandbox`（或 `devshell-worker probe-sandbox`）确认内核 Landlock ABI 版本。注意：Linux Landlock ABI v4+ 的 `restrictNetwork` 仅限制 **TCP**，不限制 UDP/DNS/QUIC。
- **macOS**：确认 `/usr/bin/sandbox-exec` 可用。
- **Windows**：原生 Windows 无内置 OS 进程沙箱，启用 `auto`/`landlock`/`seatbelt` 且 `failClosed = true` 时会拒绝启动；如需沙箱请改用 WSL2 + Linux Worker，或关闭 `[execution.sandbox]`（默认关闭）。

### 7. Reverse Worker 延迟高或回退到 Relay

- 运行 `devshell doctor --section instances` 或 `devshell instance status <name>` 查看当前链路是 `direct` 还是 `relay`。
- 若本应在局域网内直连却回退到中继，请确认 Control 已启用 `[network] mode = "unified"`、防火墙放行了对应端口，且证书 SPKI 指纹未被中间人代理替换。

### 8. 可选扩展（Browser / Computer Use / Web）启动失败

- 运行 `devshell doctor --section extensions` 查看哪个扩展处于 `failed` 状态，再执行 `devshell extension inspect <id>` 查看缺失依赖或 semver 不兼容原因。
- **Browser**：确认本机已安装 Chrome / Chromium / Edge 或已安装对应平台浏览器 runtime。
- **Computer Use**：Linux 确认处于活跃 X11 / Wayland 会话（`DISPLAY` 或 `WAYLAND_DISPLAY` 已设置）；macOS 确认已在“系统设置 → 隐私与安全性”中授予屏幕录制与辅助功能权限。
