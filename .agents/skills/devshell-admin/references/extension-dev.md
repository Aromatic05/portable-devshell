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

In source repositories, keep `devshell-extension.json` formatted with 2-space indentation and only a lightweight stub under `capability.objects` (`[{ "id": "my-ext" }]`). During build, run `node scripts/write-extension-manifest.mjs <source-manifest> <dist-manifest> [--entry index.js] <modulePath>:<exportName>` to compile the `defineCapabilityObject(...)` descriptor into the full canonical `capability.objects` IR in the packaged manifest (standalone JS bundles without a build step can place the canonical descriptor directly in `devshell-extension.json`):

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
        "optional": true,
        "visibility": "model-hidden",
        "summary": "API key for upstream service"
      }
    ]
  },
  "optionalExtensionDependencies": {
    "browser": "^0.1.0"
  },
  "extensions": {
    "capability.objects": [
      { "id": "my-ext" }
    ],
    "skill.entries": [
      { "id": "my-ext-guide", "directory": "skills/my-ext-guide" }
    ]
  }
}
```

### Common Capabilities & Extension Points

- **Capabilities** (host-managed authority): `artifacts`, `assets`, `config.core`, `context.observe`, `database` (Host-managed SQLite; requires Node >= 24.12.0), `instance.events.publish`, `instance.manage`, `instance.observe`, `processes`, `secrets` (scoped to `extension:<id>`), `services` (typed cross-extension RPC), `toolcall.history`, `worker.delegate`, `worker.execute`, `worker.process`.
- **Extension Points** (contributions): `capability.objects` (unified CLI, model shim, Code Mode & opt-in MCP tools), `skill.entries`, `toolcall.review`, `toolcall.rewrite`, `execution.environment`, `execution.sandbox`, `services.provides`, `control.routes`, `control.streams`, `web.applications`, `web.pages`, `tui.pages`.
- **Activation**: Prefer `"lazy"` (optionally with `idleTimeoutMs`) unless the extension genuinely needs a live background process on startup (`"eager"`).

### Entrypoint (`index.js`)

Define each capability object once with `defineCapabilityObject` from `@portable-devshell/extension/capability` and bind it to `objects` (`capability.objects`):

```js
import { Type, defineCapabilityObject, objects } from "@portable-devshell/extension/capability";
import { entries as skillEntries } from "@portable-devshell/extension/skill";

export const myExtCapability = defineCapabilityObject({
  id: "my-ext",
  scopeLevel: "instance",
  summary: "Helpers for my-ext",
  methods: [
    {
      name: "ping",
      summary: "Return status",
      maintenanceWhenDisabled: true,
      input: Type.Object({ message: Type.Optional(Type.String({ minLength: 1 })) }, { additionalProperties: false }),
      cli: { positionals: ["message"] },
    },
    {
      name: "adminReset",
      summary: "Owner-only reset",
      visibility: "owner",
      mutating: true,
    },
  ],
});

export const myExtDescriptor = myExtCapability.descriptor;

export function activate(context) {
  context.register(objects, "my-ext", myExtCapability.bind({
    async ping(input, ctx) {
      return { ok: true, instance: ctx.instance, message: input.message ?? "pong" };
    },
    async adminReset() {
      return { reset: true };
    },
  }));
  context.register(skillEntries, "my-ext-guide", {
    directory: "skills/my-ext-guide",
  });
}
```

- Set `visibility: "owner"` for host-owner-only methods (excluded from model CLI, Code Mode, and MCP); set `maintenanceWhenDisabled: true` on read-only/maintenance methods that Owner root should still invoke when `[extensions.my-ext].enabled = false` on an instance; set `mcp: { enabled: true }` on model-visible methods that should also project into MCP `tools/list`.

## 4. Install, Validate, Reload & Debug Loop

Install directly from a built directory (or packaged `.dsext` bundle) — Control runs full candidate activation and 1:1 binding validation before switching the active generation:

```bash
devshell extension install /path/to/my-extension
devshell extension inspect my-ext      # Check state, capabilities, dependency DAG, errors
devshell my-ext ping hello             # Test projected CLI command (or @<instance> my-ext ping)
devshell code --dts my-ext             # Inspect generated Code Mode TypeScript signature
devshell --as stateless:local-pc my-ext ping               # Test downgraded model view as Owner
devshell auth explain /instances/local-pc/my-ext ping --as stateless:local-pc --json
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
