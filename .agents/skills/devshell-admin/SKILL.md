---
name: devshell-admin
description: Install, initialize, configure AI clients (Gemini Web, ChatGPT Web, Claude Code, Cursor, Codex, agy, pi-web), expose HTTPS tunnels/OAuth, diagnose and maintain portable-devshell from either a host shell or inside a DevShell session, manage extensions, develop custom extensions/skills, and contribute to the portable-devshell repository.
metadata:
  devshell-extension: skill
---

# devshell-admin

One unified skill for **both external host agents and agents running inside `portable-devshell`**:
- **Install & configure from scratch** (including Gemini Web, ChatGPT Web, Claude Code, Cursor, Codex, agy, `pi-web`, Android, HTTPS tunnels & OAuth2)
- **Self-diagnose, maintain & upgrade** (respecting ToolCall vs host-owner CLI boundaries)
- **Manage official extensions** and **develop custom Extensions / Skills**
- **Develop and contribute** to the `portable-devshell` repository

## Fetch Companion References (When Loaded via Raw URL)

If you opened this file directly from GitHub without cloning the repository, fetch companion files on demand from the same raw base URL:

- Base URL: `https://raw.githubusercontent.com/Aromatic05/portable-devshell/main/.agents/skills/devshell-admin`
- Files:
  - `references/install.md` — Prerequisites, release/source install, `devshell init`, upgrade, uninstall
  - `references/clients.md` — Gemini Web, ChatGPT Web, Claude Code, Cursor, Codex, agy, MCP Shim, `pi-web`, Android, HTTPS tunnels (`devshell access cloudflare` / `ssh` / FRP) & OAuth2
  - `references/extensions.md` — Official catalog (`web`, `browser`, `computer`, `agent`), runtime auto-projection, WebUI/TUI management, source builds, Secret Vault slots
  - `references/extension-dev.md` — Developing & packaging custom Extensions (ABI `6.0.0` / Manifest `2.0.0`) and authoring custom Skills
  - `references/contributing.md` — `portable-devshell` monorepo architecture, build/test/testspace workflows, verification gates, and PR conventions
  - `references/troubleshooting.md` — Symptom → command matrix and log/audit inspection

Optional: save this skill locally for external host agents (DevShell itself automatically syncs a built-in copy to `~/.devshell/skills/devshell-admin/` once installed):

```bash
mkdir -p "$HOME/.config/agents/skills/devshell-admin/references"
base="https://raw.githubusercontent.com/Aromatic05/portable-devshell/main/.agents/skills/devshell-admin"
curl -fsSL "$base/SKILL.md" -o "$HOME/.config/agents/skills/devshell-admin/SKILL.md"
for f in install.md clients.md extensions.md extension-dev.md contributing.md troubleshooting.md; do
  curl -fsSL "$base/references/$f" -o "$HOME/.config/agents/skills/devshell-admin/references/$f"
done
```

## 0. Preflight & Environment Routing (Always First)

Determine which of the three environments you are in before running any command:

```bash
printf 'TOOL=%s CTX=%s SOCK=%s\n' \
  "${DEVSHELL_WORKER_TOOL:-}" \
  "${DEVSHELL_MODEL_CTX_ID:-}" \
  "${DEVSHELL_MODEL_CLI_SOCKET:-}"
command -v devshell || true
ls -l "$HOME/.local/bin/devshell" 2>/dev/null || true
```

### Branch A — Not Installed (Host shell, no `devshell` binary)
- Follow [references/install.md](references/install.md) to verify Node.js >= 24.12.0, download & SHA-256 verify the release installer, and run `devshell init`.
- Then follow [references/clients.md](references/clients.md) for the user's target AI client(s).

### Branch B — Inside a DevShell ToolCall Context (`DEVSHELL_WORKER_TOOL`, `DEVSHELL_MODEL_CTX_ID`, or `DEVSHELL_MODEL_CLI_SOCKET` is set)
- `devshell` on `PATH` is the **Context-bound model shim** (projected from `capability.objects` methods with `model` audience), **not** the host-owner CLI.
- **What you CAN run directly inside the session**:
  - `devshell instance list [--tag <tag>]`, `devshell instance status <name>`, `devshell instance logs <name>`, `devshell instance env [show|list]`, `devshell instance create '<draft-json>'`
  - `devshell recall [contexts|calls] [options]` (retained workspace & tool-call history)
  - `devshell skill list|search|load|inspect|read` (read companion docs via `devshell skill read devshell-admin references/<file>.md`)
  - `devshell secret list|scan|set|put|delete` (context-scoped secrets & leak scanning)
  - `devshell artifact <command>`, `devshell mcp list|get|tools|call`, `devshell memory init|inherit|status|list|release`
  - Installed optional extensions when enabled: `devshell web ...`, `devshell browser ...`, `devshell computer doctor|status|...`, `devshell agent ...`
  - Inside `code_eval`, call `devshell.help()` or `devshell.help("<namespace>")` to inspect live `.d.ts` APIs.
- **What MUST be handed off to the user's host terminal** (local-owner Control authority):
  - **Never self-upgrade** (`devshell update` or `install-release.sh`) from inside `bash_run` — the installer blocks ToolCall contexts to avoid replacing a live Control/Worker from within itself.
  - Host-only commands: `devshell doctor`, `devshell status`, `devshell start|restart|stop`, `devshell logs`, `devshell auth explain`, `devshell --as <space|ctx>`, `devshell config ...`, `devshell access ...`, `devshell oauth ...`, `devshell extension catalog|install|update|enable|disable|reload|inspect|remove`, `devshell secret set <KEY> --scope extension:<id> --visibility model-hidden`, `devshell skill push ...`, `devshell tui`, `devshell mobile`.
- **Workflow inside DevShell**: Run all model-allowed diagnostics first (`instance list/status/logs`, `recall calls`, `skill list`, `computer doctor`), author any Skill/Extension/source edits in the workspace, and then give the user exact, copy-pasteable host-terminal commands for any host-only action (such as `devshell doctor`, `devshell extension install`, `devshell access cloudflare`, or `devshell update`).

### Branch C — Host Shell With DevShell Installed (Outside ToolCall Context)
- Use `devshell` directly (or `$HOME/.local/bin/devshell` if `~/.local/bin` is not yet in `PATH`).

## 1. Guided Setup Workflow (New Users)

When a user asks you to set up `portable-devshell` for a specific client (e.g., *"configure DevShell for Gemini Web / ChatGPT Web / Claude Code"*):

1. **Check prerequisites & install**: Verify `node -v` (`>= 24.12.0`), run the SHA-256 verified release installer ([references/install.md](references/install.md)), and confirm `devshell --version`.
2. **Initialize Control + `local-pc`**:
   - Local coding clients (`claude`, `cursor`, `codex`): `devshell init --preset local-coding --client <client>` (or `--yes` for non-interactive bootstrap).
   - Cloud web clients (**Gemini Web**, **ChatGPT Web**): initialize with OAuth2 (`devshell init --preset remote-mcp --client gemini|openai`), then expose HTTPS via `devshell access cloudflare` (preferred) or `devshell access ssh` / FRP + Nginx ([references/clients.md](references/clients.md)).
3. **Wire up the client**:
   - **Gemini Web**: `https://<public-host>/local-pc/mcp/stateless` (recommended; use `/explicit` only if stateful Context/Wait/Goal is needed) + OAuth2 approval token.
   - **ChatGPT Web**: `https://<public-host>/local-pc/mcp` in `Settings -> Apps -> Create` + OAuth2 + tool scan + approval token.
   - **Claude Code / Cursor / Codex**: prefer Agent Extension **MCP Shim** over local IPC, or `http://127.0.0.1:17890/local-pc/mcp/stateless`.
   - **Built-in `pi-web`**: `devshell extension install agent && devshell agent provider install pi && devshell agent provider default pi`.
4. **Verify health**: Run `devshell doctor`, `devshell status`, and `devshell instance status local-pc`, then guide the user through any browser OAuth approval prompt.

## 2. Health Check & Self-Diagnosis

- **On the host shell**:
  ```bash
  devshell doctor                        # Offline-safe layered diagnostics (PASS/WARN/FAIL + hints)
  devshell status                        # Control daemon & runtime staleness
  devshell overview                      # Active instances, connections, and health summary
  devshell instance status <name>        # Ready state, worker version, direct vs relay link
  devshell extension list --json         # Enabled/disabled/failed state, selected & active generations
  devshell auth explain <path> <method> [--as <space|ctx>] [--json]  # Diagnose authorization decisions
  devshell --as <space|ctx> auth explain <path> <method>             # Same with leading --as prefix
  devshell --as <space|ctx> <command...> # Downgrade Owner into a Context/Instance space to verify model view
  devshell help <command> [subcommand]   # UNIX-style help for builtin or installed extension commands
  devshell config network set|patch ...  # Inspect or update [network] configuration
  ```
- **Web Explorer operational hubs** (`/web`):
  - `/control/overview`, `/control/auth` (Web sessions, mobile pair codes, OAuth2 approval mode & token rotation), `/control/secret`, `/control/toolcalls` (cross-instance audited ToolCall traces), `/control/skills` (Skill catalog, projection drift inspector & confirmed push/sync)
  - `/instances/workspace-envs` (cross-instance workspace env mappings & validation), `/extensions/access` (HTTPS/SSH/FRP tunnels), `/extensions/artifact` (shares & transfers), `/network/{reverse,peers,direct}`, `/debug/leases` (active revocation leases), `/debug/runtime` (debug patches)
- **Inside a DevShell session** (model shim):
  ```bash
  devshell instance list
  devshell instance status <name>
  devshell instance logs <name>
  devshell recall calls
  devshell skill list
  ```
- **Sub-extension self-checks** (omit `--instance` when a single/default local instance exists; `@<instance>` prefix or `--instance <name>` works on instance-scoped commands):
  ```bash
  devshell web doctor                    # Host: runtime bundle, helper probe, secrets, browser fallback
  devshell web status                    # Host: concise runtime & search backend readiness
  devshell computer doctor               # Host or model: desktop backend readiness
  devshell browser runtime list          # Host: installed browser runtime generations
  ```

Watch specifically for `[WARN] devshell-worker X differs from CLI Y` in `devshell doctor` (worker/CLI version drift).

## 3. Extensions, Runtimes & Custom Development

Installed and enabled extensions are **trusted automatically across all surfaces** via unified `capability.objects` (CLI, model shim, Code Mode, opt-in MCP tools) and `skill.entries` — no legacy `[extensions].model` allowlist is needed, and Control does not need a restart after `extension install`. To disable a specific extension on one instance only, set `[extensions.<id>].enabled = false` in that instance's TOML config (Owner root retains access only to methods marked `maintenanceWhenDisabled: true`).

```bash
devshell extension catalog                           # Browse official extensions (web, browser, computer, agent)
devshell extension install <name|bundle|product-dir> # Official name or local bundle/product
devshell extension update [name|bundle|product-dir]  # Atomic candidate validation + generation switch
devshell extension inspect <id>                      # Manifest, capabilities, dependency DAG, errors
devshell extension enable <id>
devshell extension disable <id> [--cascade]          # --cascade disables dependents in reverse topological order
devshell extension reload <id>                       # Re-activate current selected generation
devshell extension remove <id> [--purge]             # --purge ALSO deletes extension DB, config & secrets!
```

- Built-in skills declared via `skill.entries` (including `devshell-admin`, `devshell-remote`, `devshell-secret`, and optional extension skills) sync automatically to `~/.devshell/skills/<name>/` without restarting Control.
- Read [references/extensions.md](references/extensions.md) for official catalog installs, runtime auto-projection, WebUI/TUI management, and source builds.
- Read [references/extension-dev.md](references/extension-dev.md) when creating a custom Extension or Skill (works both inside DevShell for authoring and on the host for `extension install` / `update`).

## 4. Developing & Contributing to `portable-devshell`

When working inside the `portable-devshell` source repository (fixing bugs, adding features, modifying Control / Rust Worker / CLI / TUI / WebUI / Extensions, or opening a PR), read [references/contributing.md](references/contributing.md) for the architecture map, build/test/`testspace` commands, isolated `HOME` rules, verification gates (`pnpm typecheck`, `pnpm lint`, `pnpm version:check`), and commit conventions.

## 5. Secrets & Hard Don'ts

```bash
devshell secret slots --extension web
devshell secret set BRAVE_API_KEY --scope extension:web --visibility model-hidden
devshell secret set GITHUB_TOKEN  --scope extension:web --visibility model-hidden
```

Secrets live in Control's encrypted vault (`~/.devshell/secrets/`), scoped by `extension:<id>`, and are injected in-memory only — never written to Worker disks or returned to models. See [references/troubleshooting.md](references/troubleshooting.md) for the full symptom → command table.

**Hard Don'ts**:
- **Never expose `auth = "none"` on the public internet**; bind Control to `127.0.0.1` and front it with HTTPS + OAuth2.
- **Do not edit `dist/`** or files under `~/.local/share/portable-devshell/versions/` by hand; rebuild or reinstall instead.
- **Do not run `devshell extension remove <id> --purge`** during routine troubleshooting — `--purge` permanently wipes extension SQLite databases, owned config, and `extension:<id>` vault secrets.
- **Do not treat restarting Control as a universal fix**: extension install/update/reload and skill sync are live; inspect `devshell doctor` and `devshell extension inspect <id>` first.
- **Do not run `devshell update` or `install-release.sh` from inside a DevShell `bash_run` tool call**; always run upgrades from an independent host terminal or SSH session.
- **Never run destructive daemon/transport tests against a user's live `~/.devshell`**; always isolate with temporary `HOME` and `XDG_RUNTIME_DIR` or use `pnpm testspace`.
