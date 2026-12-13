---
name: devshell-admin
description: Install, initialize, upgrade, diagnose, and administer portable-devshell and its extensions (agent, web, browser, computer) from a host shell — works both before DevShell is installed and for ongoing Control/Worker/Extension operations.
disable-model-invocation: true
---

# devshell-admin

Use this skill to **bootstrap portable-devshell on a machine where it is not yet installed**, or to **diagnose, upgrade, configure, and manage extensions** on an existing DevShell Control host.

## 0. Preflight & Environment Check (Always First)

Determine which environment you are in before running any command:

```bash
printf 'TOOL=%s CTX=%s SOCK=%s\n' \
  "${DEVSHELL_WORKER_TOOL:-}" \
  "${DEVSHELL_MODEL_CTX_ID:-}" \
  "${DEVSHELL_MODEL_CLI_SOCKET:-}"
command -v devshell || true
ls -l "$HOME/.local/bin/devshell" 2>/dev/null || true
```

1. **Not installed** (neither `devshell` nor `$HOME/.local/bin/devshell` exists):
   - Follow [references/install.md](references/install.md) to verify Node.js >= 24.12.0, download & SHA-256 verify the release installer, run `devshell init`, and wire up your MCP client.
2. **Inside a DevShell ToolCall context** (`DEVSHELL_WORKER_TOOL`, `DEVSHELL_MODEL_CTX_ID`, or `DEVSHELL_MODEL_CLI_SOCKET` is set):
   - `devshell` in `PATH` is the restricted model shim, not the host admin CLI.
   - **Never self-upgrade** (`devshell update` or `install-release.sh`) from inside a DevShell `bash_run` task — the installer rejects ToolCall contexts to prevent replacing a live Control/Worker from within itself. Give the user the exact host-terminal command instead.
   - On remote Workers or sandboxed instances (`execution.sandbox`), Control is unreachable by design; hand off host admin commands to the Control host terminal.
3. **Host shell with DevShell installed** (outside ToolCall context):
   - Use `devshell` (or `$HOME/.local/bin/devshell` if `~/.local/bin` is not yet in `PATH`).

## 1. Health Check Sequence

Run from broadest offline/online checks down to specific subsystems:

```bash
devshell doctor                        # Offline-safe layered diagnostics (PASS/WARN/FAIL + hints)
devshell status                        # Control daemon & runtime staleness
devshell overview                      # Active instances, connections, and health summary
devshell instance status <name>        # Ready state, worker version, direct vs relay link
devshell extension list --json         # Enabled/disabled/failed state, selected & active generations
```

Sub-extension self-checks (omit `--instance` when a single/default local instance exists; GNU-style `--instance <name>` works before or after any subcommand):

```bash
devshell web doctor                    # Runtime bundle, helper probe, secrets status, browser fallback
devshell web status                    # Concise runtime & search backend readiness
devshell computer doctor               # Desktop backend (AT-SPI2/Wayland/X11/AXUIElement/UIA) readiness
devshell browser runtime list          # Installed browser runtime generations
```

Watch specifically for `[WARN] devshell-worker X differs from CLI Y` in `devshell doctor` (worker/CLI version drift).

## 2. Extension & Runtime Lifecycle

Installed and enabled extensions are **trusted automatically for model surfaces** (`cli.model-commands`, `code.objects`, and `skill.entries`) — no per-instance `[extensions].model` allowlist editing is required, and Control does not need a restart after `extension install`.

```bash
devshell extension install <bundle-or-product-dir>   # Auto-installs local runtime if product has runtime/
devshell extension update <bundle-or-product-dir>    # Atomic candidate validation + generation switch
devshell extension inspect <id>                      # Manifest, capabilities, dependency DAG, errors
devshell extension enable <id>
devshell extension disable <id> [--cascade]          # --cascade disables dependents in reverse topological order
devshell extension reload <id>                       # Re-activate current selected generation
devshell extension remove <id> [--purge]             # --purge ALSO deletes extension DB, config & secrets!
```

- **One-step product install**: Passing a product directory containing `extension/` and `runtime/` (or its `extension/` subdirectory) installs the extension and automatically installs its runtime onto the default/local instance (pass `--instance <name>` to target another instance or `--no-runtime` to skip).
- **Multi-instance same-arch auto-projection**: Once a runtime bundle is cached in Control assets, other instances on the same OS/architecture auto-project it on first use. For manual binding: `devshell <web|browser|computer> runtime install [instance] <runtime-dir>` or `runtime use [instance] <generation>`.
- **Built-in skills auto-sync**: Extension skills sync automatically to `~/.devshell/skills/<name>/` without restarting Control.

Read [references/extensions.md](references/extensions.md) for building products from source (`package-product` / `prepare-runtime`), Agent Extension providers, and Secret Vault slots.

## 3. Secrets (Never Plaintext in Config or Files)

```bash
devshell secret slots --extension web
devshell secret set BRAVE_API_KEY --scope extension:web --visibility model-hidden
devshell secret set GITHUB_TOKEN  --scope extension:web --visibility model-hidden
```

Secrets live in Control's encrypted vault (`~/.devshell/secrets/`), scoped by `extension:<id>`, and are injected in-memory only — never written to Worker disks or returned to models.

## 4. Troubleshooting & Hard Don'ts

See [references/troubleshooting.md](references/troubleshooting.md) for the full symptom → command table.

**Hard Don'ts**:
- **Do not edit `dist/`** or files under `~/.local/share/portable-devshell/versions/` by hand; rebuild or reinstall instead.
- **Do not run `devshell extension remove <id> --purge`** during routine troubleshooting — `--purge` permanently wipes extension SQLite databases, owned config, and `extension:<id>` vault secrets.
- **Do not treat restarting Control as a universal fix**: extension install/update/reload and skill sync are live; inspect `devshell doctor` and `devshell extension inspect <id>` first.
- **Do not run `devshell update` or `install-release.sh` from inside a DevShell `bash_run` tool call**; always run upgrades from an independent host terminal or SSH session.
