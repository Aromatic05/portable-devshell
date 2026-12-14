# Configuring AI Clients, Public HTTPS Tunnels & Remote Workers

Choose the endpoint mode that matches the user's AI client (examples use the default `local-pc` instance; replace `http://127.0.0.1:17890` with your HTTPS `publicBaseUrl` for cloud/remote clients).

## 1. Quick Client → Endpoint Matrix

| Client / Scenario | Recommended Mode or URL | Notes |
| :--- | :--- | :--- |
| **Claude Code / Cursor / Codex (local)** | **MCP Shim** (via `agent` extension) or `http://127.0.0.1:17890/local-pc/mcp/stateless` | MCP Shim connects over local Control IPC (no HTTP/OAuth needed), auto-detects workspace via `roots/list` (fallback `cwd`), includes `code_eval` + short task handles |
| **Gemini Web / Cloud generic MCP** | **`https://<domain>/local-pc/mcp/stateless`** (preferred) | Zero `environ_info`/`ctxId` overhead; exposes the 8 core tools + stateless `code_eval` directly. Use `/explicit` only if stateful Context/Wait/Goal is required |
| **ChatGPT Web / OpenAI** | **`https://<domain>/local-pc/mcp`** | Full OpenAI session & MCP App contract (must include `/local-pc/mcp`) |
| **Remote HTTP with persistent Context** | `https://<domain>/local-pc/mcp/explicit` | Explicit `ctxId` management for persistent Workspace/Context features |
| **agy** | `/local-pc/mcp/agy-session` (or `/stateless`) | Managed agy session mode |
| **Built-in Web UI (`pi-web`)** | `http://127.0.0.1:17890/web/extensions/agent` | Served automatically when `agent` extension is installed, `[web]` enabled, and default provider is `pi` |
| **Android App** | `devshell mobile` | Prints QR code for pairing, native terminal handoff, and local Arch Linux environment |

## 2. Exposing a Public HTTPS Endpoint (Required for Gemini Web & ChatGPT Web)

Cloud clients cannot reach `127.0.0.1`. Keep Control bound to `127.0.0.1:17890` and put HTTPS + OAuth2 in front — **never set `auth = "none"` on a public endpoint**.

### Option A: Built-in Access Extension with Cloudflare Tunnel (Recommended)

```bash
devshell access cloudflare                      # Interactive: reads Cloudflare tunnel token & starts managed cloudflared
devshell access cloudflare url https://dev.example.com   # Set public hostname explicitly if needed
devshell access list
```

### Option B: Built-in Access Extension with SSH Reverse Tunnel

```bash
devshell access ssh                             # Interactive: SSH host/user/port, remote bind & public URL
devshell access list
```

### Option C: Existing Reverse Proxy / FRP + Nginx

Ensure Control knows its public HTTPS origin and the target instance uses OAuth2:

```bash
devshell config mcp set enabled=true publicBaseUrl=https://dev.example.com
devshell config instance set local-pc mcp.enabled=true mcp.auth=oauth2
devshell config get
```

### OAuth2 Approval Flow

Fresh `devshell init` uses **token** approval mode by default:
- When Gemini Web / ChatGPT Web opens the OAuth authorization page in the user's browser, the user enters the approval token printed by `devshell init`.
- Inspect or rotate approval settings with:
  ```bash
  devshell oauth status
  devshell oauth approval status
  devshell oauth approval token    # Switch to approval token mode
  devshell oauth approval tui      # Switch to interactive TUI/CLI approval mode
  devshell oauth approval rotate   # Rotate the approval token
  devshell oauth list              # View pending approvals (in tui mode)
  devshell oauth approve <id>
  ```
- Note: DevShell OAuth2 uses **CIMD** (Client ID Metadata Document); public DCR (`/register`) is intentionally disabled.

## 3. Client-by-Client Setup

### Gemini Web

1. Complete Section 2 so `https://<your-domain>/local-pc/mcp/stateless` is reachable over HTTPS with `mcp.auth=oauth2` and matching `publicBaseUrl`.
2. In Gemini Web's MCP connector settings, add:
   - URL: `https://<your-domain>/local-pc/mcp/stateless` (or `/explicit` if stateful Workspace Context is required).
3. Complete the browser OAuth prompt and enter the approval token (or approve via `devshell tui` / `devshell oauth approve <id>` if using TUI mode).
4. Verify with a quick read-only prompt in Gemini Web and check `devshell doctor --section control,network`.

### ChatGPT Web (OpenAI)

1. Complete Section 2 (or use an organization-provided OpenAI Secure MCP Tunnel).
2. In ChatGPT, go to **`Settings -> Apps -> Create`** (or `Workspace Settings -> Apps -> Create`).
3. Enter the full instance URL: `https://<your-domain>/local-pc/mcp` (do **not** omit `/local-pc/mcp`).
4. Choose **OAuth**, run **tool scan**, and approve the browser OAuth request with your approval token.
5. Save and enable the App. Whenever you install/update extensions that change tool schemas, re-run **tool scan** in ChatGPT.

### Claude Code

- **Local HTTP (`/stateless`)**:
  ```bash
  claude mcp add --transport http devshell-local-pc http://127.0.0.1:17890/local-pc/mcp/stateless
  ```
- **Remote HTTPS (cross-project)**:
  ```bash
  claude mcp add --transport http --scope user devshell-local-pc https://dev.example.com/local-pc/mcp/stateless
  ```
  Complete OAuth via `/mcp` inside Claude Code; never hardcode bearer tokens into project files.
- **Local MCP Shim (recommended when `agent` extension is installed)**: configure Claude Code to launch `devshell-agent-mcp` over stdio (or run `devshell init --preset local-coding --client claude` to print the exact snippet).

### Cursor

Add to `.cursor/mcp.json` (or global Cursor MCP config):

```json
{
  "mcpServers": {
    "devshell-local-pc": {
      "url": "http://127.0.0.1:17890/local-pc/mcp/stateless"
    }
  }
}
```

Or use stdio MCP Shim (`devshell-agent-mcp`) locally if the `agent` extension is installed.

### Codex

```bash
codex mcp add devshell-local-pc --url http://127.0.0.1:17890/local-pc/mcp/stateless
```

Equivalent `config.toml`:

```toml
[mcp_servers.devshell_local_pc]
url = "http://127.0.0.1:17890/local-pc/mcp/stateless"
```

### Built-in `pi-web` & Pi CLI

```bash
devshell extension install agent
devshell agent provider install pi
devshell agent provider default pi
devshell config web set enabled=true
```

- Open the WebUI at `http://127.0.0.1:17890/web/extensions/agent`, or run `pi` inside a project directory (override target with `DEVSHELL_AGENT_TARGET="<instance>:/abs/workspace" pi`).

## 4. Adding Remote / Container / Reverse Instances

- **Interactive creation**: `devshell instance create` (supports `local`, `ssh`, `docker`, `podman`, `reverse`).
- **Reverse invite (NAT/laptop/lab machines)**:
  ```bash
  devshell instance invite create --label "laptop"
  devshell instance invite list
  ```
- **Multi-device workspace bindings** (auto-attaches peer workspaces without touching git repos):
  ```bash
  devshell instance env set prod=/srv/app build=/opt/build --description "App fleet"
  devshell instance env show
  ```
- **Push Skills with scripts to remote Workers**:
  ```bash
  devshell skill push --all <remote-instance>
  devshell skill push <skill-name> --tag prod
  ```
