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
