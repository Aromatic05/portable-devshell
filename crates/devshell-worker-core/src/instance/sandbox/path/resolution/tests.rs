use std::fs;
use std::io::{Read as _, Write as _};
#[cfg(unix)]
use std::os::unix::fs::symlink;

use crate::instance::sandbox::path::parse_requested_path;

use super::{resolve_create_target, resolve_existing_target};

#[test]
fn existing_workspace_path_resolves_inside_the_workspace() {
    let root = crate::testing::temp_dir();
    fs::write(root.path().join("file.txt"), "inside").unwrap();
    let requested = parse_requested_path("./file.txt").unwrap();

    let resolved = resolve_existing_target(root.path(), &requested).unwrap();
    let mut content = String::new();
    resolved
        .open_file()
        .unwrap()
        .read_to_string(&mut content)
        .unwrap();

    assert_eq!(content, "inside");
    assert_eq!(
        resolved.canonical,
        root.path().canonicalize().unwrap().join("file.txt")
    );
}

#[test]
fn create_workspace_path_resolves_inside_an_existing_parent() {
    let root = crate::testing::temp_dir();
    fs::create_dir(root.path().join("safe")).unwrap();
    let requested = parse_requested_path("./safe/new.txt").unwrap();

    let resolved = resolve_create_target(root.path(), &requested).unwrap();
    resolved
        .target()
        .unwrap()
        .create_file_new()
        .unwrap()
        .write_all(b"inside")
        .unwrap();

    assert_eq!(
        fs::read_to_string(root.path().join("safe/new.txt")).unwrap(),
        "inside"
    );
    assert_eq!(
        resolved.canonical,
        root.path().canonicalize().unwrap().join("safe/new.txt")
    );
}

#[cfg(unix)]
#[test]
fn existing_workspace_path_remains_anchored_after_parent_replacement() {
    let root = crate::testing::temp_dir();
    fs::create_dir(root.path().join("safe")).unwrap();
    fs::write(root.path().join("safe/file.txt"), "inside").unwrap();
    let requested = parse_requested_path("./safe/file.txt").unwrap();
    let resolved = resolve_existing_target(root.path(), &requested).unwrap();

    fs::rename(root.path().join("safe"), root.path().join("safe-old")).unwrap();
    fs::create_dir(root.path().join("safe")).unwrap();
    fs::write(root.path().join("safe/file.txt"), "replacement").unwrap();

    let mut content = String::new();
    resolved
        .open_file()
        .unwrap()
        .read_to_string(&mut content)
        .unwrap();
    assert_eq!(content, "inside");
}

#[cfg(unix)]
#[test]
fn create_workspace_path_remains_anchored_after_parent_replacement() {
    let root = crate::testing::temp_dir();
    fs::create_dir(root.path().join("safe")).unwrap();
    let requested = parse_requested_path("./safe/new.txt").unwrap();
    let resolved = resolve_create_target(root.path(), &requested).unwrap();

    fs::rename(root.path().join("safe"), root.path().join("safe-old")).unwrap();
    fs::create_dir(root.path().join("safe")).unwrap();
    resolved
        .target()
        .unwrap()
        .create_file_new()
        .unwrap()
        .write_all(b"inside")
        .unwrap();

    assert_eq!(
        fs::read_to_string(root.path().join("safe-old/new.txt")).unwrap(),
        "inside"
    );
    assert!(!root.path().join("safe/new.txt").exists());
}

#[cfg(windows)]
#[test]
fn resolved_workspace_directory_pins_every_ancestor_name_on_windows() {
    let root = crate::testing::temp_dir();
    fs::create_dir_all(root.path().join("first/second/third")).unwrap();
    let requested = parse_requested_path("./first/second/third").unwrap();
    let resolved = resolve_existing_target(root.path(), &requested).unwrap();

    let rename = fs::rename(root.path().join("first"), root.path().join("first-old"));
    assert!(
        rename.is_err(),
        "a resolved workspace directory must keep ancestor names stable while its path may be used as a process cwd"
    );
    drop(resolved);

    let create_root = crate::testing::temp_dir();
    fs::create_dir_all(create_root.path().join("first/second")).unwrap();
    let requested = parse_requested_path("./first/second/new.txt").unwrap();
    let pending = resolve_create_target(create_root.path(), &requested).unwrap();
    let target = pending.target().unwrap();
    drop(pending);
    let rename = fs::rename(
        create_root.path().join("first"),
        create_root.path().join("first-old"),
    );
    assert!(
        rename.is_err(),
        "a ResolvedTarget must keep every ancestor name stable even after its source ResolvedPath is dropped"
    );
    drop(target);
}

#[cfg(unix)]
#[test]
fn existing_workspace_path_remains_anchored_after_parent_swap() {
    let root = crate::testing::temp_dir();
    let outside = crate::testing::temp_dir();
    fs::create_dir(root.path().join("safe")).unwrap();
    fs::write(root.path().join("safe/file.txt"), "inside").unwrap();
    fs::write(outside.path().join("file.txt"), "outside").unwrap();
    let requested = parse_requested_path("./safe/file.txt").unwrap();
    let resolved = resolve_existing_target(root.path(), &requested).unwrap();

    fs::rename(root.path().join("safe"), root.path().join("safe-old")).unwrap();
    symlink(outside.path(), root.path().join("safe")).unwrap();

    let mut content = String::new();
    resolved
        .open_file()
        .unwrap()
        .read_to_string(&mut content)
        .unwrap();
    assert_eq!(content, "inside");
}

#[cfg(unix)]
#[test]
fn create_workspace_path_remains_anchored_after_parent_swap() {
    let root = crate::testing::temp_dir();
    let outside = crate::testing::temp_dir();
    fs::create_dir(root.path().join("safe")).unwrap();
    let requested = parse_requested_path("./safe/new.txt").unwrap();
    let resolved = resolve_create_target(root.path(), &requested).unwrap();

    fs::rename(root.path().join("safe"), root.path().join("safe-old")).unwrap();
    symlink(outside.path(), root.path().join("safe")).unwrap();
    resolved
        .target()
        .unwrap()
        .create_file_new()
        .unwrap()
        .write_all(b"inside")
        .unwrap();

    assert_eq!(
        fs::read_to_string(root.path().join("safe-old/new.txt")).unwrap(),
        "inside"
    );
    assert!(!outside.path().join("new.txt").exists());
}
