# Computer Use

Computer Extension（`extensions/computer`）为 `portable-devshell` 提供独立的跨平台图形桌面操作能力，遵循 **Accessibility First，Screenshot Fallback** 原则。它不新增独立 HTTP API Server 或 VNC 服务，通过现有 Control RPC/Stream 与 Worker 通信。

当前支持目标：

- **Linux X11 & Wayland**（含 niri、Hyprland、Sway、GNOME、KWin、COSMIC）：AT-SPI2 + `computer-use-linux` + 原生 X11/Wayland 回退。
- **macOS（Apple Silicon & Intel）**：原生 `AXUIElement` 语义树 + `CoreGraphics`（`CGWindowList` / `CGEvent`）+ `ScreenCaptureKit` GPU 持久推流（不可用时自动回退 `screencapture`）。
- **Windows（x64 & ARM64）**：原生 UI Automation（`IUIAutomation` COM）+ Win32/DWM（`PerMonitorV2` DPI 感知、`SendInput`、原生剪贴板）+ GDI `BitBlt` 截屏与推流。

## 安装与分发边界

Computer Extension 与平台 runtime 独立分发，不随 Core App 自动启用；预编译的 6 平台 runtime 压缩包（`portable-devshell-computer-runtime-<target>.tar.gz`）随 GitHub Release 附带发布，也可从源码自行构建。

从源码构建并准备目标平台 runtime：

```bash
pnpm --filter @portable-devshell/computer-extension build
pnpm --filter @portable-devshell/computer-extension prepare-runtime ./dist/runtime
```

在 Control 主机安装 Extension 并部署 runtime（若产品目录同时包含 `extension/` 与 `runtime/`，一步 `devshell extension install <product-dir>` 会自动将匹配 runtime 装到默认/本机实例；也可省略 `<instance>` 使用默认实例）：

```bash
devshell extension install ./extensions/computer/dist
devshell computer runtime install ./extensions/computer/dist/runtime
```

安装并启用后，`computer` 会自动对模型开放（无需配置 `[extensions].model`），同架构的其他实例首次调用时也会从 Control 已缓存的 runtime 自动按需投影。Computer Extension 同时通过 `skill.entries` 注册内置 Skill `devshell-computer`，同步至 Control 主机的 `~/.devshell/skills/devshell-computer/`。

## Code Mode：`devshell.computer`

在 `code_eval` 或 `devshell code` 中，Computer Extension 通过 `code.objects` 注入原生对象 `devshell.computer`（`scopeLevel: "instance"`、`requiresWorkspace: false`、`callable: true`），支持动态 `devshell.*` island Lark CFG：

```js
const wins = await devshell.computer.windows();
const target = wins.find((w) => w.title.includes("Settings"));
const win = devshell.computer({ windowId: target.id });
const snap = await win.observe({ maxDepth: 6 });
const btn = snap.nodes.find((n) => n.role === "push-button" && n.name === "Apply");
if (btn) {
  await win.act({ ref: btn.ref, action: "click", expectedRevision: snap.revision });
} else {
  await win.screenshot({ out: "./desktop-fallback.png" });
}
```

使用 `devshell.computer({ windowId })` 或显示器作用域 handle 可将观测与操作限定在目标窗口或显示器。

## CLI 与非 Code Mode 编排

Native CLI 与模型命令提供单步子命令和受限 QuickJS 脚本入口：

```bash
devshell computer doctor
devshell computer displays
devshell computer windows
devshell computer observe
devshell computer act <ref> click --revision <n>
devshell computer screenshot
devshell computer status
devshell computer takeover
devshell computer release
devshell computer close
devshell computer runtime list
```

在 macOS 上运行时，需在 **系统设置 → 隐私与安全性** 中为启动 Worker 的宿主进程（例如终端或 `sshd-keygen-wrapper`）开启 **辅助功能（Accessibility）** 与 **录屏与系统录音（Screen Recording）** 权限，可通过 `devshell computer doctor` 自检就绪状态。

在 Windows 上运行时，Worker 需运行在**交互式桌面会话**中（Session 0 服务会话会被 `doctor` 拦截并提示）；若需操作管理员权限窗口，受 UIPI 限制需以管理员权限启动 Worker。

在非 Code Mode 场景下，可通过 `devshell computer run '<js>'` 在受限 QuickJS 环境中执行单轮多步编排（注入同名 `computer` 对象、`console` 与 `sleep`）。

## WebUI 与人机接管

WebUI 提供低延迟 Screencast Canvas 视图（自动按目标 OS 切换 Linux / macOS 快捷键栏），复用现有 `control.routes` 与 `control.streams`，支持：

- **控制权仲裁**：`shared`、`human`（人工接管）与 `agent` 三种模式。人工接管期间模型写操作返回 `computer.human_takeover`，只读 `status()` / `observe()` 仍可用；用户释放控制权后模型可继续操作。
- **真实输入事件**：WebUI 的移动、按下、释放与键盘物理按键保持独立语义，支持悬停、拖拽与组合键；事件按序发送，失焦、断开或切换至 Agent Focus 时释放已按下的输入。X11 使用现有 XTEST 路由，Wayland 指针依赖可用的绝对指针设备或 RemoteDesktop portal，键盘依赖 portal、ydotool 或可用的 uinput。无法提供相应原始输入的后端会返回错误而不是报告虚假成功。更新 Computer Extension 后需同步更新 Worker runtime。
- **控制权边界**：已发往 Helper 的写入若被取消或超时，结果尚未确认时拒绝新的写入及控制权切换，直到收到 Helper 回执或关闭该 Computer session。取消不代表已执行动作被撤销。
- **一致性校验**：每次 `observe()` 返回递增 `revision`；写操作携带 `expectedRevision`，避免窗口焦点变化或人工介入后误点过时元素。

## 使用建议

- 优先调用 `observe()` 读取 AT-SPI2 语义树与元素 `ref`，仅在自绘 Canvas 或无障碍树缺失时回退到 `screenshot()`。
- 网页自动化仍优先使用 [Browser Use](browser.md)（`devshell.browser` / `devshell browser`）；Computer Use 面向原生桌面应用、窗口焦点与跨应用 GUI 工作流。
- 详细架构与协议设计见 [Computer Use 设计方案](../development/computer-use-design.md) 与 [Computer Extension README](../../extensions/computer/README.md)。
