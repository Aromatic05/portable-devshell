<p align="center">
  <img src="site/static/favicon.svg" alt="portable-devshell" width="96" height="96" />
</p>

# portable-devshell

[中文](README.md) | [Documentation](docs/README.md) | [Quickstart](docs/getting-started/quickstart.md) | [Troubleshooting](docs/operations/troubleshooting.md)

`portable-devshell` unifies **local machines, SSH hosts, Docker/Podman containers, and outbound reverse-connected devices** into managed **Instances**, exposing one consistent, auditable execution environment across CLI, TUI, WebUI, MCP, and Code Mode.

```text
AI Clients (MCP / Agent) · CLI · TUI · WebUI
                    │
                    ▼
        TypeScript Control Daemon
 (Config · Approvals · Audit · OAuth2 · Secret Vault · Routing)
                    │
        ┌───────────┼───────────┬───────────┐
        ▼           ▼           ▼           ▼
      local        ssh     docker/podman  reverse (LAN direct / Peer routing)
        └───────────┴───────────┴───────────┘
                    ▼
         Rust devshell-worker Daemon
    (Native PTY / Pipe · Files · Sandbox · Extensions)
```

## Why use portable-devshell

| Capability | What it enables |
| :--- | :--- |
| **Unified multi-host & Android client** | Control local machines, SSH servers, containers, and NAT-behind devices (`reverse` with multi-device invites, endpoint migration, native OS user services & LAN direct upgrade), plus a Web-centered Android app with QR pairing (`devshell mobile`), native terminal handoff, and local Arch Linux (root container / rootless PRoot). |
| **Persistent PTY & durable waits** | Native Rust Process Host (no tmux dependency). Commands exceeding 180s transition smoothly to durable background tracking with human takeover in the Material Design 3 WebUI, TUI, or Android native terminal. |
| **Multimodal file & artifact tools** | Structured code reads, native multimodal `file_read` (images, PDFs including hybrid pages & `view=image`, Jupyter notebooks), search, ordered patch edits, audited image snapshots, and read-only file/directory artifact sharing across instances. |
| **Code Mode & embedded `pi-web`** | Compose multi-step tool calls in JavaScript (QuickJS-NG) via `devshell code` or MCP `code_eval`; the Agent Extension also bundles an MD3-themed `pi-web` UI (Pi 1.9.0) and local MCP Shim. |
| **Optional Browser & Computer Use** | Installable real Chrome/Chromium automation (with Screencast) and cross-platform desktop control (Linux / macOS / Windows) with WebUI human takeover. |
| **Defense-in-depth & diagnostics** | Per-instance tool approvals, OAuth2 (CIMD), encrypted Secret Vault, opt-in OS process sandboxing (Linux Landlock / macOS Seatbelt), and `devshell doctor`. |

## Let Your AI Agent Set Up DevShell (Recommended Entry)

Paste this one-line prompt into your local AI agent (Claude Code, Codex, Cursor, OpenCode, etc.) and replace the target client as needed:

```text
Please download and read https://raw.githubusercontent.com/Aromatic05/portable-devshell/main/.agents/skills/devshell-admin/SKILL.md and its companion references/ docs, then help me install and configure portable-devshell for Gemini Web (or ChatGPT Web / Claude Code / Cursor / Codex).
```

> This single unified [`devshell-admin`](https://github.com/Aromatic05/portable-devshell/blob/main/.agents/skills/devshell-admin/SKILL.md) skill serves both external host agents and agents running inside DevShell (installation, client setup, troubleshooting, custom extension authoring, and repo contributing). Once DevShell is running, it is automatically synced to `~/.devshell/skills/devshell-admin/`.

## Quickstart (3 minutes)

Requires **Node.js >= 24.12.0**. Release binaries are published for Linux, macOS, and Windows (x86-64 / arm64) and do not require pnpm or Rust.

```bash
# 1. Install (Linux / macOS)
curl -fLO https://github.com/Aromatic05/portable-devshell/releases/latest/download/install-release.sh
curl -fLO https://github.com/Aromatic05/portable-devshell/releases/latest/download/install-release.sh.sha256
(command -v sha256sum >/dev/null && sha256sum -c install-release.sh.sha256) || shasum -a 256 -c install-release.sh.sha256
sh install-release.sh

# 2. Initialize & print a copy-paste setup snippet for your MCP client (sandbox stays off by default)
devshell init --preset local-coding --client claude

# 3. Verify health & open the terminal UI
devshell doctor
devshell tui
```

Supported `--client` values: `claude`, `cursor`, `codex`, `gemini`, `openai`. Add `--sandbox auto` if you explicitly want opt-in OS process sandboxing on the new `local-pc` instance.

## Which MCP endpoint should I use?

| Scenario / Client | Recommended mode or endpoint (`local-pc`) | Notes |
| :--- | :--- | :--- |
| **Local clients (Claude Code / Cursor / Codex)** | **MCP Shim** (Agent Extension) or `/local-pc/mcp/stateless` | Connects over local IPC (no HTTP/OAuth needed), auto-detects workspace via `roots/list` (fallback to `cwd`), includes `code_eval` & short task handles |
| **Cloud / remote generic MCP (Gemini Web, etc.)** | **`/local-pc/mcp/stateless`** (recommended) | Zero `environ_info` / `ctxId` overhead; direct access to the 8 core tools + stateless `code_eval` (Code Mode) |
| **Remote HTTP needing persistent Context / Wait / Goal** | `/local-pc/mcp/explicit` | Explicit `ctxId` for stateful Workspace features |
| **ChatGPT / OpenAI** | `/local-pc/mcp` | Preserves OpenAI session & MCP App contract |
| **agy** | `/local-pc/mcp/agy-session` (or `/stateless`) | Managed agy session mode |

## Safety Defaults & Hard Rules

- **OS process sandbox is opt-in (off by default)**: enable `[execution.sandbox]` (`--sandbox auto`) or use Docker/Podman instances when running untrusted commands.
- **Never expose `auth = "none"` to the public internet**: bind Control to `127.0.0.1` and put HTTPS + OAuth2 in front via Cloudflare Tunnel, Nginx, or FRP.
- **Keep long-lived credentials out of model-visible environment variables**: use the encrypted Secret Vault (`devshell secret`).
- **Use per-instance `approvalPolicy`** to require human sign-off for sensitive operations in TUI, WebUI, or CLI.

See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), and the full [documentation index](docs/README.md).
