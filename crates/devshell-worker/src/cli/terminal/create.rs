use std::io::{self, IsTerminal};
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::capability::process::client::ProcessHostClient;
use crate::capability::process::{validate_terminal_dimensions, validate_terminal_name};
use crate::capability::rpc::bridge::send_request_with_timeout;
use crate::capability::rpc::request::{RpcRequest, RpcRequestContext};
use crate::daemon::process::daemon_is_responsive;
use crate::instance::InstanceName;
use crate::instance::storage::InstancePaths;
use crate::transport::endpoint::channel::EndpointPaths;

use super::discover::resolve_target_instance;
use super::format::{display_label, short_id};
use super::{ProcessDescriptor, RPC_TIMEOUT, attach};

const DEFAULT_COLS: u16 = 120;
const DEFAULT_ROWS: u16 = 36;
const STATELESS_CONTEXT_ID: &str = "57a7e1e5-5000-8000-8000-000000000000";

pub(super) struct CreateOptions {
    pub(super) instance: Option<String>,
    pub(super) workspace: Option<PathBuf>,
    pub(super) stateless: bool,
    pub(super) name: Option<String>,
    pub(super) cwd: Option<PathBuf>,
    pub(super) shell: Option<String>,
    pub(super) cols: Option<u16>,
    pub(super) rows: Option<u16>,
    pub(super) detach: bool,
    pub(super) json: bool,
}

#[derive(Deserialize)]
struct TaskManageCreateResult {
    task: CreatedTaskRef,
}

#[derive(Deserialize)]
struct CreatedTaskRef {
    id: String,
}

pub(super) fn run_create(options: CreateOptions) -> Result<String, String> {
    if let Some(name) = options.name.as_deref() {
        validate_terminal_name(name).map_err(str::to_string)?;
    }
    if options.cols.is_some() || options.rows.is_some() {
        validate_terminal_dimensions(
            options.cols.unwrap_or(DEFAULT_COLS),
            options.rows.unwrap_or(DEFAULT_ROWS),
        )
        .map_err(str::to_string)?;
    }
    if !options.detach && (!io::stdin().is_terminal() || !io::stdout().is_terminal()) {
        return Err(
            "interactive terminal attach requires a TTY; pass --detach to create without attaching"
                .into(),
        );
    }

    let instance = resolve_target_instance(options.instance.as_deref())?;
    let current_dir = std::env::current_dir()
        .map_err(|error| format!("failed to read current directory: {error}"))?;
    let (workspace, cwd) = resolve_create_paths(
        &current_dir,
        options.workspace.as_deref(),
        options.cwd.as_deref(),
        options.stateless,
    )?;

    let (default_cols, default_rows) = if !options.detach && io::stdout().is_terminal() {
        crossterm::terminal::size().unwrap_or((DEFAULT_COLS, DEFAULT_ROWS))
    } else {
        (DEFAULT_COLS, DEFAULT_ROWS)
    };
    let cols = options.cols.unwrap_or(default_cols).clamp(1, 1000);
    let rows = options.rows.unwrap_or(default_rows).clamp(1, 1000);

    let (client, descriptor, raw_descriptor) = spawn_persistent_terminal(
        &instance,
        workspace.as_deref(),
        &cwd,
        options.name.as_deref(),
        options.shell.as_deref(),
        cols,
        rows,
    )?;

    if descriptor.id.is_empty() {
        return Err("created terminal descriptor missing id".to_string());
    }
    let id = descriptor.id.clone();
    let label = display_label(&descriptor);

    if options.detach {
        let mut summary = raw_descriptor;
        if let Value::Object(map) = &mut summary {
            map.insert("instance".into(), Value::String(instance.as_str().into()));
        }
        if options.json || !io::stdout().is_terminal() {
            return serde_json::to_string_pretty(&summary).map_err(|error| error.to_string());
        }
        let scope = workspace
            .as_ref()
            .map(|path| path.display().to_string())
            .unwrap_or_else(|| "(stateless)".to_string());
        return Ok(format!(
            "Created persistent terminal {label}\n  instance:  {instance}\n  id:        {id}\n  workspace: {scope}\n  attach:    devshell-worker terminal attach {} --takeover",
            options.name.as_deref().unwrap_or(&short_id(&id))
        ));
    }

    let scope = workspace
        .as_ref()
        .map(|path| path.display().to_string())
        .unwrap_or_else(|| "(stateless)".to_string());
    eprintln!(
        "[created {label} on {instance} · workspace: {scope} · Ctrl+] t: hand off to model · Ctrl+] d: detach]"
    );
    attach::run(client, &id, &label, true, true)?;
    Ok(String::new())
}

fn resolve_create_paths(
    current_dir: &Path,
    workspace: Option<&Path>,
    cwd: Option<&Path>,
    stateless: bool,
) -> Result<(Option<PathBuf>, PathBuf), String> {
    let abs = |path: &Path| -> PathBuf {
        if path.is_absolute() {
            path.to_path_buf()
        } else {
            current_dir.join(path)
        }
    };
    if stateless {
        let raw_cwd = cwd.map(abs).unwrap_or_else(|| current_dir.to_path_buf());
        let canonical_cwd = raw_cwd
            .canonicalize()
            .map_err(|error| format!("invalid cwd {}: {error}", raw_cwd.display()))?;
        if !canonical_cwd.is_dir() {
            return Err(format!(
                "cwd is not a directory: {}",
                canonical_cwd.display()
            ));
        }
        return Ok((None, canonical_cwd));
    }

    let raw_workspace = workspace
        .map(abs)
        .or_else(|| cwd.map(abs))
        .unwrap_or_else(|| current_dir.to_path_buf());
    let canonical_workspace = raw_workspace
        .canonicalize()
        .map_err(|error| format!("invalid workspace {}: {error}", raw_workspace.display()))?;
    if !canonical_workspace.is_dir() {
        return Err(format!(
            "workspace is not a directory: {}",
            canonical_workspace.display()
        ));
    }

    let raw_cwd = if workspace.is_some() {
        match cwd {
            Some(path) if path.is_absolute() => path.to_path_buf(),
            Some(path) => canonical_workspace.join(path),
            None => canonical_workspace.clone(),
        }
    } else {
        canonical_workspace.clone()
    };
    let canonical_cwd = raw_cwd
        .canonicalize()
        .map_err(|error| format!("invalid cwd {}: {error}", raw_cwd.display()))?;
    if !canonical_cwd.is_dir() {
        return Err(format!(
            "cwd is not a directory: {}",
            canonical_cwd.display()
        ));
    }
    Ok((Some(canonical_workspace), canonical_cwd))
}

fn workspace_relative_cwd(workspace: Option<&Path>, cwd: &Path) -> String {
    workspace
        .and_then(|root| cwd.strip_prefix(root).ok())
        .map(|relative| {
            if relative.as_os_str().is_empty() {
                "./".to_string()
            } else {
                format!("./{}", relative.display())
            }
        })
        .unwrap_or_else(|| cwd.to_string_lossy().into_owned())
}

fn spawn_persistent_terminal(
    instance: &InstanceName,
    workspace: Option<&Path>,
    cwd: &Path,
    name: Option<&str>,
    shell: Option<&str>,
    cols: u16,
    rows: u16,
) -> Result<(ProcessHostClient, ProcessDescriptor, Value), String> {
    let paths = InstancePaths::resolve(instance)?;
    let endpoints = EndpointPaths::resolve(instance)?;
    let cwd_arg = workspace_relative_cwd(workspace, cwd);

    // Prefer an already-running Process Host directly so we inherit its exact
    // security mode and execution configuration without touching the Worker.
    if let Some(client) = ProcessHostClient::connect(instance, &paths, &endpoints)? {
        let raw = client.call(
            "process.v1.spawn",
            json!({
                "command": shell.unwrap_or_default(),
                "interactive": true,
                "persistent": true,
                "tty": true,
                "name": name,
                "cwd": cwd_arg,
                "workspace": workspace,
                "cols": cols,
                "rows": rows,
            }),
            RPC_TIMEOUT,
        )?;
        let descriptor: ProcessDescriptor =
            serde_json::from_value(raw.clone()).map_err(|error| error.to_string())?;
        return Ok((client, descriptor, raw));
    }

    // Otherwise, ask the running Worker daemon to create the terminal via
    // task_manage so Process Host starts under the daemon's own security mode
    // and execution identity (preventing execution_identity mismatches).
    if !daemon_is_responsive(&endpoints) {
        return Err(format!(
            "instance '{instance}' is not running; start it first with 'devshell instance start {instance}' or 'devshell-worker start --instance {instance}'"
        ));
    }

    let mut params = serde_json::Map::new();
    params.insert("command".into(), json!("create"));
    if let Some(name) = name {
        params.insert("name".into(), json!(name));
    }
    if let Some(shell) = shell {
        params.insert("shell".into(), json!(shell));
    }
    params.insert("cols".into(), json!(cols));
    params.insert("rows".into(), json!(rows));
    params.insert("cwd".into(), json!(cwd_arg));
    let context = match workspace {
        Some(root) => RpcRequestContext {
            source: Some("cli".into()),
            workspace: Some(root.to_string_lossy().into_owned()),
            ..RpcRequestContext::default()
        },
        None => RpcRequestContext {
            ctx_id: Some(STATELESS_CONTEXT_ID.into()),
            context_mode: Some("stateless".into()),
            source: Some("mcp".into()),
            ..RpcRequestContext::default()
        },
    };

    let request = RpcRequest {
        owner: None,
        message_type: "request".into(),
        id: format!("cli-terminal-create-{}", Uuid::new_v4()),
        method: "task_manage".into(),
        params: Value::Object(params),
        context: Some(context),
    };
    let response = send_request_with_timeout(&endpoints.socket_file, &request, RPC_TIMEOUT)?;
    if !response.ok {
        return Err(response.error.map_or_else(
            || "failed to create terminal through Worker daemon".into(),
            |error| format!("{}: {}", error.code, error.message),
        ));
    }
    let created_value = response
        .result
        .ok_or_else(|| "Worker daemon returned no create result".to_string())?;
    let created: TaskManageCreateResult = serde_json::from_value(created_value)
        .map_err(|_| "Worker daemon response missing task.id".to_string())?;
    let client = ProcessHostClient::connect(instance, &paths, &endpoints)?
        .ok_or_else(|| "Process Host was not available after terminal creation".to_string())?;
    let raw = client.call(
        "process.v1.describe",
        json!({ "id": created.task.id }),
        RPC_TIMEOUT,
    )?;
    let descriptor: ProcessDescriptor =
        serde_json::from_value(raw.clone()).map_err(|error| error.to_string())?;
    Ok((client, descriptor, raw))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_create_paths_handles_relative_cwd_without_double_join() {
        let root = tempfile::tempdir().unwrap();
        let subdir = root.path().join("subdir");
        std::fs::create_dir_all(&subdir).unwrap();
        let canonical_root = root.path().canonicalize().unwrap();
        let canonical_subdir = subdir.canonicalize().unwrap();

        let (ws, cwd) =
            resolve_create_paths(root.path(), None, Some(Path::new("subdir")), false).unwrap();
        assert_eq!(ws, Some(canonical_subdir.clone()));
        assert_eq!(cwd, canonical_subdir);

        let (ws, cwd) = resolve_create_paths(
            root.path(),
            Some(Path::new(".")),
            Some(Path::new("subdir")),
            false,
        )
        .unwrap();
        assert_eq!(ws, Some(canonical_root));
        assert_eq!(cwd, canonical_subdir);

        let (ws, cwd) =
            resolve_create_paths(root.path(), None, Some(Path::new("subdir")), true).unwrap();
        assert_eq!(ws, None);
        assert_eq!(cwd, canonical_subdir);
    }

    #[test]
    fn workspace_relative_cwd_formats_root_subdir_and_external_paths() {
        let root = Path::new("/tmp/ws");
        assert_eq!(workspace_relative_cwd(Some(root), root), "./");
        assert_eq!(
            workspace_relative_cwd(Some(root), Path::new("/tmp/ws/sub/dir")),
            "./sub/dir"
        );
        assert_eq!(
            workspace_relative_cwd(Some(root), Path::new("/var/other")),
            "/var/other"
        );
        assert_eq!(
            workspace_relative_cwd(None, Path::new("/tmp/ws")),
            "/tmp/ws"
        );
    }
}
