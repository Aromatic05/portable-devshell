# Installing & Bootstrapping portable-devshell

Use this guide when `devshell` is not yet installed on the host machine, or when upgrading/uninstalling from an independent host shell.

## 1. Prerequisites

- **OS/Arch**: Linux, macOS, or Windows (`x86_64` / `arm64`).
- **Node.js >= 24.12.0** (required for Extension Database SQLite enforcement API). Verify:
  ```bash
  node -v
  ```
- Release installs do **not** require `pnpm` or Rust.

## 2. Install from GitHub Release (Recommended)

### Linux / macOS

```bash
curl -fLO https://github.com/Aromatic05/portable-devshell/releases/latest/download/install-release.sh
curl -fLO https://github.com/Aromatic05/portable-devshell/releases/latest/download/install-release.sh.sha256

if command -v sha256sum >/dev/null 2>&1; then
  sha256sum -c install-release.sh.sha256
else
  shasum -a 256 -c install-release.sh.sha256
fi

sh install-release.sh
```

Ensure `~/.local/bin` is on `PATH`:

```bash
export PATH="$HOME/.local/bin:$PATH"
devshell --version
```

Optional overrides:
- Pin version: `PORTABLE_DEVSHELL_VERSION=v1.3.1 sh install-release.sh`
- Custom mirror: `PORTABLE_DEVSHELL_RELEASE_BASE_URL=https://mirror.example.com/portable-devshell/v1.3.1 sh install-release.sh`

### Windows (PowerShell)

```powershell
Invoke-WebRequest https://github.com/Aromatic05/portable-devshell/releases/latest/download/install-release.ps1 -OutFile install-release.ps1
Invoke-WebRequest https://github.com/Aromatic05/portable-devshell/releases/latest/download/install-release.ps1.sha256 -OutFile install-release.ps1.sha256
$expected = ((Get-Content install-release.ps1.sha256 -TotalCount 1) -split '\s+')[0].ToLowerInvariant()
$actual = (Get-FileHash -Algorithm SHA256 install-release.ps1).Hash.ToLowerInvariant()
if ($actual -ne $expected) { throw "SHA-256 verification failed" }
powershell -ExecutionPolicy Bypass -File .\install-release.ps1
```

## 3. First-Run Initialization & MCP Client Setup

```bash
# Recommended for local coding agents (prints client config snippet + runs quick doctor)
devshell init --preset local-coding --client claude
# Supported --client values: claude | cursor | codex | gemini | openai

# Non-interactive minimal bootstrap
devshell init --preset minimal --yes

# Opt-in OS process sandbox (Linux Landlock / macOS Seatbelt)
devshell init --preset local-coding --sandbox auto --client claude
```

Verify Control and the default local instance (`local-pc`):

```bash
devshell doctor
devshell status
devshell instance status local-pc
```

MCP endpoint selection (default instance `local-pc`):
- **Local IDE/CLI agents (Claude Code / Cursor / Codex)**: MCP Shim (via Agent Extension) or `http://127.0.0.1:17890/local-pc/mcp/stateless`.
- **Stateless remote MCP clients**: `/local-pc/mcp/stateless` (supports 8 base tools + `code_eval` without `ctxId`).
- **Stateful remote MCP with Context/Workspace**: `/local-pc/mcp/explicit`.

## 4. Install Optional Agent Extension (from Release)

```bash
base=https://github.com/Aromatic05/portable-devshell/releases/latest/download
curl -fLO "$base/portable-devshell-agent.dsext"
curl -fLO "$base/portable-devshell-agent.dsext.sha256"
sha256sum -c portable-devshell-agent.dsext.sha256 || shasum -a 256 -c portable-devshell-agent.dsext.sha256

devshell start
devshell extension install "$PWD/portable-devshell-agent.dsext"
devshell agent provider install pi
devshell agent provider default pi
```

## 5. Install from Source (Developers / Unreleased Features)

Requires Node.js >= 24.12.0, `pnpm` 10.13.1, and stable Rust (`rustup`):

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm install:local
```

## 6. Upgrade & Uninstall

- **Upgrade** (always from an independent host terminal, never inside DevShell `bash_run`):
  ```bash
  devshell update              # Latest release
  devshell update v1.3.1       # Specific tag
  ```
- **Uninstall main app** (keeps `~/.devshell` data unless explicitly deleted):
  ```bash
  devshell stop
  rm -f ~/.local/bin/devshell
  rm -rf ~/.local/share/portable-devshell
  ```
