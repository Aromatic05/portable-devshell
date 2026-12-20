# DevShell Computer

An independent, cross-platform, provider-agnostic desktop operation extension for `portable-devshell`.
Supported desktop targets:
- **Linux X11 & Wayland** (including niri, Hyprland, Sway, GNOME, KWin, and COSMIC) via AT-SPI2 + `computer-use-linux` + X11/Wayland native fallbacks.
- **macOS (Apple Silicon & Intel)** via native `AXUIElement` + `CoreGraphics` (`CGWindowList` / `CGEvent`) + `screencapture` (with Retina-aware logical downscaling for `cast`).
- **Windows (x64 & ARM64)** via native UI Automation (`IUIAutomation` COM) + Win32/DWM (`EnumWindows`, `PerMonitorV2` DPI, `SendInput`, `CF_UNICODETEXT` clipboard) + GDI `BitBlt` (`screenshot` & `cast`).

## Model & CLI Interfaces

- **Code Mode (`capability.objects`)**: injected native `devshell.computer` object (`scopeLevel: "instance"`, `requiresWorkspace: false`, `callable: true`) with scoped window/display handles (`devshell.computer({ windowId })`) and dynamic `devshell.*` island Lark CFG support.
- **CLI (`devshell computer`)**:
  - Direct subcommands (`doctor`, `displays`, `windows`, `observe`, `act`, `click`, `type`, `key`, `screenshot`, `status`, `takeover`, `release`, `mode`, `close`, `runtime install|list|use`).
  - Restricted QuickJS script entry for non-Code-Mode single-turn orchestration: `devshell computer run '<js>'`.
- **WebUI (`extensions/computer/web`)**: low-latency Screencast Canvas viewer over DevShell's unified `capability.objects` RPC and streaming transport (no standalone HTTP API server or VNC server required), with `shared` / `human` (takeover) / `agent` control arbitration and `revision` / `expectedRevision` consistency checks.

## Build & Runtime Preparation

```bash
pnpm --filter @portable-devshell/computer-extension build
pnpm --filter @portable-devshell/computer-extension test
pnpm --filter @portable-devshell/computer-extension prepare-runtime ./dist/runtime
```

Install the extension and its platform runtime bundle on a target Worker:

```bash
devshell extension install ./extensions/computer/dist
devshell computer runtime install <instance> ./extensions/computer/dist/runtime
```
