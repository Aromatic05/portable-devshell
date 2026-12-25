use super::*;
use crate::{ToolCancellation, ToolProgressEmitter};
use devshell_worker_core::instance::sandbox::{SecurityMode, build_security_policy};
use tempfile::tempdir;

fn search_call(workspace: &Path, mode: SecurityMode) -> ToolCall {
    ToolCall {
        workspace: workspace.to_path_buf(),
        stateless: false,
        params: serde_json::Value::Null,
        ctx_id: "search-tests".to_string(),
        operation_id: "search-tests".to_string(),
        wait_handoff: false,
        grep_page_bytes: None,
        task_creation_id: None,
        source: None,
        policy: build_security_policy(mode),
        cancellation: ToolCancellation::default(),
        progress: ToolProgressEmitter::new(|_| {}),
    }
}

#[test]
fn ancestor_gitignore_applies_to_subdirectory_searches() {
    let dir = tempdir().unwrap();
    let repo = dir.path();
    std::fs::create_dir_all(repo.join(".git")).unwrap();
    std::fs::create_dir_all(repo.join("packages/shared/dist")).unwrap();
    std::fs::create_dir_all(repo.join("packages/shared/src")).unwrap();
    std::fs::write(
        repo.join(".gitignore"),
        "dist/\n/root-only/\n/packages/shared/generated/\n*.log\n",
    )
    .unwrap();
    std::fs::write(repo.join("packages/shared/.gitignore"), "!important.log\n").unwrap();

    let call = search_call(repo, SecurityMode::Workspace);
    let (_, root) = resolve_existing(&call, "./packages/shared", false).unwrap();
    let directory = root.open_directory().unwrap();
    let stack = load_ancestor_ignore_rules(&call, &root.canonical, &directory).unwrap();
    let frame = build_frame(&directory, PathBuf::new(), stack, true).unwrap();
    let stack = frame.ignore_stack;

    // Unanchored rule from repo root ignores dist/ inside subdirectory.
    assert!(is_ignored(&stack, Path::new("dist"), true));
    assert!(is_ignored(&stack, Path::new("dist/index.js"), false));
    // Anchored rule /root-only/ does NOT ignore packages/shared/root-only/.
    assert!(!is_ignored(&stack, Path::new("root-only"), true));
    // Anchored rule /packages/shared/generated/ DOES ignore generated/ inside packages/shared.
    assert!(is_ignored(&stack, Path::new("generated"), true));
    assert!(is_ignored(&stack, Path::new("generated/out.ts"), false));
    // Negation in closer .gitignore overrides repo-root *.log.
    assert!(is_ignored(&stack, Path::new("debug.log"), false));
    assert!(!is_ignored(&stack, Path::new("important.log"), false));
    // Normal source files are not ignored.
    assert!(!is_ignored(&stack, Path::new("src/index.ts"), false));
}

#[test]
fn workspace_search_uses_only_the_workspace_ignore_scope() {
    let repo = tempdir().unwrap();
    let workspace = repo.path().join("workspace");
    std::fs::create_dir(repo.path().join(".git")).unwrap();
    std::fs::create_dir_all(workspace.join("src")).unwrap();
    std::fs::write(repo.path().join(".gitignore"), "*.txt\n").unwrap();
    std::fs::write(workspace.join(".gitignore"), "*.log\n").unwrap();
    std::fs::write(workspace.join("src/notes.txt"), "notes").unwrap();
    std::fs::write(workspace.join("src/debug.log"), "logs").unwrap();

    let call = search_call(&workspace, SecurityMode::Workspace);
    let mut discovery = DiscoveryCursor::new(&call, &["./src/*".into()], true, true).unwrap();
    assert_eq!(
        discovery.next(&call).unwrap().unwrap().display,
        "./src/notes.txt"
    );
    assert!(discovery.next(&call).unwrap().is_none());
}

#[test]
fn discovery_cursor_bounds_open_directory_fds_across_wide_trees() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    const SUBDIRS: usize = 128;
    for i in 0..SUBDIRS {
        let sub = root.join(format!("dir-{i:03}"));
        std::fs::create_dir(&sub).unwrap();
        std::fs::write(sub.join("file.txt"), "ok\n").unwrap();
    }

    let call = search_call(root, SecurityMode::Workspace);
    #[cfg(target_os = "linux")]
    let fd_before = std::fs::read_dir("/proc/self/fd").unwrap().count();
    let mut discovery = DiscoveryCursor::new(&call, &["./".into()], true, true).unwrap();
    let mut seen_dirs = 0usize;
    let mut seen_files = 0usize;
    #[cfg(target_os = "linux")]
    let mut peak_fd_delta = 0usize;
    while let Some(entry) = discovery.next(&call).unwrap() {
        match entry.entry_type {
            "directory" => seen_dirs += 1,
            "file" => seen_files += 1,
            _ => {}
        }
        #[cfg(target_os = "linux")]
        if seen_dirs == SUBDIRS && seen_files == 0 {
            // All 128 subdirectories are now queued in `pending_dirs`.
            let fd_now = std::fs::read_dir("/proc/self/fd").unwrap().count();
            peak_fd_delta = peak_fd_delta.max(fd_now.saturating_sub(fd_before));
        }
    }
    assert_eq!(seen_dirs, SUBDIRS);
    assert_eq!(seen_files, SUBDIRS);
    #[cfg(target_os = "linux")]
    assert!(
        peak_fd_delta < 32,
        "DiscoveryCursor held too many open FDs ({peak_fd_delta}) for {SUBDIRS} queued dirs"
    );
}
