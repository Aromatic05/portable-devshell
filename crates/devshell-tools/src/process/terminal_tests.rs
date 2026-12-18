use serde_json::json;

use super::ManageParams;
use crate::registry::normalize_schema;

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

    assert!(super::matches_list_filters(
        &running,
        super::TaskListState::All,
        Some("/")
    ));
    assert!(super::matches_list_filters(
        &running,
        super::TaskListState::Running,
        None
    ));
    assert!(!super::matches_list_filters(
        &exited,
        super::TaskListState::Running,
        None
    ));
    assert!(super::matches_list_filters(
        &exited,
        super::TaskListState::Exited,
        None
    ));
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
