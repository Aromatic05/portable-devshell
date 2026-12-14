# Developing & Contributing to `portable-devshell`

Use this guide whenever you are maintaining, debugging, or contributing changes inside the `portable-devshell` monorepo (whether running from a host agent or inside a DevShell session).

## 1. Repository Layout

| Path | Responsibility |
| :--- | :--- |
| `packages/shared` | Shared protocol frames, transport primitives, config schema, ToolCall runtime API |
| `packages/core` | Instance model, ExecutionTarget, Approval, Audit, Scheduler, Sandbox |
| `packages/control` | Control daemon, RPC, Extension host/sandbox/sync, OAuth2, Secret Vault, Peer routing |
| `packages/extension` | Public Extension ABI (`5.2.0`) & Manifest schema (`1.4.0`) types and domain helpers |
| `packages/cli` | `devshell` CLI entrypoint, `init`, `doctor`, `extension`, `code`, `terminal`, `update` |
| `packages/mcp` / `packages/mcpapp` | Streamable HTTP MCP endpoints (`/stateless`, `/explicit`, `/mcp`, `/agy-session`) & MCP App |
| `packages/tui` / `packages/web` | Full-screen Terminal UI (`devshell tui`) and Material Design 3 WebUI |
| `extensions/*` | Builtin (`access`, `artifact`, `comment`, `direnv`, `instance`, `mcp`, `recall`, `secret`, `skill`, `storage`) and optional (`agent`, `browser`, `computer`, `web`) extensions |
| `crates/devshell-worker` | Rust Worker daemon (native PTY/Pipe, file/patch/search, OS sandbox, resource host) |
| `crates/devshell-android-container` & `android/` | Android companion app, root container / rootless PRoot Arch Linux runtime |
| `.agents/skills/devshell-admin/` | Authoritative source for the unified `devshell-admin` skill (synced into `extensions/skill` on build) |
| `scripts/` & `acceptance/` | Packaging, release installers, domain-import checks, Testspace launcher, acceptance suites |
| `docs/` | User docs (`getting-started`, `concepts`, `tools`, `operations`) & maintainer design docs (`development`) |

## 2. Environment Setup & Local Build

Prerequisites:
- **Node.js >= 24.12.0**
- **pnpm `10.13.1`** (`corepack enable`)
- **Stable Rust toolchain** (`rustup`, for `crates/devshell-worker`)

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm build:worker      # Compile Rust devshell-worker
pnpm build             # Build all packages/* and extensions/*
pnpm install:local     # Optional: install locally built CLI + worker into ~/.local/bin
```

> Never edit `dist/` directly — always modify source files and rebuild.

## 3. Mandatory Pre-Commit / PR Verification Gates

Always run these three static gates before committing or opening a PR:

```bash
pnpm typecheck         # Runs typecheck:source + check:domain-imports + typecheck:test
pnpm lint              # ESLint across the repository (use `pnpm lint:fix` when safe)
pnpm version:check     # Checks development version & compatibility annotation expiry
```

Run targeted tests matching your change scope:

```bash
# Single TS package or extension
pnpm --filter @portable-devshell/cli test
pnpm --filter @portable-devshell/control test
pnpm --filter @portable-devshell/skill-extension test

# All script tests (installers, packaging, release layout)
pnpm test:scripts

# Full workspace TS test suite (prepares debug devshell-worker first)
pnpm test:prepared

# Rust Worker unit & process contract tests
cargo test --manifest-path crates/devshell-worker/Cargo.toml --bin devshell-worker
pnpm test:worker:process
```

## 4. Isolated Testing & Testspace (Safety Rule)

**Never run destructive Control daemon, Transport, Upgrade, or Worker lifecycle tests against the host's live `~/.devshell`.**

- In unit/integration tests, always create isolated temporary `HOME` and `XDG_RUNTIME_DIR` directories and clean them up in `t.after(...)` / `finally`.
- For realistic interactive or E2E verification (real Control + local & reverse Workers + MCP + WebUI), use **Testspace**:
  ```bash
  pnpm testspace             # Build & start isolated local + reverse testspace
  pnpm testspace status
  pnpm testspace tui
  pnpm testspace web
  pnpm testspace smoke
  pnpm testspace stop
  ```
  Specialized smokes (run on an exclusive testspace): `web-smoke`, `comment-smoke`, `mailing-smoke`, `mcpapp-smoke`, `update-smoke`, `upgrade-smoke`, `workflow-smoke`, `approval-smoke`, `extension-smoke`.
- Full local acceptance gate (heavy — runs build, typecheck, Rust + TS tests, real Worker/MCP/handoff/Web smokes):
  ```bash
  bash acceptance/run-final-acceptance.sh
  # Or targeted chain matrix:
  node acceptance/run-chain-matrix.mjs --list
  node acceptance/run-chain-matrix.mjs --only L07
  ```

## 5. Maintaining the Unified `devshell-admin` Skill

`.agents/skills/devshell-admin/` is the **single source of truth** for both external agents and the built-in copy synced by `extensions/skill`:

1. Edit files **only** under `.agents/skills/devshell-admin/`.
2. Run `pnpm --filter @portable-devshell/skill-extension build` (runs `scripts/sync-admin-skill.mjs` + `scripts/write-dist-manifest.mjs`, syncing into `extensions/skill/src/builtin/skills/devshell-admin/` and `extensions/skill/dist/builtin/skills/devshell-admin/`).
3. Run `pnpm --filter @portable-devshell/skill-extension test` — the parity unit test fails if `.agents/skills/devshell-admin/` and `extensions/skill/src/builtin/skills/devshell-admin/` diverge by even a single byte.

## 6. Packaging & Release Smoke Tests

```bash
pnpm package:app                 # Core app release bundle
pnpm package:agent               # Agent extension .dsext
pnpm package:extensions          # Official extension .dsext bundles
pnpm package:web-runtime         # Web extension runtime tarball
pnpm package:computer-runtime    # Computer extension runtime tarball
pnpm smoke:package               # Verify packaged app layout
pnpm smoke:install-release       # Verify release installer in isolated HOME
```

## 7. Commit & PR Conventions

- **Commit format**: Use scoped conventional commits `type(scope): subject`, e.g.:
  - `feat(cli): add layered devshell doctor command`
  - `fix(control): preserve authoritative install state on retry`
  - `docs(skills): unify devshell-admin skill and contributing guide`
- **Keep commits focused**: Separate architectural/module boundaries cleanly instead of mixing unrelated changes.
- **Sync docs & tests**: When changing CLI flags, config schema, security policies, or tool contracts, update matching tests and `docs/` in the same PR.
- **No secrets or stray artifacts**: Never commit tokens, local credentials, `.testspace/` state, or temporary build outputs.
- **Respect domain import boundaries**: `pnpm check:domain-imports` enforces 27 cross-package boundary rules; import through package public entrypoints rather than reaching into sibling internals.
