# Vendored Dependency: `agent-sh/computer-use-linux`

- Upstream repository: https://github.com/agent-sh/computer-use-linux
- Pinned commit: `6874ee8774c54a3a35024d15b346de25f997459c` (crate version `0.7.66`)
- License: MIT (see `vendor/computer-use-linux/LICENSE`)

## Local Modifications

1. `vendor/computer-use-linux/src/lib.rs`: added a small `pub mod bridge` exposing `LinuxBackend::dispatch(tool, args)` and `LinuxBackend::shutdown()` over the crate's existing `ComputerUseLinux::dispatch_internal_tool`, so `devshell-computer-helper` can drive AT-SPI, multi-compositor windowing (X11, niri, Hyprland, Sway, GNOME, KWin, COSMIC), input synthesis, and screenshots in-process over DevShell's length-prefixed binary wire protocol without running a standalone HTTP or MCP server.
2. `vendor/computer-use-linux/src/diagnostics.rs`: when `preserve_native_x11` is active, also skip hydrating Wayland compositor socket variables (`NIRI_SOCKET`, `HYPRLAND_INSTANCE_SIGNATURE`, `UMBRIEL_SOCKET`) alongside `WAYLAND_DISPLAY`, and prioritize `x11` in `screenshot_backends` when `platform.x11_display.ok` is true.
3. `vendor/computer-use-linux/src/screenshot.rs`: try native X11 `GetImage` (`capture_with_x11`) before GNOME Shell / XDG Portal DBus routes when `is_native_x11_session()` is true, avoiding portal timeouts on headless or non-GNOME X11 servers.
4. `vendor/computer-use-linux/src/windowing/backends/niri.rs`: guard `niri_socket_path()` against `is_native_x11_session()` so a native X11 session is never hijacked by a host `niri` socket.
5. Trimmed upstream files unrelated to compiling the Rust library crate (`.github/`, `npm/`, `pi/`, `plugins/`, `examples/`, `scripts/`, `skills/`, `CHANGELOG.md`, etc.), retaining `Cargo.toml`, `LICENSE`, `README.md`, `src/`, `gnome-shell-extension/`, and `tests/fixtures/`.
