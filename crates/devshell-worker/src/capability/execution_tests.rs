use super::*;
#[test]
fn parses_config_and_rejects_non_increasing_order() {
    let config: ExecutionConfig = serde_json::from_value(serde_json::json!({"environment":[{"order":1,"name":"variables","content":{}},{"order":2,"name":"direnv","content":{}}]})).unwrap();
    assert_eq!(config.environment[0].phase, "process");
    config.validate().unwrap();
    let duplicate: ExecutionConfig = serde_json::from_value(
        serde_json::json!({"environment":[{"order":2,"name":"x"},{"order":2,"name":"y"}]}),
    )
    .unwrap();
    assert!(duplicate.validate().is_err());
}
#[test]
fn variables_provider_sets_and_removes() {
    let mut env = BTreeMap::from([("REMOVE".into(), Some("old".into()))]);
    apply_variables(
        &mut env,
        &serde_json::json!({"set":{"ADD":"new"},"unset":["REMOVE"]}),
    )
    .unwrap();
    assert_eq!(env["ADD"].as_deref(), Some("new"));
    assert_eq!(env["REMOVE"], None);
}

#[test]
fn resolves_builtin_bubblewrap_and_platform_sandboxes() {
    use crate::capability::sandbox::{PreparedSandbox, SandboxContext};

    let bwrap_cfg: ExecutionConfig = serde_json::from_value(serde_json::json!({
        "sandbox": {
            "name": "bubblewrap",
            "content": { "args": ["--ro-bind", "/", "/"] }
        }
    }))
    .unwrap();
    let resolved_bwrap = process_sandbox(Some(&bwrap_cfg), SandboxContext::default())
        .unwrap()
        .expect("bubblewrap sandbox");
    match resolved_bwrap {
        PreparedSandbox::Wrapper {
            executable, args, ..
        } => {
            assert_eq!(executable, "bwrap");
            assert_eq!(args, vec!["--ro-bind", "/", "/"]);
        }
        #[cfg(target_os = "linux")]
        PreparedSandbox::Landlock { .. } => panic!("expected bubblewrap wrapper"),
    }

    let auto_cfg: ExecutionConfig = serde_json::from_value(serde_json::json!({
        "sandbox": {
            "name": "auto",
            "content": { "profile": "workspace-write" }
        }
    }))
    .unwrap();
    let cwd = Path::new("/tmp/workspace");
    let auto_result = process_sandbox(
        Some(&auto_cfg),
        SandboxContext {
            workspace_root: Some(cwd),
            cwd: Some(cwd),
            private_tmp_parent: None,
            env: None,
        },
    );
    #[cfg(target_os = "linux")]
    {
        if crate::capability::sandbox::landlock::probe_landlock_abi().is_ok() {
            match auto_result.unwrap().expect("linux auto resolves landlock") {
                PreparedSandbox::Landlock { env_overrides, .. } => {
                    assert!(env_overrides.iter().any(|(k, _)| k == "TMPDIR"));
                }
                PreparedSandbox::Wrapper { .. } => panic!("expected pre_exec landlock"),
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        match auto_result.unwrap().expect("macos auto resolves seatbelt") {
            PreparedSandbox::Wrapper {
                executable,
                args,
                env_overrides,
            } => {
                assert_eq!(executable, "/usr/bin/sandbox-exec");
                assert_eq!(args.first().map(String::as_str), Some("-p"));
                assert!(args[1].contains("/tmp/workspace"));
                assert!(env_overrides.iter().any(|(k, _)| k == "TMPDIR"));
            }
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        assert!(auto_result.is_err());
    }
}
