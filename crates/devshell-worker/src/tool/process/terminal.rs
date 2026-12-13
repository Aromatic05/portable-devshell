use super::model::TaskCursor;
use super::scope::*;
use crate::capability::process::client::ProcessHostClient;
use crate::capability::process::{validate_terminal_dimensions, validate_terminal_name};
use crate::instance::InstanceName;
use crate::instance::storage::InstancePaths;
use crate::tool::contract::{catalog_entry_with_meta, serialize};
use crate::tool::{
    ToolCall, ToolCapability, ToolCatalogEntry, ToolError, ToolHandler, ToolName, ToolRegistry,
};
use crate::transport::endpoint::channel::EndpointPaths;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;

const DEFAULT_TERMINAL_COLS: u16 = 120;
const DEFAULT_TERMINAL_ROWS: u16 = 36;
const MAX_LISTED_COMPLETED_TASKS: usize = 10;

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InspectParams {
    /// Task or terminal ID to inspect (must be a PTY task or interactive terminal).
    #[schemars(length(min = 1))]
    task: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InspectSnapshot {
    seq: u64,
    rows: u16,
    cols: u16,
    cursor_row: u16,
    cursor_col: u16,
    alternate_screen: bool,
    text: String,
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct TaskInspectOutput {
    task: String,
    state: String,
    human_control: bool,
    seq: u64,
    rows: u16,
    cols: u16,
    cursor_row: u16,
    cursor_col: u16,
    alternate_screen: bool,
    text: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum TaskManageCommand {
    List,
    Create,
    Close,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, JsonSchema)]
#[serde(rename_all = "lowercase")]
enum TaskListState {
    #[default]
    All,
    Running,
    Exited,
}

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ManageParams {
    /// Management operation: list, create, or close.
    command: TaskManageCommand,
    /// Optional state filter for list: running, exited, or all (default all; ignored for create/close).
    #[serde(default)]
    state: Option<TaskListState>,
    /// Task or terminal ID to close (required for close; ignored for list/create).
    #[serde(default)]
    #[schemars(length(min = 1))]
    task: Option<String>,
    /// Optional human-readable name for create (1-64 ASCII alphanumeric or ._-).
    #[serde(default)]
    #[schemars(length(min = 1, max = 64))]
    name: Option<String>,
    /// Working directory for create (workspace-relative or absolute; required absolute in stateless mode), or optional directory prefix filter for list.
    #[serde(default)]
    #[schemars(length(min = 1))]
    cwd: Option<String>,
    /// Optional shell executable for lower-level create callers (omitted from model schema).
    #[serde(default)]
    #[schemars(skip)]
    shell: Option<String>,
    /// Optional initial terminal columns for lower-level create callers (omitted from model schema).
    #[serde(default)]
    #[schemars(skip)]
    cols: Option<u16>,
    /// Optional initial terminal rows for lower-level create callers (omitted from model schema).
    #[serde(default)]
    #[schemars(skip)]
    rows: Option<u16>,
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct TaskSummary {
    id: String,
    kind: String,
    persistent: bool,
    pty: bool,
    state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    command: Option<String>,
    human_control: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    exit_code: Option<i32>,
    created_at_ms: u128,
}

#[derive(Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct TaskManageOutput {
    #[serde(skip_serializing_if = "Option::is_none")]
    tasks: Option<Vec<TaskSummary>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    task: Option<TaskSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    task_id: Option<String>,
    /// Whether the termination request was accepted, not whether the task ended.
    #[serde(skip_serializing_if = "Option::is_none")]
    kill_requested: Option<bool>,
    /// Observed task state after a brief wait, which may still be running.
    #[serde(skip_serializing_if = "Option::is_none")]
    state: Option<String>,
}

struct TerminalTool {
    name: ToolName,
    instance: InstanceName,
}

impl ToolHandler for TerminalTool {
    fn name(&self) -> &ToolName {
        &self.name
    }

    fn catalog_entry(&self) -> ToolCatalogEntry {
        match self.name.as_str().as_str() {
            "task_inspect" => catalog_entry_with_meta::<InspectParams, TaskInspectOutput>(
                &self.name,
                "PTY-only: inspect the current visible terminal screen of a PTY task or persistent terminal without advancing cursors. For non-PTY command output, use task_input without input instead.",
                [ToolCapability::Read],
                json!({
                    "devshell": { "mcp": {
                        "annotations": {
                            "destructiveHint": false,
                            "idempotentHint": true,
                            "openWorldHint": false,
                            "readOnlyHint": true
                        },
                        "inputHints": {
                            "task": "PTY task or persistent terminal ID to inspect (fails on non-PTY pipe tasks; use task_input without input for pipe output)."
                        },
                        "title": "Inspect terminal screen"
                    }}
                }),
            ),
            _ => catalog_entry_with_meta::<ManageParams, TaskManageOutput>(
                &self.name,
                "Manage tasks and persistent interactive terminals in the current execution scope. Allowed fields per command: list -> {state?, cwd?}; create -> {name?, cwd?}; close -> {task}. Use create only when you need a persistent login shell or human terminal attach (it auto-respawns on shell exit and does not inject the model devshell CLI; prefer bash_run for one-shot commands or background services). A successful close request does not guarantee that the task has ended.",
                [ToolCapability::Execute],
                json!({
                    "devshell": { "mcp": {
                        "annotations": {
                            "destructiveHint": true,
                            "idempotentHint": false,
                            "openWorldHint": false,
                            "readOnlyHint": false
                        },
                        "inputHints": {
                            "command": "Operation: \"list\" (optional state/cwd filters), \"create\" (optional name/cwd), or \"close\" (requires task). Close returns taskId, killRequested, and observed state. If state is still running, poll with task_manage(command=\"list\") until it leaves running.",
                            "state": "Optional state filter for list only: \"running\", \"exited\", or \"all\" (default \"all\").",
                            "task": "Task or terminal ID to close (required for close).",
                            "name": "Optional name for create only (1-64 ASCII alphanumeric or ._-; must start with alphanumeric).",
                            "cwd": "Working directory for create (workspace-relative or absolute; required absolute in stateless mode), or optional directory prefix filter for list."
                        },
                        "title": "Manage tasks and interactive terminals"
                    }}
                }),
            ),
        }
    }

    fn call(&self, call: ToolCall) -> Result<Value, ToolError> {
        call.check_cancelled()?;
        match self.name.as_str().as_str() {
            "task_inspect" => {
                require_read(&call)?;
                let params: InspectParams = call.parse_params()?;
                if params.task.trim().is_empty() {
                    return Err(ToolError::new(
                        "tool.invalidArguments",
                        "task cannot be empty",
                    ));
                }
                let client = connect(&self.instance)?;
                let (descriptor, _lease) = require(&client, &call, &params.task)?;
                let raw_snapshot =
                    rpc(&client, "process.v1.inspect", json!({"id": params.task})).map_err(
                        |mut failure| {
                            if failure.code == "process.notTerminal" {
                                failure.message = "process has no PTY; use task_input without input to read non-PTY command output".into();
                            }
                            failure
                        },
                    )?;
                let snapshot: InspectSnapshot = serde_json::from_value(raw_snapshot)
                    .map_err(|failure| error(failure.to_string()))?;
                let output = TaskInspectOutput {
                    task: params.task,
                    state: descriptor["state"]
                        .as_str()
                        .unwrap_or("unknown")
                        .to_string(),
                    human_control: descriptor["humanControl"].as_bool().unwrap_or(false),
                    seq: snapshot.seq,
                    rows: snapshot.rows,
                    cols: snapshot.cols,
                    cursor_row: snapshot.cursor_row,
                    cursor_col: snapshot.cursor_col,
                    alternate_screen: snapshot.alternate_screen,
                    text: snapshot.text,
                };
                serialize(output)
            }
            _ => {
                let params: ManageParams = call.parse_params()?;
                match params.command {
                    TaskManageCommand::List => {
                        require_read(&call)?;
                        let paths = InstancePaths::resolve(&self.instance).map_err(error)?;
                        let endpoints = EndpointPaths::resolve(&self.instance).map_err(error)?;
                        let Some(client) =
                            ProcessHostClient::connect(&self.instance, &paths, &endpoints)
                                .map_err(error)?
                        else {
                            return serialize(TaskManageOutput {
                                tasks: Some(Vec::new()),
                                task: None,
                                cursor: None,
                                task_id: None,
                                kill_requested: None,
                                state: None,
                            });
                        };
                        let state_filter = params.state.unwrap_or_default();
                        let cwd_filter = params
                            .cwd
                            .as_deref()
                            .map(str::trim)
                            .filter(|value| !value.is_empty());
                        let mut active = Vec::new();
                        let mut completed = Vec::new();
                        for descriptor in client
                            .list()
                            .map_err(error)?
                            .as_array()
                            .ok_or_else(|| error("invalid resource list"))?
                        {
                            if scoped(&call, descriptor)? {
                                let summary = summarize(descriptor)?;
                                if !matches_list_filters(&summary, state_filter, cwd_filter) {
                                    continue;
                                }
                                if summary.state == "running" || summary.persistent {
                                    active.push(summary);
                                } else {
                                    completed.push(summary);
                                }
                            }
                        }
                        active.sort_by(|left, right| {
                            (right.state == "running")
                                .cmp(&(left.state == "running"))
                                .then_with(|| right.persistent.cmp(&left.persistent))
                                .then_with(|| right.created_at_ms.cmp(&left.created_at_ms))
                        });
                        completed.sort_by_key(|right| std::cmp::Reverse(right.created_at_ms));
                        completed.truncate(MAX_LISTED_COMPLETED_TASKS);
                        let mut tasks = active;
                        tasks.extend(completed);
                        serialize(TaskManageOutput {
                            tasks: Some(tasks),
                            task: None,
                            cursor: None,
                            task_id: None,
                            kill_requested: None,
                            state: None,
                        })
                    }
                    TaskManageCommand::Create => {
                        let ManageParams {
                            name,
                            cwd,
                            shell,
                            cols,
                            rows,
                            ..
                        } = params;
                        if let Some(name) = name.as_deref() {
                            validate_terminal_name(name).map_err(|message| {
                                ToolError::new("tool.invalidArguments", message)
                            })?;
                        }
                        let effective_cols = cols.unwrap_or(DEFAULT_TERMINAL_COLS);
                        let effective_rows = rows.unwrap_or(DEFAULT_TERMINAL_ROWS);
                        validate_terminal_dimensions(effective_cols, effective_rows)
                            .map_err(|message| ToolError::new("tool.invalidArguments", message))?;
                        if let Some(cwd) = cwd.as_deref()
                            && cwd.trim().is_empty()
                        {
                            return Err(ToolError::new(
                                "tool.invalidArguments",
                                "cwd cannot be empty",
                            ));
                        }
                        require_execute(&call)?;
                        if call.stateless {
                            match cwd.as_deref() {
                                Some(cwd) if std::path::Path::new(cwd).is_absolute() => {}
                                _ => {
                                    return Err(ToolError::new(
                                        "tool.invalidArguments",
                                        "absolute cwd is required in stateless mode",
                                    ));
                                }
                            }
                        }
                        let client = ProcessHostClient::ensure(&self.instance).map_err(error)?;
                        let id = call.creation_task_id()?;
                        let (created, _lease) = spawn(
                            &client,
                            &call,
                            &id,
                            json!({
                                "id": id,
                                "command": shell.unwrap_or_default(),
                                "interactive": true,
                                "persistent": true,
                                "tty": true,
                                "name": name,
                                "cwd": cwd.unwrap_or_else(|| "./".into()),
                                "workspace": (!call.stateless).then_some(&call.workspace),
                                "cols": effective_cols,
                                "rows": effective_rows,
                            }),
                        )?;
                        let result = summarize(&created).and_then(|task| {
                            if task.id != id {
                                return Err(error(
                                    "process descriptor task id does not match spawn request",
                                ));
                            }
                            let initial_cursor = TaskCursor {
                                generation: created["shellGeneration"].as_u64(),
                                ..TaskCursor::default()
                            }
                            .encode(&task.id);
                            serialize(TaskManageOutput {
                                tasks: None,
                                task: Some(task),
                                cursor: Some(initial_cursor),
                                task_id: None,
                                kill_requested: None,
                                state: None,
                            })
                        });
                        check_spawn_cancelled(&client, &call, &id, &created)
                            .and(result)
                            .map_err(|failure| confirmed_spawn_error(failure, &id))
                    }
                    TaskManageCommand::Close => {
                        let id = params
                            .task
                            .filter(|value| !value.trim().is_empty())
                            .ok_or_else(|| {
                                ToolError::new(
                                    "tool.invalidArguments",
                                    "task is required for close",
                                )
                            })?;
                        require_execute(&call)?;
                        let client = connect(&self.instance)?;
                        let (descriptor, _lease) = require(&client, &call, &id)?;
                        terminate(&client, &id, descriptor, Some(&call.cancellation))
                    }
                }
            }
        }
    }
}

fn matches_list_filters(
    summary: &TaskSummary,
    state_filter: TaskListState,
    cwd_filter: Option<&str>,
) -> bool {
    let state_matches = match state_filter {
        TaskListState::All => true,
        TaskListState::Running => summary.state == "running",
        TaskListState::Exited => summary.state != "running",
    };
    if !state_matches {
        return false;
    }
    let Some(filter) = cwd_filter else {
        return true;
    };
    let Some(task_cwd) = summary.cwd.as_deref() else {
        return false;
    };
    let normalized_filter = normalize_dir_prefix(filter);
    let normalized_cwd = normalize_dir_prefix(task_cwd);
    if normalized_filter.is_empty() {
        return true;
    }
    normalized_cwd == normalized_filter
        || normalized_cwd
            .strip_prefix(normalized_filter)
            .is_some_and(|rest| rest.starts_with('/') || rest.starts_with('\\'))
}

fn normalize_dir_prefix(raw: &str) -> &str {
    let trimmed = raw.trim();
    if trimmed == "/" || trimmed == "\\" {
        return trimmed;
    }
    trimmed.trim_end_matches(['/', '\\'])
}

fn summarize(descriptor: &Value) -> Result<TaskSummary, ToolError> {
    let id = descriptor["id"]
        .as_str()
        .ok_or_else(|| error("process descriptor missing id"))?
        .to_string();
    let persistent = descriptor["persistent"].as_bool().unwrap_or(false);
    let interactive = descriptor["interactive"].as_bool().unwrap_or(false);
    let kind = if persistent || interactive {
        "terminal"
    } else {
        "task"
    }
    .to_string();
    let pty = descriptor["pty"]
        .as_bool()
        .unwrap_or_else(|| descriptor["tty"].as_bool().unwrap_or(false));
    let state = descriptor["state"]
        .as_str()
        .unwrap_or("unknown")
        .to_string();
    let name = descriptor["name"].as_str().map(str::to_string);
    let cwd = descriptor["cwd"].as_str().map(str::to_string);
    let command = descriptor["command"].as_str().map(str::to_string);
    let human_control = descriptor["humanControl"].as_bool().unwrap_or(false);
    let exit_code = descriptor["exit"]["exitCode"]
        .as_i64()
        .and_then(|code| i32::try_from(code).ok());
    let created_at_ms = descriptor["createdAtMs"]
        .as_u64()
        .map(u128::from)
        .unwrap_or(0);
    Ok(TaskSummary {
        id,
        kind,
        persistent,
        pty,
        state,
        name,
        cwd,
        command,
        human_control,
        exit_code,
        created_at_ms,
    })
}

pub(crate) fn register_tools(
    registry: &mut ToolRegistry,
    instance: &InstanceName,
) -> Result<(), ToolError> {
    for name in ["task_inspect", "task_manage"] {
        registry.register(Arc::new(TerminalTool {
            name: ToolName::parse(name).map_err(error)?,
            instance: instance.clone(),
        }))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::ManageParams;
    use crate::tool::registry::normalize_schema;

    #[test]
    fn task_manage_normalized_schema_preserves_command_enum() {
        let mut schema = serde_json::to_value(schemars::schema_for!(ManageParams)).unwrap();
        normalize_schema(&mut schema);

        assert_eq!(schema.get("type"), Some(&json!("object")));
        assert_eq!(schema.get("additionalProperties"), Some(&json!(false)));
        assert_eq!(schema.get("required"), Some(&json!(["command"])));
        assert!(schema.get("oneOf").is_none());
        assert!(schema.get("anyOf").is_none());

        let command_prop = schema
            .get("properties")
            .and_then(|props| props.get("command"))
            .expect("command property must exist");
        let resolved_command = match command_prop.get("$ref").and_then(serde_json::Value::as_str) {
            Some(reference) => {
                let def_name = reference.strip_prefix("#/$defs/").expect("local $ref");
                schema
                    .get("$defs")
                    .and_then(|defs| defs.get(def_name))
                    .expect("referenced $defs entry")
            }
            None => command_prop,
        };
        assert_eq!(
            resolved_command.get("enum"),
            Some(&json!(["list", "create", "close"]))
        );
        let properties = schema.get("properties").unwrap();
        assert!(properties.get("state").is_some());
        assert!(properties.get("name").is_some());
        assert!(properties.get("cwd").is_some());
        assert!(properties.get("task").is_some());
        assert!(properties.get("shell").is_none());
        assert!(properties.get("cols").is_none());
        assert!(properties.get("rows").is_none());
    }

    #[test]
    fn task_list_filters_by_state_and_cwd_prefix() {
        let make = |id: &str, state: &str, cwd: Option<&str>| super::TaskSummary {
            id: id.into(),
            kind: "task".into(),
            persistent: false,
            pty: false,
            state: state.into(),
            name: None,
            cwd: cwd.map(str::to_string),
            command: Some("cargo test".into()),
            human_control: false,
            exit_code: (state != "running").then_some(0),
            created_at_ms: 1,
        };
        let running = make("t1", "running", Some("/repo/wt-a/crates/worker"));
        let exited = make("t2", "exited", Some("/repo/wt-a"));
        let other_wt = make("t3", "running", Some("/repo/wt-ab"));

        assert!(super::matches_list_filters(&running, super::TaskListState::Running, None));
        assert!(!super::matches_list_filters(&exited, super::TaskListState::Running, None));
        assert!(super::matches_list_filters(&exited, super::TaskListState::Exited, None));
        assert!(super::matches_list_filters(
            &running,
            super::TaskListState::All,
            Some("/repo/wt-a/")
        ));
        assert!(super::matches_list_filters(
            &exited,
            super::TaskListState::All,
            Some("/repo/wt-a")
        ));
        assert!(!super::matches_list_filters(
            &other_wt,
            super::TaskListState::All,
            Some("/repo/wt-a")
        ));
    }

    #[test]
    fn task_manage_params_reject_unknown_fields_and_ignore_known_cross_command_fields() {
        let parsed: ManageParams = serde_json::from_value(json!({
            "command": "create",
            "task": "ignored-for-create",
            "name": "shell-a",
            "cwd": "./",
            "shell": "/bin/sh",
            "cols": 80,
            "rows": 24
        }))
        .expect("known cross-command fields should deserialize");
        assert_eq!(parsed.command, super::TaskManageCommand::Create);

        let err = serde_json::from_value::<ManageParams>(json!({
            "command": "create",
            "workdir": "./"
        }))
        .err()
        .expect("unknown misspelled fields must fail deserialization");
        assert!(err.to_string().contains("unknown field"), "{err}");
    }
}
