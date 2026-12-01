---
name: devshell-computer
description: Observe and operate the graphical desktop (Linux X11 and Wayland/niri) on a DevShell instance using Accessibility First (AT-SPI) with Screenshot Fallback. Use when interacting with native desktop applications, window focus, or cross-app GUI workflows.
metadata:
  devshell-extension: computer
---

# DevShell Computer Use Workflow

Operate the graphical desktop on the bound DevShell instance with **Accessibility First, Screenshot Fallback**.

- **In Code Mode (`code_eval` / `devshell code`)**: use the injected `devshell.computer` object (or a scoped window/display handle via `const win = devshell.computer({ windowId })`) rather than shelling out to `devshell computer ...`.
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
- **Outside Code Mode (CLI via `bash_run`)**:
  - Single-step commands: `devshell computer windows`, `devshell computer observe`, `devshell computer act <ref> click --revision <n>`, `devshell computer screenshot`.
  - Multi-step JS orchestration: `devshell computer run '<js>'` (injects the same `computer` object, `console`, and `sleep`).

## Core Rules

1. **Always prefer `observe()` over `screenshot()`**: read AT-SPI semantic roles/names/refs first; fall back to `screenshot()` only for custom-rendered canvases or missing accessibility trees.
2. **Pass `expectedRevision` on writes**: every `observe()` returns a `revision`. Passing `expectedRevision` ensures stale clicks are rejected cleanly if the user took over or focus changed.
3. **Respect human takeover**: if a write returns `computer.human_takeover`, stop clicking/typing and wait for the user to hand control back (read-only `status()` / `observe()` remain available).
4. **Use Browser Use for web pages**: keep browser automation on `devshell.browser` / `devshell browser`.
