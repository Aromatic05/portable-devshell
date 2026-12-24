# Extensions, Runtimes & Source Packaging

## 1. Install = Trust Model

- Builtin extensions (`access`, `artifact`, `comment`, `direnv`, `instance`, `mcp`, `recall`, `secret`, `skill`, `storage`, `terminal`) cannot be removed via `extension remove`; `comment` cannot be disabled.
- Optional extensions (`agent`, `web`, `browser`, `computer`, or custom `.dsext`) are installed explicitly via `devshell extension install`, the TUI Extensions page (`devshell tui`), or the WebUI Object Explorer Extensions view (`/web`, `/extensions`).
- Once installed and enabled, an extension's unified `capability.objects` (automatically projected to host CLI, model CLI shim, Code Mode `devshell.<id>.*`, and opt-in MCP tools) and bundled skills (`skill.entries`) are **immediately available** with no Control restart and no legacy `[extensions].model` allowlist step.
- To turn off an extension's capability objects on a single instance without disabling it globally, set `[extensions.<id>].enabled = false` in `~/.devshell/control/instances/<instance>.toml`. Models and callers lose visibility immediately; Owner root keeps a maintenance facet for methods declaring `maintenanceWhenDisabled: true`.
- Verify exact visibility or permissions for any space with `devshell auth explain <path> <method> [--as <space|ctx>] [--json]` or run a command downgraded via `devshell --as <space|ctx> <command...>`.
- Extension skills (including built-in `devshell-admin`, `devshell-remote`, `devshell-secret`, and optional `devshell-web` / `devshell-browser` / `devshell-computer`) sync automatically to `~/.devshell/skills/<name>/` (user-modified files are preserved; hashes tracked in `~/.devshell/control/skills/builtin-manifest.json`).

## 2. Official Catalog Install, One-Step Product Install & Runtime Auto-Projection

Browse and install official extensions directly by short name (fetches the matching Release tag, verifies `.sha256`, installs `.dsext`, and automatically installs matching release runtimes):

```bash
devshell extension catalog
devshell extension install web        # installs web.dsext + matching web-runtime .tar.gz
devshell extension install computer   # installs computer.dsext + matching computer-runtime .tar.gz
devshell extension install agent      # installs agent.dsext
devshell extension install browser    # installs browser.dsext (runtime is on-demand)
devshell browser runtime prepare      # downloads pinned @playwright/cli + Chromium headless shell on demand
devshell extension update             # updates all installed official extensions
```

Download source overrides reuse `PORTABLE_DEVSHELL_RELEASE_REPOSITORY` and `PORTABLE_DEVSHELL_RELEASE_BASE_URL` (or `--version <tag>`).

Local product directories (`extension/` + `runtime/`) and `.tar.gz` runtime archives also work directly:

```bash
devshell extension install /path/to/product-dir
devshell web runtime install /path/to/portable-devshell-web-runtime-linux-x64.tar.gz
```

Behavior:
- Automatically detects `extension/` and `runtime/` (also works if you pass `/path/to/product-dir/extension` when a sibling `../runtime/runtime.json` exists).
- Automatically installs the runtime onto the default/local instance (override with `--instance <name>`, or skip with `--no-runtime`).
- **Auto-projection**: When another enabled instance with the same OS/architecture invokes `web`, `browser`, or `computer` for the first time, the extension automatically projects the cached Control asset generation and probes it — no manual `runtime use` required.
- For cross-OS/cross-arch remote Workers, install a platform-matching runtime directory or `.tar.gz` tarball onto that instance:
  ```bash
  devshell web runtime install <remote-instance> /path/to/matching-runtime-or-tar.gz
  devshell browser runtime install <remote-instance> /path/to/matching-runtime-or-tar.gz
  devshell computer runtime install <remote-instance> /path/to/matching-runtime-or-tar.gz
  ```
- Omit `<instance>` on `runtime install` / `runtime use` when targeting the default/local instance.

## 3. Building Extension Products from Source

From the `portable-devshell` monorepo root (after `pnpm install --frozen-lockfile`):

### Web Research (`extensions/web`)
```bash
pnpm --filter @portable-devshell/web-extension build
pnpm --filter @portable-devshell/web-extension package-product /tmp/web-product
devshell extension install /tmp/web-product
devshell web doctor
```

### Browser Use (`extensions/browser`)
```bash
pnpm --filter @portable-devshell/browser-extension build
pnpm --filter @portable-devshell/browser-extension package-product /tmp/browser-product
devshell extension install /tmp/browser-product
devshell browser runtime list
```

### Computer Use (`extensions/computer`)
Prebuilt 6-platform runtimes (`portable-devshell-computer-runtime-<target>.tar.gz`) are published in GitHub Releases. From source:
```bash
pnpm --filter @portable-devshell/computer-extension build
pnpm --filter @portable-devshell/computer-extension prepare-runtime /tmp/computer-product/runtime
cp -r extensions/computer/dist /tmp/computer-product/extension
devshell extension install /tmp/computer-product
devshell computer doctor
```

## 4. Optional Cross-Extension Dependencies & Secrets

- `web` declares an optional dependency on `browser` (`browser.render-extract@1`). If `browser` is installed & enabled, `web fetch` automatically falls back to browser rendering on JS-only SPA pages; otherwise it cleanly degrades to HTTP extraction with `needsBrowser: true`.
- Inspect secret slots declared by an extension (works even for `lazy` unloaded extensions):
  ```bash
  devshell secret slots --extension web
  devshell secret set BRAVE_API_KEY --scope extension:web --visibility model-hidden
  devshell secret set GITHUB_TOKEN  --scope extension:web --visibility model-hidden
  ```
- Configure `web` global settings (e.g., private hosts allowlist or SearXNG URL):
  ```bash
  devshell web config list
  devshell web config set allowPrivateHosts "intranet.corp,docs.internal"
  devshell web config set searxngUrl "https://search.internal"
  ```
