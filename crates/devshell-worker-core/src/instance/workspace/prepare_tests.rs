use super::{
    SystemTime, gc_stale_context_temp, prepare, prepare_with_temporary_directory,
    touch_temporary_directory,
};

#[test]
fn creates_stable_project_memory_and_unique_temporary_directories() {
    let workspace = crate::testing::temp_dir();
    let first = prepare(workspace.path()).unwrap();
    let second = prepare(workspace.path()).unwrap();

    assert_eq!(
        first.project_memory_directory,
        second.project_memory_directory
    );
    assert_ne!(first.temporary_directory, second.temporary_directory);
    assert!(!first.project_memory_present);

    let memory = workspace
        .path()
        .canonicalize()
        .unwrap()
        .join("var")
        .join("agent-work");
    std::fs::create_dir_all(&memory).unwrap();
    std::fs::write(memory.join("INDEX.md"), "# Agent work index\n").unwrap();
    let third = prepare(workspace.path()).unwrap();
    assert_eq!(third.project_memory_directory, memory);
    assert_eq!(third.project_memory_agent_file, memory.join("INDEX.md"));
    assert!(third.project_memory_present);
}

#[test]
fn reuses_context_temporary_directory_on_repeated_workspace_prepare() {
    let workspace = crate::testing::temp_dir();
    let first = prepare(workspace.path()).unwrap();
    let repeated =
        prepare_with_temporary_directory(workspace.path(), Some(&first.temporary_directory))
            .unwrap();
    assert_eq!(first.temporary_directory, repeated.temporary_directory);
    assert!(repeated.temporary_directory.is_dir());

    let another = crate::testing::temp_dir();
    let invalid =
        prepare_with_temporary_directory(another.path(), Some(&first.temporary_directory))
            .unwrap_err();
    assert_eq!(invalid.code, "workspace.temporaryInvalid");

    std::fs::remove_dir(&first.temporary_directory).unwrap();
    let recovered =
        prepare_with_temporary_directory(workspace.path(), Some(&first.temporary_directory))
            .unwrap();
    assert_ne!(first.temporary_directory, recovered.temporary_directory);
}

#[test]
fn groups_context_temporary_directories_by_workspace() {
    let first_workspace = crate::testing::temp_dir();
    let second_workspace = crate::testing::temp_dir();
    let first = prepare(first_workspace.path()).unwrap();
    let second = prepare(first_workspace.path()).unwrap();
    let other = prepare(second_workspace.path()).unwrap();

    assert_eq!(
        first.temporary_directory.parent(),
        second.temporary_directory.parent()
    );
    assert_ne!(
        first.temporary_directory.parent(),
        other.temporary_directory.parent()
    );
}

#[cfg(target_os = "linux")]
#[test]
fn context_temporary_storage_uses_tmpfs_outside_xdg_runtime() {
    let workspace = crate::testing::temp_dir();
    let prepared = prepare(workspace.path()).unwrap();
    let path = prepared.temporary_directory.canonicalize().unwrap();

    assert!(
        path.starts_with("/tmp/") || path.starts_with("/dev/shm/"),
        "unexpected context temporary path: {}",
        path.display()
    );
    assert_eq!(
        nix::sys::statfs::statfs(&path).unwrap().filesystem_type(),
        nix::sys::statfs::TMPFS_MAGIC
    );
}

#[test]
fn gc_removes_stale_context_temp_directories() {
    let root = crate::testing::temp_dir();
    let stale = root.path().join("stale-0001");
    let fresh = root.path().join("fresh-0002");
    std::fs::create_dir_all(&stale).unwrap();
    std::fs::create_dir_all(&fresh).unwrap();
    let stale_modified = SystemTime::now()
        .checked_sub(std::time::Duration::from_secs(2 * 60 * 60))
        .unwrap();
    filetime::set_file_mtime(&stale, filetime::FileTime::from_system_time(stale_modified))
        .unwrap();

    gc_stale_context_temp(root.path(), std::time::Duration::from_secs(60 * 60));

    assert!(!stale.exists());
    assert!(fresh.exists());
}

#[test]
fn touching_an_active_context_temp_directory_prevents_gc() {
    let root = crate::testing::temp_dir();
    let active = root.path().join("active-0001");
    std::fs::create_dir_all(&active).unwrap();
    let old = SystemTime::now()
        .checked_sub(std::time::Duration::from_secs(2 * 60 * 60))
        .unwrap();
    filetime::set_file_mtime(&active, filetime::FileTime::from_system_time(old)).unwrap();

    touch_temporary_directory(&active).unwrap();
    gc_stale_context_temp(root.path(), std::time::Duration::from_secs(60 * 60));

    assert!(active.exists());
}

#[test]
fn gc_leaves_non_directory_entries_alone() {
    let root = crate::testing::temp_dir();
    let stale_dir = root.path().join("stale-0001");
    let loose_file = root.path().join("loose.txt");
    std::fs::create_dir_all(&stale_dir).unwrap();
    std::fs::write(&loose_file, "not a directory").unwrap();
    let old = SystemTime::now()
        .checked_sub(std::time::Duration::from_secs(2 * 60 * 60))
        .unwrap();
    filetime::set_file_mtime(&stale_dir, filetime::FileTime::from_system_time(old)).unwrap();
    filetime::set_file_mtime(&loose_file, filetime::FileTime::from_system_time(old)).unwrap();

    gc_stale_context_temp(root.path(), std::time::Duration::from_secs(60 * 60));

    assert!(!stale_dir.exists());
    assert!(loose_file.exists());
}
