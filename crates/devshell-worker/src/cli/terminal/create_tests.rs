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
