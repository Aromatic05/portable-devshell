---
name: devshell-secret
description: Manage and transfer context-scoped secrets across managed instances, interactive PTYs, and unmanaged SSH hosts without exposing secret values to the model context. Use when working with tokens, passwords, private keys, certificates, or `.env` files.
metadata:
  devshell-extension: secret
---

# DevShell Secret Workflow

Secrets are stored in Control memory strictly scoped to the current `ctxId` (unavailable in `/stateless` mode) and are wiped when the Context ends or Control restarts. Never ask the user to paste plaintext secrets into chat; ask them to enter the secret via WebUI/TUI Context Secrets or `pbpaste | devshell secret set <KEY> --ctx <ctxId>`.

## Two Consumption Paths

### 1. Literal Expansion (short tokens, PTY passwords, inline commands)

Reference a context secret (or fallback instance env) directly in any tool payload (`bash_run`, `task_input`, `file_edit`, `code_eval`):

- `${SECRET:KEY}`: expands to UTF-8 text (rejected for binary/NUL payloads).
  - Interactive PTY login / `sudo` via `task_input`: `["${SECRET:SUDO_PASS}", "Enter"]`
  - HTTP header via `bash_run`: `curl -H "Authorization: Bearer ${SECRET:API_KEY}" https://api.example.com`
- `${SECRET_B64:KEY}`: expands to standard Base64 (`[A-Za-z0-9+/=]`), safe for quotes, `$`, newlines, multiline keys, and binary payloads across SSH double-quoting:
  ```bash
  ssh temp-box 'umask 077 && base64 -d > ~/.ssh/deploy.key' <<< '${SECRET_B64:DEPLOY_KEY}'
  ```
- Escaping literals: write `\${SECRET:KEY}` or `\${SECRET_B64:KEY}` when writing docs or code that must keep the literal placeholder text.

### 2. File Transfer (private keys, certificates, `.env`, binary files)

Transfer files directly between Control memory, managed instances, and unmanaged SSH hosts (native `sftp` first, `ssh -T` fallback; remote zero-install; atomic `0600` permissions; default no-clobber unless `--overwrite` is passed):

- **CLI via `bash_run`**:
  ```bash
  devshell secret list
  devshell secret set DEPLOY_KEY --file ./deploy.key [--instance <target>] [--once] [--ttl <sec>]
  devshell secret set DEPLOY_KEY --ssh prod-jump:/etc/app/deploy.key [--transport auto|sftp|ssh-pipe]
  devshell secret put DEPLOY_KEY /dev/shm/deploy.key [--instance <target>] [--overwrite] [--mode 0600]
  devshell secret put DEPLOY_KEY --ssh prod-jump:/dev/shm/deploy.key [--overwrite]
  devshell secret delete DEPLOY_KEY
  ```
- **Code Mode (`code_eval`)**:
  ```js
  await devshell.secret.list({});
  await devshell.secret.setFromFile({ key: "DEPLOY_KEY", path: "./deploy.key" });
  await devshell.secret.putToFile({ key: "DEPLOY_KEY", ssh: "prod-jump:/dev/shm/deploy.key", overwrite: true });
  await devshell.secret.delete({ key: "DEPLOY_KEY" });
  ```

## Security Rules

- Never pass plaintext secrets via command-line `--value` flags (intentionally unsupported).
- Do not print expanded secrets to stdout/stderr; outbound masking redacts active context secrets and their Base64 forms back to placeholders.
- Use `devshell secret scan [directory]` to check a workspace for accidental hardcoded secrets.
