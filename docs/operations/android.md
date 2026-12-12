# Android 客户端与本地 Arch 运行环境

`portable-devshell` 在 v1.3.0 新增 Web-centered Android 客户端，支持通过二维码快速配对远端 Control、在移动端操作完整 Material Design 3 WebUI、无缝切换原生终端，并在设备本地运行轻量 Android Worker 与 Arch Linux 运行环境。

## 系统要求与 APK 选型

- **最低系统版本**：Android 9（API 28）及以上。应用使用 `targetSdk = 28`，以允许无 Root PRoot 运行环境在应用数据目录内执行解包后的 Arch Linux ELF 可执行文件而不触发 Android 10+ W^X SELinux 拒绝。
- **架构拆分**：GitHub Release 按 ABI 分别发布两个精简 APK（每个 APK 仅携带对应架构的原生程序与资源，满足 Android 16KB ELF 页对齐要求）：
  - `portable-devshell-android-arm64.apk`：ARM64 手机和平板（`arm64-v8a`）
  - `portable-devshell-android-x64.apk`：x86_64 设备或模拟器（`x86_64`）
- 每个 APK 均附带同名 `.sha256` 校验文件，手动安装前建议先核对 SHA-256。

### 应用内更新

Android 客户端内置签名 APK 更新器：

- 更新时只下载与当前安装架构一致的签名 APK，并强制校验配套 SHA-256 摘要，校验不通过会中止安装。
- 如果设备上安装的是更早期的通用 APK，请先手动安装对应架构的拆分 APK；旧版更新器无法识别拆分后的资产名称。

## 二维码配对

在已运行 Control 且启用了 `[web]` 的主机上，可以通过以下两种入口生成配对二维码：

1. **CLI**：执行 `devshell mobile`，终端会输出二维码、目标 Web URL、认证模式与 `Pair URI`。
2. **WebUI**：打开 WebUI 中的 **Device** 页或 **MobilePairCard** 查看配对二维码。

配对机制特点：

- **自动地址发现**：Control 会按公网（`public`）→ 局域网（`lan`）→ 本机回环（`local`，适用于 `adb reverse`）自动选择最合适的入口地址。
- **认证模式兼容**：支持 Web `none`、`token` 和 `oauth2` 模式；在 `oauth2` 模式下会自动签发一次性配对码，在移动端扫码核销即可完成会话接入。
- **安全边界**：
  - 拒绝在公网入口使用明文 HTTP 认证；公网远程访问请配合 HTTPS 反向代理或隧道（见 [公网隧道示例](chatgpt-tunnels.md)）。
  - 通过外部深链触发配对时，应用会先弹出确认提示，不会静默替换已有连接。
  - WebView 严格隔离 JS Bridge 的 origin 与 frame 边界，同时允许 OAuth2 IdP 跳转完成登录授权。

## 内嵌 Web、原生终端与设备页

- **内嵌 WebUI**：配对成功后直接承载 Control 的 Material Design 3 WebUI，并针对手机窄屏做了顶部栏与布局适配。
- **原生终端接管**：通过 Android Shell Bridge，在 WebUI 中打开终端会话时可直接转入 Android 原生终端，支持流式 UTF-8 桥接、有界队列、按 `terminalId` 重新附着以及页面重载恢复。
- **Device 页面**：统一展示当前配对连接、本地轻量 Android Worker 以及本地 Arch Linux 运行环境状态。

## 本地 Worker 与 Arch Linux 运行环境

Android 客户端支持两种本地执行形态：

### 1. 轻量 Android Worker

- 随 APK 内置对应架构的 `devshell-worker`（`android-arm64` / `android-x64`），可通过 Reverse 方式注册到远端 Control。
- 每个设备使用独立的默认实例名，避免多台手机注册冲突。
- 原生 Android APK 内置的 Worker **禁用可写目录自更新**；Worker 随 APK 版本一并升级。

### 2. 本地 Arch Linux 运行环境（Root 原生容器 / 无 Root PRoot）

应用支持在手机本地拉取并运行 Arch Linux rootfs（通过 HTTPS 预设下载并强制校验 SHA-256，替换 rootfs 采用事务式暂存与覆盖确认）：

| 模式 | 适用设备 | 运行方式与安全边界 |
| :--- | :--- | :--- |
| **原生容器（`android-container`）** | 已 Root 设备 | 使用 Linux namespace 隔离与只读 `sysfs` 挂载；文件写入与解包受 `openat`/`O_NOFOLLOW` 和路径校验约束，停止时校验 `mnt_ns` / `start_time` / `pidfd`。 |
| **PRoot 后端** | 无 Root 设备 | 无需 Root 权限即可在用户态运行 Arch Linux 与其中的 `devshell-worker` / 本地终端。**PRoot 不是安全沙箱**，不能作为对抗恶意代码的隔离边界。 |

生命周期注意：

- Root 原生容器的 rootfs 和 Worker 注册信息独立于 APK。重装后打开 Arch 页，应用会在运行中的容器内发现已有注册；容器已停止时，在下次启动后发现。只有一个默认受管实例时自动接管，多个候选或未选定的自定义实例需要按名称和 Control 地址选择。选择不会停止其他实例，也不会更改原注册。
- 打开或刷新 Arch 页时，应用校验 APK 内置的 Linux Worker 和正在运行的受管 Worker。构建相同时保留进程，更新时只重启选中的 Worker，保留容器、注册凭据和 Process Host；手动停止的 Worker 不因刷新而启动。离线启动只等待本地就绪，Control 连接在后台恢复。发现或更新失败时请查看 Arch 页错误，不要重复注册。
- 在 PRoot 模式下，应用统一接管其中的 PRoot Worker 与本地终端生命周期；**停止或重置 PRoot 运行环境会同时结束其中的 Worker 与本地终端**。
- Android 容器内运行的 Worker 同样禁用远端自更新，避免破坏受管容器资产。

## 常见问题

- **扫码后提示仅本机可用（`local`）**：说明 Control 尚未配置公网 `web.publicBaseUrl` 或局域网监听地址；可启用 Access 隧道（Cloudflare Tunnel / FRP）或配置 `[web].publicBaseUrl` 后重试 `devshell mobile`。
- **Arch Worker 缺失或未就绪**：先在 Android 应用的 Device 页确认 Arch Linux rootfs 已完成安装，且对应 Worker 已启动并完成注册。
- **弱网或跨网段直连失败**：检查 Control 侧 [配置与运行目录](configuration.md#统一网络与-webrtc-配置) 中的 `[network]` WebRTC UDP 端口范围与 `iceCandidates` 配置，并在 WebUI 连接诊断弹窗查看链路探测状态。
