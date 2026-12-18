use std::collections::BTreeMap;

use super::{
    BROKER_SOCKET_ENV, CTX_ID_ENV, PARENT_CALL_ID_ENV, TASK_ID_ENV, WORKSPACE_ENV,
    model_command_environment,
};

#[cfg(unix)]
#[test]
fn cli_and_mcp_worker_shells_reject_installer_before_any_work() {
    use crate::instance::sandbox::policy::DisabledSecurityPolicy;
    use crate::tool::{ToolCall, ToolCancellation, ToolProgressEmitter};
    use std::sync::Arc;
    let root = crate::testing::temp_dir();
    let shim = super::ModelDevshellShim {
        bin_dir: root.path().join("bin"),
        socket_file: root.path().join("worker.sock"),
    };
    for source in [None, Some("cli"), Some("mcp")] {
        let call = ToolCall {
            workspace: root.path().to_path_buf(),
            stateless: false,
            params: serde_json::Value::Null,
            ctx_id: "ctx".into(),
            operation_id: "call".into(),
            wait_handoff: false,
            grep_page_bytes: None,
            task_creation_id: None,
            source: source.map(str::to_string),
            policy: Arc::new(DisabledSecurityPolicy),
            cancellation: ToolCancellation::default(),
            progress: ToolProgressEmitter::new(|_| {}),
        };
        let environment = shim.environment(&call, None, None).unwrap();
        let mut env = BTreeMap::from([(super::WORKER_TOOL_ENV.to_string(), None)]);
        environment.inject(&mut env);
        assert_eq!(env[super::WORKER_TOOL_ENV].as_deref(), Some("1"));
        let output = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(include_str!("../../../../../../scripts/install-release.sh"))
            .env_clear()
            .envs(
                env.into_iter()
                    .filter_map(|(key, value)| value.map(|value| (key, value))),
            )
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(1));
        assert!(String::from_utf8_lossy(&output.stderr).contains("独立终端或 SSH"));
        assert!(output.stdout.is_empty());
    }
}

#[test]
fn authoritative_model_environment_overrides_caller_values() {
    let model = model_command_environment(
        "/run/worker.sock".to_string(),
        "ctx-real".to_string(),
        "call-real".to_string(),
        "/run/model-bin:/usr/bin".to_string(),
        Some("task-real"),
        "/repo".to_string(),
    );
    let mut env = BTreeMap::from([
        (CTX_ID_ENV.to_string(), Some("ctx-spoofed".to_string())),
        ("PATH".to_string(), Some("/malicious".to_string())),
    ]);
    model.inject(&mut env);
    assert_eq!(env[CTX_ID_ENV].as_deref(), Some("ctx-real"));
    assert_eq!(env[PARENT_CALL_ID_ENV].as_deref(), Some("call-real"));
    assert_eq!(env[TASK_ID_ENV].as_deref(), Some("task-real"));
    assert_eq!(env[WORKSPACE_ENV].as_deref(), Some("/repo"));
    assert_eq!(env[BROKER_SOCKET_ENV].as_deref(), Some("/run/worker.sock"));
    assert_eq!(env["PATH"].as_deref(), Some("/run/model-bin:/usr/bin"));
}

#[test]
fn bash_model_environment_explicitly_clears_inherited_process_task_binding() {
    let model = model_command_environment(
        "/run/worker.sock".to_string(),
        "ctx-real".to_string(),
        "call-real".to_string(),
        "/run/model-bin:/usr/bin".to_string(),
        None,
        "/repo".to_string(),
    );
    let mut env = BTreeMap::from([(
        TASK_ID_ENV.to_string(),
        Some("task-inherited-from-outer-process".to_string()),
    )]);

    model.inject(&mut env);

    assert_eq!(env.get(TASK_ID_ENV), Some(&None));
}
