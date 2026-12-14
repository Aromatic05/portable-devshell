# Extending portable-devshell: Custom Extensions & Skills

Use this guide when asked to **extend `portable-devshell`** — either by authoring an Agent Skill (lightweight workflows/scripts) or by developing a full Control Extension (ABI `5.2.0` / Manifest `1.4.0`).

## 1. Skill vs Extension — Pick the Right Mechanism

| Need | Choose | Why |
| :--- | :--- | :--- |
| Reusable agent instructions, checklists, or small scripts run inside a workspace/Worker | **Agent Skill** (`SKILL.md` + optional files) | Zero build step, layered discovery (`project` → `managed` → `global`), pushable to remote Workers via `devshell skill push` |
| New `devshell <cmd>` CLI/model commands, Code Mode `devshell.<ns>.*` APIs, MCP tools, WebUI/TUI pages, Vault secrets, SQLite state, or cross-extension services | **Control Extension** (`devshell-extension.json` + JS entry) | Sandboxed in Control, strict capability/declaration validation, atomic generation upgrades & rollback |

## 2. Authoring a Custom Agent Skill

Discovery priority on Control:
1. Project: `<workspace>/.agents/skills/<name>/SKILL.md`
2. Managed: `~/.devshell/skills/<name>/SKILL.md`
3. Global: `${XDG_CONFIG_HOME:-$HOME/.config}/agents/skills/<name>/SKILL.md`

Minimal `SKILL.md`:

```markdown
---
name: my-workflow
description: When to load this skill and what problem it solves.
---

# My Workflow

Step-by-step instructions for the agent...
```

Test and distribute from the host CLI:

```bash
devshell skill list --workspace /path/to/project
devshell skill load my-workflow --workspace /path/to/project
devshell skill push my-workflow <remote-instance> --workspace /path/to/project
```

## 3. Developing a Custom Control Extension

Extensions always run on **Control** (Workers never load extensions directly). Every runtime registration in `activate(context)` must match `devshell-extension.json` **1:1** — undeclared registrations or missing bindings fail candidate validation.

### Minimal Directory Layout

```text
my-extension/
  devshell-extension.json
  index.js
  skills/
    my-ext-guide/
      SKILL.md
```

### Manifest (`devshell-extension.json`, Schema `1.4.0` / ABI `5.2.0`)

```json
{
  "schemaVersion": "1.4.0",
  "apiVersion": "5.2.0",
  "activation": "lazy",
  "idleTimeoutMs": 60000,
  "id": "my-ext",
  "name": "My Extension",
  "version": "0.1.0",
  "entry": "index.js",
  "capabilities": ["secrets", "worker.execute"],
  "secrets": {
    "slots": [
      {
        "key": "MY_API_KEY",
        "required": false,
        "visibility": "model-hidden",
        "description": "API key for upstream service"
      }
    ]
  },
  "optionalExtensionDependencies": {
    "browser": "^0.1.0"
  },
  "extensions": {
    "cli.native-commands": [
      { "id": "my-ext", "title": "My Ext", "summary": "Host CLI for my-ext", "usage": "my-ext <cmd>" }
    ],
    "cli.model-commands": [
      { "id": "my-ext", "title": "My Ext", "summary": "Model CLI for my-ext", "usage": "my-ext <cmd>" }
    ],
    "code.objects": [
      {
        "id": "myExt",
        "scopeLevel": "control",
        "summary": "Code Mode helpers for my-ext",
        "methods": [
          {
            "name": "ping",
            "summary": "Return status",
            "audiences": ["native", "model"],
            "inputSchema": { "type": "object", "additionalProperties": false }
          }
        ]
      }
    ],
    "skill.entries": [
      { "id": "my-ext-guide", "directory": "skills/my-ext-guide" }
    ]
  }
}
```

### Common Capabilities & Extension Points

- **Capabilities** (host-managed authority): `artifacts`, `assets`, `config.core`, `context.observe`, `database` (Host-managed SQLite; requires Node >= 24.12.0), `instance.events.publish`, `instance.manage`, `instance.observe`, `processes`, `secrets` (scoped to `extension:<id>`), `services` (typed cross-extension RPC), `toolcall.history`, `worker.delegate`, `worker.execute`, `worker.process`.
- **Extension Points** (contributions): `cli.native-commands`, `cli.model-commands`, `code.objects`, `skill.entries`, `mcp.tools`, `toolcall.review`, `toolcall.rewrite`, `execution.environment`, `services.provides`, `control.routes`, `control.streams`, `web.applications`, `web.pages`, `tui.pages`.
- **Activation**: Prefer `"lazy"` (optionally with `idleTimeoutMs`) unless the extension genuinely needs a live background process on startup (`"eager"`).

### Entrypoint (`index.js`)

```js
import { modelCommands, nativeCommands } from "@portable-devshell/extension/cli";
import { objects } from "@portable-devshell/extension/code";
import { entries as skillEntries } from "@portable-devshell/extension/skill";

export function activate(context) {
  context.register(nativeCommands, "my-ext", async (argv) => ({
    kind: "text",
    text: `native ok: ${argv.join(" ")}`,
  }));
  context.register(modelCommands, "my-ext", async (argv) => ({
    kind: "json",
    value: { ok: true, argv },
  }));
  context.register(objects, "myExt", {
    async ping() {
      return { ok: true };
    },
  });
  context.register(skillEntries, "my-ext-guide", {
    directory: "skills/my-ext-guide",
  });
}
```

## 4. Install, Validate, Reload & Debug Loop

Install directly from a built directory (or packaged `.dsext` bundle) — Control runs full candidate activation and 1:1 binding validation before switching the active generation:

```bash
devshell extension install /path/to/my-extension
devshell extension inspect my-ext      # Check state, capabilities, dependency DAG, errors
devshell my-ext hello                  # Test native command
devshell code --dts myExt              # Inspect generated Code Mode TypeScript signature
devshell secret slots --extension my-ext
```

Iterate without restarting Control:

```bash
devshell extension update /path/to/my-extension   # Atomic new generation validation + switch
devshell extension reload my-ext                  # Re-activate current generation
devshell logs                                     # Inspect Control / sandbox logs
```

## 5. Developing Inside the `portable-devshell` Monorepo

When modifying DevShell core or official extensions in the source repository, read [contributing.md](contributing.md) for the full repository layout, build/test/`testspace` workflows, isolated `HOME` requirements, `pnpm typecheck` / `pnpm lint` / `pnpm version:check` gates, and commit conventions.
