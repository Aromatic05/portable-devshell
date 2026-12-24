use std::sync::Arc;

use super::FileToolState;

#[test]
fn write_lock_registry_reuses_live_locks_and_prunes_released_paths() {
    let state = FileToolState::new();
    let first = state.write_lock(std::path::Path::new("/workspace/a"));
    let same = state.write_lock(std::path::Path::new("/workspace/a"));
    assert!(Arc::ptr_eq(&first, &same));
    drop((first, same));

    for index in 0..100 {
        drop(state.write_lock(std::path::Path::new(&format!("/workspace/stale-{index}"))));
    }
    let live = state.write_lock(std::path::Path::new("/workspace/live"));
    assert_eq!(state.write_locks.lock().unwrap().len(), 1);
    assert!(Arc::strong_count(&live) >= 1);
}

#[test]
fn workspace_security_policy_allows_readonly_artifact_bundle_reads_only() {
    use crate::{ToolCall, ToolCancellation, ToolProgressEmitter};
    use devshell_worker_core::artifact::bundle::{
        ArtifactBundleStore, ArtifactDirectoryCommitInput, ArtifactDirectoryEntryInput,
    };
    use devshell_worker_core::instance::sandbox::{
        SecurityMode, build_security_policy_with_read_only_roots,
    };

    let root = tempfile::TempDir::new().unwrap();
    let workspace = root.path().join("workspace");
    let outside = root.path().join("outside");
    std::fs::create_dir_all(&workspace).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("secret.txt"), "nope").unwrap();

    let bundles = ArtifactBundleStore::new(root.path().join("artifacts/bundles")).unwrap();
    let committed = bundles
        .commit(ArtifactDirectoryCommitInput {
            staging_path: None,
            entries: Some(vec![ArtifactDirectoryEntryInput {
                path: "index.md".to_string(),
                utf8: Some("# Artifact Index\n".to_string()),
                base64: None,
            }]),
            kind: Some("web.fetch".to_string()),
            ttl_seconds: Some(3600),
            remove_staging: false,
        })
        .unwrap();

    let policy = build_security_policy_with_read_only_roots(
        SecurityMode::Workspace,
        vec![bundles.canonical_root().to_path_buf()],
    );
    let call = ToolCall {
        workspace: workspace.clone(),
        stateless: false,
        params: serde_json::Value::Null,
        ctx_id: "ctx-1".to_string(),
        operation_id: "op-1".to_string(),
        wait_handoff: false,
        grep_page_bytes: None,
        task_creation_id: None,
        source: None,
        policy,
        cancellation: ToolCancellation::default(),
        progress: ToolProgressEmitter::new(|_| {}),
    };

    let index_path = std::path::Path::new(&committed.path).join("index.md");
    let index_str = index_path.to_string_lossy().into_owned();
    // Read inside real directory Artifact succeeds under workspace mode
    let (_, resolved) = super::resolve_existing(&call, &index_str, false).unwrap();
    assert_eq!(
        resolved.canonical,
        std::fs::canonicalize(&index_path).unwrap()
    );

    // Write inside real directory Artifact is denied
    let write_err = super::resolve_existing(&call, &index_str, true).unwrap_err();
    assert_eq!(write_err.code, "security.denied");
    let create_err = super::resolve_create(&call, &index_str).unwrap_err();
    assert_eq!(create_err.code, "security.denied");

    // Arbitrary absolute path outside both workspace and bundles root is denied
    let outside_str = outside.join("secret.txt").to_string_lossy().into_owned();
    let outside_err = super::resolve_existing(&call, &outside_str, false).unwrap_err();
    assert_eq!(outside_err.code, "security.denied");
}

#[test]
fn file_read_emits_truncated_true_when_text_selector_truncates_and_multi_op_edit_streams_sparse() {
    use crate::file::edit::FileEditTool;
    use crate::file::read::FileReadTool;
    use crate::file::state::FULL_SNAPSHOT_LIMIT;
    use crate::{ToolCall, ToolCancellation, ToolHandler, ToolProgressEmitter};
    use devshell_worker_core::artifact::store::ArtifactStore;
    use devshell_worker_core::instance::sandbox::{SecurityMode, build_security_policy};

    let root = tempfile::TempDir::new().unwrap();
    let workspace = root.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();

    // Build a >4 MiB text file (multi-line) so snapshot is Sparse.
    let mut big = String::with_capacity(FULL_SNAPSHOT_LIMIT + 128 * 1024);
    big.push_str("HEADER_ANCHOR\n");
    big.push_str("old_value = 1\n");
    let line = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n";
    while big.len() <= FULL_SNAPSHOT_LIMIT + 64 * 1024 {
        big.push_str(line);
    }
    let big_path = workspace.join("big.txt");
    std::fs::write(&big_path, &big).unwrap();
    std::fs::write(workspace.join("small.txt"), "hello\n").unwrap();

    let state = Arc::new(FileToolState::new());
    let artifacts = Arc::new(ArtifactStore::new(root.path().join("artifacts")).unwrap());
    let read_tool = FileReadTool::new(Arc::clone(&state), Arc::clone(&artifacts));
    let edit_tool = FileEditTool::new(Arc::clone(&state));
    let policy = build_security_policy(SecurityMode::Workspace);

    let make_call = |params: serde_json::Value| ToolCall {
        workspace: workspace.clone(),
        stateless: false,
        params,
        ctx_id: "ctx-test".to_string(),
        operation_id: "op-1".to_string(),
        wait_handoff: false,
        grep_page_bytes: None,
        task_creation_id: None,
        source: None,
        policy: Arc::clone(&policy),
        cancellation: ToolCancellation::default(),
        progress: ToolProgressEmitter::new(|_| {}),
    };

    // 1. Default paginated text read on big.txt (>300 lines) must emit truncated: true and nextSelector.
    let read_res = read_tool
        .call(make_call(serde_json::json!({
            "files": [
                { "path": "./big.txt" },
                { "path": "./small.txt" }
            ]
        })))
        .unwrap();
    let big_entry = &read_res["files"][0];
    assert_eq!(big_entry["truncated"], true, "{big_entry}");
    assert!(big_entry.get("nextSelector").is_some(), "{big_entry}");

    // Full read on small.txt must omit truncated.
    let small_entry = &read_res["files"][1];
    assert!(small_entry.get("truncated").is_none(), "{small_entry}");

    // 2. Multi-operation edit touching >4 MiB sparse big.txt and small.txt succeeds via streaming validation.
    let edit_res = edit_tool
        .call(make_call(serde_json::json!({
            "changes": concat!(
                "*** Begin Edit\n",
                "*** Patch File: ./big.txt\n",
                "@@\n",
                " HEADER_ANCHOR\n",
                "-old_value = 1\n",
                "+new_value = 2\n",
                "*** Patch File: ./small.txt\n",
                "@@\n",
                "-hello\n",
                "+world\n",
                "*** End Edit"
            )
        })))
        .unwrap();
    assert_eq!(edit_res["operations"][0]["status"], "applied", "{edit_res}");
    assert_eq!(edit_res["operations"][1]["status"], "applied", "{edit_res}");
    assert!(
        std::fs::read_to_string(&big_path)
            .unwrap()
            .starts_with("HEADER_ANCHOR\nnew_value = 2\n")
    );
    assert_eq!(
        std::fs::read_to_string(workspace.join("small.txt")).unwrap(),
        "world\n"
    );
}

#[test]
fn file_edit_rejects_second_patch_block_on_dirty_sparse_large_file() {
    use crate::file::edit::FileEditTool;
    use crate::file::read::FileReadTool;
    use crate::file::state::FULL_SNAPSHOT_LIMIT;
    use crate::{ToolCall, ToolCancellation, ToolHandler, ToolProgressEmitter};
    use devshell_worker_core::artifact::store::ArtifactStore;
    use devshell_worker_core::instance::sandbox::{SecurityMode, build_security_policy};

    let root = tempfile::TempDir::new().unwrap();
    let workspace = root.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();

    let big_path = workspace.join("big-two-patches.txt");
    let mut big = String::with_capacity(FULL_SNAPSHOT_LIMIT + 128 * 1024);
    big.push_str("HEADER_ANCHOR\nold_a = 1\nold_b = 2\n");
    let filler = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n";
    while big.len() <= FULL_SNAPSHOT_LIMIT + 64 * 1024 {
        big.push_str(filler);
    }
    std::fs::write(&big_path, &big).unwrap();

    let state = Arc::new(FileToolState::new());
    let artifacts = Arc::new(ArtifactStore::new(root.path().join("artifacts")).unwrap());
    let read_tool = FileReadTool::new(Arc::clone(&state), Arc::clone(&artifacts));
    let edit_tool = FileEditTool::new(Arc::clone(&state));
    let policy = build_security_policy(SecurityMode::Workspace);

    let make_call = |params: serde_json::Value| ToolCall {
        workspace: workspace.clone(),
        stateless: false,
        params,
        ctx_id: "ctx-test".to_string(),
        operation_id: "op-2".to_string(),
        wait_handoff: false,
        grep_page_bytes: None,
        task_creation_id: None,
        source: None,
        policy: Arc::clone(&policy),
        cancellation: ToolCancellation::default(),
        progress: ToolProgressEmitter::new(|_| {}),
    };

    read_tool
        .call(make_call(serde_json::json!({
            "files": [{ "path": "./big-two-patches.txt", "selector": "1-10" }]
        })))
        .unwrap();

    let res = edit_tool
        .call(make_call(serde_json::json!({
            "changes": concat!(
                "*** Begin Edit\n",
                "*** Patch File: ./big-two-patches.txt\n",
                "@@\n",
                " HEADER_ANCHOR\n",
                "-old_a = 1\n",
                "+new_a = 1\n",
                "*** Patch File: ./big-two-patches.txt\n",
                "@@\n",
                " HEADER_ANCHOR\n",
                "-old_b = 2\n",
                "+new_b = 2\n",
                "*** End Edit"
            )
        })))
        .unwrap();
    assert_eq!(res["operations"][0]["status"], "notExecuted", "{res}");
    assert_eq!(res["operations"][1]["status"], "failed", "{res}");
    assert_eq!(
        res["operations"][1]["error"]["code"], "tool.invalidArguments",
        "{res}"
    );
    let message = res["operations"][1]["error"]["message"]
        .as_str()
        .unwrap_or_default();
    assert!(
        message.contains("combine hunks into a single Update File block"),
        "unexpected error message: {message}"
    );
    assert!(
        std::fs::read_to_string(&big_path)
            .unwrap()
            .starts_with("HEADER_ANCHOR\nold_a = 1\nold_b = 2\n"),
        "rejected change-set must not modify the large file"
    );
}
