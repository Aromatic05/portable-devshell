# DevShell Computer

An independent, cross-platform, provider-agnostic desktop operation extension for `portable-devshell`.
First-wave targets: **Linux X11** and **Linux Wayland (including niri, Hyprland, Sway, GNOME, KWin, and COSMIC)** using **Accessibility First (AT-SPI2), Screenshot Fallback**.

## Model & CLI Interfaces

- **Code Mode (`code.objects`)**: injected native `devshell.computer` object (`scopeLevel: "instance"`, `requiresWorkspace: false`, `callable: true`) with scoped window/display handles (`devshell.computer({ windowId })`) and dynamic `devshell.*` island Lark CFG support.
- **CLI (`devshell computer`)**:
  - Direct subcommands (`doctor`, `displays`, `windows`, `observe`, `act`, `click`, `type`, `key`, `screenshot`, `status`, `takeover`, `release`, `runtime install|list|use`).
  - Restricted QuickJS script entry for non-Code-Mode single-turn orchestration: `devshell computer run '<js>'`.
- **WebUI (`extensions/computer/web`)**: low-latency Screencast Canvas viewer over DevShell's existing `control.routes` and `control.streams` (no standalone HTTP API server or VNC server required), with `shared` / `human` (takeover) / `agent` control arbitration and `revision` / `expectedRevision` consistency checks.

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
