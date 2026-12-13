# Troubleshooting & Symptom → Command Matrix

Start with `devshell doctor` (works offline even when Control is stopped or config is broken). Use `devshell --output json doctor` for machine-readable output.

| Symptom | First Commands to Run | Typical Cause & Fix |
| --- | --- | --- |
| `devshell` not found | `ls -l ~/.local/bin/devshell` | Add `export PATH="$HOME/.local/bin:$PATH"` to shell profile, or run the release installer ([install.md](install.md)). |
| `CLI command <id> is unavailable.` | `devshell extension list --json` / `devshell extension inspect <id>` | Extension is not installed, disabled, or failed activation. Install/enable it (`devshell extension enable <id>`). Note: inside `bash_run`, only model commands are exposed by the shim. |
| `[WARN] devshell-worker X differs from CLI Y` | `devshell doctor --section host` | Worker binary drifted from Control/CLI. Run `devshell update` (release) or `pnpm build:worker` / `pnpm install:local` (source). |
| `host.node_version` fails | `node -v` | Upgrade to Node.js >= 24.12.0. |
| `host.orphan_tmp` warning | `devshell doctor --fix` | Safely removes stale `devshell-worker-*` temp dirs owned by current user with no live sockets (>60s old). |
| `Web runtime bundle is not installed.` | `devshell web doctor` / `devshell web runtime list` | Install from product dir (`devshell extension install <product-dir>`) or bind runtime (`devshell web runtime install <dir>`). |
| `web fetch` returns empty JS shell (`needsBrowser: true`) | `devshell web doctor` | Install & enable `browser` extension for automatic `browser.render-extract@1` fallback, or inspect `browserFallback` in `web doctor`. |
| `Multiple instances available (...)` | `devshell instance list` | Pass `--instance <name>` (anywhere in argv) or export `DEVSHELL_INSTANCE=<name>`. |
| Computer Use fails on desktop | `devshell computer doctor` | Linux: verify active X11/Wayland session (`DISPLAY` / `WAYLAND_DISPLAY`) & AT-SPI2; macOS: grant Accessibility + Screen Recording to host terminal; Windows: must run in interactive desktop session (not Session 0). |
| Extension stuck in `failed` | `devshell extension inspect <id>` | Check missing required `extensionDependencies`, semver host mismatch, or activation error; fix dependency and run `devshell extension reload <id>`. |
| Extension `disable` rejected | `devshell extension inspect <id>` | Another enabled extension strongly depends on it; use `devshell extension disable <id> --cascade`. |
| MCP client gets 401 / unauthorized | `devshell doctor --section control,network` / `devshell oauth list` | Confirm full instance path (e.g. `/local-pc/mcp/stateless`) and approve pending OAuth requests via approval token or `devshell oauth`. |
| Sandbox fails to start | `devshell doctor --section sandbox` | Linux requires Landlock kernel support (TCP network restriction needs kernel 6.7+ / ABI v4+); Windows native has no built-in OS sandbox (use WSL2 or disable `[execution.sandbox]`). |
| Reverse Worker slow / stuck on relay | `devshell instance status <name>` | Check `direct` vs `relay`; ensure `[network] mode = "unified"` and firewall allows configured UDP/TCP ports. |
| `install-release.sh` or `devshell update` refused | Check `env \| grep DEVSHELL_` | Self-upgrade guard triggered inside a DevShell ToolCall context. Run the upgrade from an independent host terminal or SSH session. |

## Inspecting Logs

```bash
devshell logs                          # Control daemon logs
devshell instance logs <name>          # Worker logs for an instance
devshell instance logs <name> -f       # Follow live logs
```
