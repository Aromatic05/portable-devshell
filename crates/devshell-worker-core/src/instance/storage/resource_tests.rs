use std::fs;
use std::os::unix::fs::symlink;

use tempfile::tempdir;

use super::{ExtensionResourceError, ExtensionResourceStore};

#[test]
fn prepare_rejects_symlinked_resource_parent() {
    let root = tempdir().unwrap();
    let instance_root = root.path().join("instance");
    let outside = root.path().join("outside");
    fs::create_dir(&instance_root).unwrap();
    fs::create_dir(&outside).unwrap();
    symlink(&outside, instance_root.join("extensions")).unwrap();

    let store = ExtensionResourceStore::new(instance_root);
    let error = store.prepare("skill", "managed").unwrap_err();

    assert!(matches!(error, ExtensionResourceError::Storage(_)));
    assert!(!outside.join("skill").exists());
}

#[test]
fn prepare_skill_skills_collection_uses_home_root() {
    let root = tempdir().unwrap();
    let home_root = root.path().join(".devshell");
    let instance_root = home_root.join("demo-local");
    fs::create_dir_all(&instance_root).unwrap();

    let store = ExtensionResourceStore::with_home_root(instance_root, home_root.clone());
    let prepared = store.prepare("skill", "skills").unwrap();

    assert_eq!(prepared, home_root.join("skills"));
    assert!(prepared.is_dir());
}

#[test]
fn prepare_skill_skills_collection_rejects_symlink() {
    let root = tempdir().unwrap();
    let home_root = root.path().join(".devshell");
    let instance_root = home_root.join("demo-local");
    let outside = root.path().join("outside");
    fs::create_dir_all(&instance_root).unwrap();
    fs::create_dir(&outside).unwrap();
    symlink(&outside, home_root.join("skills")).unwrap();

    let store = ExtensionResourceStore::with_home_root(instance_root, home_root);
    let error = store.prepare("skill", "skills").unwrap_err();

    assert!(matches!(error, ExtensionResourceError::Storage(_)));
}
