use super::*;

#[test]
fn resolves_workspace_root_private_tmp_and_exact_model_cli_socket() {
    let cfg: DeclarativeSandboxConfig = serde_json::from_value(serde_json::json!({
        "profile": "workspace-write",
        "allowRead": ["${HOME}/docs"],
        "allowWrite": ["${WORKSPACE}/out"]
    }))
    .unwrap();
    let env = BTreeMap::from([
        ("HOME".into(), Some("/home/tester".into())),
        (
            "DEVSHELL_MODEL_CLI_SOCKET".into(),
            Some("/run/user/1000/devshell/model-cli.sock".into()),
        ),
    ]);
    let policy = ResolvedSandboxPolicy::from_config(
        &cfg,
        SandboxContext {
            workspace_root: Some(Path::new("/repo")),
            cwd: Some(Path::new("/repo/packages/control")),
            private_tmp_parent: None,
            env: Some(&env),
        },
        Some(Path::new("/var/lib/devshell/sandbox-tmp")),
    )
    .unwrap();

    assert!(policy.write_paths.contains(&"/repo".to_string()));
    assert!(policy.write_paths.contains(&"/repo/out".to_string()));
    assert!(policy.read_paths.contains(&"/home/tester/docs".to_string()));
    assert!(
        policy
            .write_paths
            .contains(&"/var/lib/devshell/sandbox-tmp".to_string())
    );
    // Global /tmp and /var/tmp must NOT be writable by default.
    assert!(!policy.write_paths.contains(&"/tmp".to_string()));
    assert!(!policy.write_paths.contains(&"/var/tmp".to_string()));
    // Only exact socket path is allowed, never its parent directory.
    assert!(
        policy
            .write_paths
            .contains(&"/run/user/1000/devshell/model-cli.sock".to_string())
    );
    assert!(
        !policy
            .write_paths
            .contains(&"/run/user/1000/devshell".to_string())
    );
    assert_eq!(
        policy.unix_socket_paths,
        vec!["/run/user/1000/devshell/model-cli.sock".to_string()]
    );
    assert!(!policy.restrict_network);

    let ro_cfg: DeclarativeSandboxConfig =
        serde_json::from_value(serde_json::json!({ "profile": "read-only" })).unwrap();
    let ro_policy = ResolvedSandboxPolicy::from_config(
        &ro_cfg,
        SandboxContext {
            workspace_root: Some(Path::new("/repo")),
            cwd: Some(Path::new("/repo")),
            private_tmp_parent: None,
            env: Some(&env),
        },
        Some(Path::new("/var/lib/devshell/sandbox-tmp")),
    )
    .unwrap();
    assert!(ro_policy.read_paths.contains(&"/repo".to_string()));
    assert!(!ro_policy.write_paths.contains(&"/repo".to_string()));
}

#[test]
fn discovers_linked_git_worktree_and_common_git_dir() {
    let base =
        std::env::temp_dir().join(format!("devshell-worktree-discover-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let common_git = base.join("main-repo/.git");
    let worktree_git = common_git.join("worktrees/feat");
    let worktree_root = base.join("wt-feat");
    std::fs::create_dir_all(&worktree_git).unwrap();
    std::fs::create_dir_all(&worktree_root).unwrap();
    std::fs::write(worktree_git.join("commondir"), "../..\n").unwrap();
    std::fs::write(
        worktree_root.join(".git"),
        format!("gitdir: {}\n", worktree_git.display()),
    )
    .unwrap();

    let discovered = discover_git_worktree_dirs(&worktree_root);
    let expected_wt = std::fs::canonicalize(&worktree_git)
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let expected_common = std::fs::canonicalize(&common_git)
        .unwrap()
        .to_string_lossy()
        .into_owned();
    assert!(discovered.contains(&expected_wt));
    assert!(discovered.contains(&expected_common));

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn resolves_artifact_bundles_from_state_dir_and_instance_root() {
    let dir = crate::testing::temp_dir();
    let instance_root = dir.path().join("alpha");
    let state_dir = instance_root.join("state");
    let bundles_dir = instance_root.join("artifacts").join("bundles");
    std::fs::create_dir_all(&state_dir).unwrap();
    std::fs::create_dir_all(&bundles_dir).unwrap();
    let expected = std::fs::canonicalize(&bundles_dir)
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let cfg = DeclarativeSandboxConfig::default();

    // Process Host passes `<instance_root>/state` as private_tmp_parent.
    let from_state = ResolvedSandboxPolicy::from_config(
        &cfg,
        SandboxContext {
            workspace_root: None,
            cwd: None,
            private_tmp_parent: Some(&state_dir),
            env: None,
        },
        None,
    )
    .unwrap();
    assert!(from_state.read_paths.contains(&expected));
    assert!(!from_state.write_paths.contains(&expected));

    // Daemon passes `<instance_root>` directly.
    let from_root = ResolvedSandboxPolicy::from_config(
        &cfg,
        SandboxContext {
            workspace_root: None,
            cwd: None,
            private_tmp_parent: Some(&instance_root),
            env: None,
        },
        None,
    )
    .unwrap();
    assert!(from_root.read_paths.contains(&expected));
}
