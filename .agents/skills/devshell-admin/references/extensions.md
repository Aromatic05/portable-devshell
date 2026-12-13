# Extensions, Runtimes & Source Packaging

## 1. Install = Trust Model

- Builtin extensions (`access`, `artifact`, `comment`, `direnv`, `instance`, `mcp`, `recall`, `secret`, `skill`, `storage`) cannot be removed via `extension remove`; `comment` cannot be disabled.
- Optional extensions (`agent`, `web`, `browser`, `computer`, or custom `.dsext`) are installed explicitly via `devshell extension install`.
- Once installed and enabled, an extension's model CLI commands (`cli.model-commands`), Code Mode objects (`code.objects`), and bundled skills (`skill.entries`) are **immediately available to models** with no Control restart and no `[extensions].model` allowlist step.
- Extension skills sync automatically to `~/.devshell/skills/<name>/` (user-modified files are preserved; hashes tracked in `~/.devshell/control/skills/builtin-manifest.json`).

## 2. One-Step Product Install & Runtime Auto-Projection

Extensions that run a Worker-side helper (`web`, `browser`, `computer`) use a product layout:

```text
<product-dir>/
  extension/    # devshell-extension.json + JS bundle
  runtime/      # runtime.json + platform binary / portable Node helper
```

Install both in one command:

```bash
devshell extension install /path/to/product-dir
```

Behavior:
- Automatically detects `extension/` and `runtime/` (also works if you pass `/path/to/product-dir/extension` when a sibling `../runtime/runtime.json` exists).
- Automatically installs the runtime onto the default/local instance (override with `--instance <name>`, or skip with `--no-runtime`).
- **Auto-projection**: When another enabled instance with the same OS/architecture invokes `web`, `browser`, or `computer` for the first time, the extension automatically projects the cached Control asset generation and probes it — no manual `runtime use` required.
- For cross-OS/cross-arch remote Workers, install a platform-matching runtime bundle onto that instance:
  ```bash
  devshell web runtime install <remote-instance> /path/to/matching-runtime
  devshell browser runtime install <remote-instance> /path/to/matching-runtime
  devshell computer runtime install <remote-instance> /path/to/matching-runtime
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
  devshell secret set GITHUB_TOKEN --scope extension:web --visibility model-hidden
  ```
- Configure `web` global settings (e.g., private hosts allowlist or SearXNG URL):
  ```bash
  devshell web config list
  devshell web config set allowPrivateHosts "intranet.corp,docs.internal"
  devshell web config set searxngUrl "https://search.internal"
  ```
