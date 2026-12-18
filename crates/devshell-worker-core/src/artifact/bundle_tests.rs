use super::*;
use tempfile::TempDir;

#[test]
fn commits_inline_entries_as_readonly_real_directory_and_inspects() {
    let dir = TempDir::new().unwrap();
    let store = ArtifactBundleStore::new(dir.path().join("bundles")).unwrap();
    let committed = store
        .commit(ArtifactDirectoryCommitInput {
            staging_path: None,
            entries: Some(vec![
                ArtifactDirectoryEntryInput {
                    path: "index.md".to_string(),
                    utf8: Some("# Index\n".to_string()),
                    base64: None,
                },
                ArtifactDirectoryEntryInput {
                    path: "source/raw.bin".to_string(),
                    utf8: None,
                    base64: Some(BASE64_STANDARD.encode(b"\x25PDF-1.7")),
                },
            ]),
            kind: Some("web.fetch".to_string()),
            ttl_seconds: Some(3600),
            remove_staging: false,
        })
        .unwrap();

    assert_eq!(committed.file_count, 2);
    assert_eq!(committed.kind.as_deref(), Some("web.fetch"));
    let root = PathBuf::from(&committed.path);
    assert!(root.is_dir());
    assert_eq!(
        fs::read_to_string(root.join("index.md")).unwrap(),
        "# Index\n"
    );
    assert_eq!(fs::read(root.join("source/raw.bin")).unwrap(), b"%PDF-1.7");
    #[cfg(unix)]
    {
        let mode = fs::metadata(root.join("index.md"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o444);
        let dir_mode = fs::metadata(&root).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o555);
    }

    let inspected = store.inspect(&committed.artifact_id).unwrap().unwrap();
    assert_eq!(inspected.blake3, committed.blake3);
    assert_eq!(store.list().unwrap().len(), 1);
}

#[cfg(unix)]
#[test]
fn rejects_symlinks_in_staging_directory() {
    let dir = TempDir::new().unwrap();
    let store = ArtifactBundleStore::new(dir.path().join("bundles")).unwrap();
    let staging = dir.path().join("staging");
    fs::create_dir_all(&staging).unwrap();
    fs::write(staging.join("ok.txt"), "hello").unwrap();
    std::os::unix::fs::symlink("/etc/passwd", staging.join("bad")).unwrap();

    let err = store
        .commit(ArtifactDirectoryCommitInput {
            staging_path: Some(staging.to_string_lossy().into_owned()),
            entries: None,
            kind: None,
            ttl_seconds: None,
            remove_staging: false,
        })
        .unwrap_err();
    assert_eq!(err.code, "artifact.directoryUnsafe");
}

#[test]
fn commits_staging_directory_and_optionally_removes_staging() {
    let dir = TempDir::new().unwrap();
    let store = ArtifactBundleStore::new(dir.path().join("bundles")).unwrap();
    let staging = dir.path().join("staging");
    fs::create_dir_all(staging.join("source")).unwrap();
    fs::write(staging.join("index.md"), "# Doc").unwrap();
    fs::write(staging.join("source/page.md"), "Body").unwrap();

    let committed = store
        .commit(ArtifactDirectoryCommitInput {
            staging_path: Some(staging.to_string_lossy().into_owned()),
            entries: None,
            kind: Some("web.search".to_string()),
            ttl_seconds: None,
            remove_staging: true,
        })
        .unwrap();
    assert!(!staging.exists());
    assert_eq!(committed.file_count, 2);
    assert_eq!(
        fs::read_to_string(Path::new(&committed.path).join("source/page.md")).unwrap(),
        "Body"
    );
}
