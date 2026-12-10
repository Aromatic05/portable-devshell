---
name: devshell-remote
description: Operate across remote DevShell instances, transfer files/artifacts between hosts, and run concurrent multi-instance checks in Code Mode. Use when inspecting remote logs/configs, editing remote files, copying artifacts across machines, or coordinating multiple DevShell instances.
metadata:
  devshell-extension: instance
  devshell-requires: remote
---

# DevShell Remote & Multi-Instance Workflow

Use this guide whenever a task targets another DevShell instance or coordinates multiple instances.

## 1. Check Endpoint Type First

Inspect your available tool list to determine which routing mode applies:

### A. Auto Endpoints (Pi / Agent / MCP Shim — `code_eval` present, no `environ_remote`)
- Do **not** look for or call `environ_remote`; remote attachments are managed automatically.
- Discover allowed instances via `bash_run`: `devshell instance list` (optionally `--tag <tag>`, or `devshell instance status <name>`), or in `code_eval` via `await devshell.instance.list()` (optionally `{ tag: "<tag>" }`).
- Pass the instance **name** in `instance: "<name>"` directly on supported JSON tools (`bash_run`, `file_read`, `file_glob`, `file_grep`, `task_*`, and JSON `file_edit` in OpenCode / MCP Shim).
- Only when using **freeform** `file_edit` (Pi, where input is raw patch text with no JSON wrapper), prepend `instance: <name>` on the first line before `*** Begin Patch`.
- The first remote call automatically attaches the remote Worker's `$HOME` as its default workspace.
- Short numeric task handles (`task=1`, ...) track their owning `instance` automatically; polling `task_input({ task: 1 })` routes back to the same remote instance.

### B. Manual MCP Endpoints (`openai-session` / `agy-session` / `explicit` — `environ_remote` is present)
- Run `devshell instance list` (or `devshell instance status <name>`) via `bash_run`, or `await devshell.instance.list()` in `code_eval`, to obtain the Context-scoped opaque `handle`.
- Attach the remote instance with an **absolute** remote `workspace` before calling Worker tools, `code_eval`, or `devshell artifact transfer` on it:
  `environ_remote(command="attach", handle="<opaque-handle>", workspace="/absolute/remote/path")`
  (Always pass an absolute `workspace`; omitting `workspace` does **not** attach `$HOME` and subsequent calls will fail with `mcp.contextWorkspaceRequired`.)
- `environ_remote(attach)` returns the attached instance's `name`. Use `instance: "<name>"` on subsequent Worker tools; in `code_eval`, reference the attached peer by opaque `handle` (`devshell.instance({ handle: "<opaque-handle>", workspace: "/absolute/remote/path" })`).

### C. Stateless MCP Endpoint (`/stateless` — `environ_info` and `environ_remote` are hidden; stateless `code_eval` requires explicit absolute `workspace` for `source`)
- Discover allowed instances via `bash_run`: `devshell instance list` (with an explicit absolute `cwd`), or in stateless `code_eval` via `await devshell.instance.list()` (passing an explicit absolute `workspace` alongside `source`).
- There is no Context or default `$HOME` attachment: pass `instance: "<name>"` together with explicit absolute paths (`file_*`), absolute `cwd` (`bash_run`, `task_manage(create)`), or an explicit absolute `workspace` (`code_eval` `source`) on every call.

## 2. Remote Path Discipline

- On auto endpoints, a newly attached remote instance defaults to its `homeDirectory` (`$HOME`).
- **Never** run broad `file_glob` or `file_grep` over `./` on a remote `$HOME`. Always pass an explicit subdirectory or file path (e.g. `/var/log/app`, `/srv/project/src`, or `./project-dir`).
- Pass explicit `cwd` on remote `bash_run` calls when operating inside a project directory.

## 2.5. Multi-Device Workspace Environments (`devshell instance env`)

- Control stores per-workspace multi-device bindings centrally under `~/.devshell/control/environments/<sha256>.toml` (without touching project repositories). Each entry declares an `instance`, its absolute `workspace`, and an optional `description` of that machine's role in the project.
- **On manual MCP endpoints (`environ_info` present):** calling `environ_info(workspace=...)` automatically loads the matching workspace environment, attaches all ACL-allowed remote instances to their declared absolute workspaces, and reports available/unavailable peers (including their `workspace`, `description`, and `handle`) directly in `comment`.
- **Querying from any endpoint:** run `devshell instance env` (or `devshell instance env show`) via `bash_run` to inspect the current workspace's visible peer instances, absolute paths, descriptions, readiness, and opaque handles, or `devshell instance env list` to list all visible workspace environments.
- **Configuring (host CLI):** users manage bindings from the host CLI with `devshell instance env set <target>=<abs-workspace> [...] [--description <text>] [--target-description <target>=<text>]`, `unset`, `show`, `list`, `validate`, and `delete`.
- Workspace environments only declare paths and attach remote workspaces—they never clone repositories, sync files, or install dependencies implicitly.

## 3. Cross-Instance File & Binary Transfer

- Prefer `devshell.artifact.transfer(...)` in `code_eval` (or `devshell artifact transfer <src-instance> <path:<path>|artifact:<handle>> <dst-instance> <dst-path> [--source-workspace <abs>] [--target-workspace <abs>] [--overwrite]` in `bash_run`) for moving files, archives, logs, or binaries between ACL-allowed instances instead of printing file contents with `cat` and rewriting them.
- Model transfers are governed by the entry instance's `security.remote` ACL and cannot target the Control `"host"`.
- Run `devshell artifact --help` (or `devshell.help("artifact")` in `code_eval`) for exact flags and signatures.
- To copy a Skill with executable scripts to remote instances' `~/.devshell/skills/<name>/`, use the local CLI `devshell skill push <name|--all> <instance...>` or `devshell skill push <name|--all> --tag <tag>`.

## 4. Multi-Instance Orchestration with `code_eval`

For multi-step remote inspection, config diffing, or concurrent collection across hosts, prefer `code_eval` over sequential tool calls. Use `Promise.allSettled` (and batch large fleets in groups of ~8–12) so one offline or slow host does not abort the entire check:

```js
// Auto endpoint: bind by instance name (auto-attaches remote instance even with withWorkspace)
const hosts = ["prod-a", "prod-b", "prod-c"];

const results = await Promise.allSettled(
  hosts.map(async (name) => {
    const box = devshell.instance(name).withWorkspace("/srv/app");
    const res = await box.file.read({ files: [{ path: "./config.toml", view: "raw" }] });
    return { name, content: res.files[0]?.content ?? null };
  }),
);

// Manual MCP endpoint: bind by attached opaque handle
// const box = devshell.instance({ handle: "<opaque-handle>", workspace: "/srv/app" });

results.map((entry, i) =>
  entry.status === "fulfilled"
    ? { ok: true, ...entry.value }
    : { ok: false, name: hosts[i], error: String(entry.reason) },
);
```

Call `devshell.help()` or `devshell.help("instance")` inside `code_eval` whenever you need exact `.d.ts` signatures.
