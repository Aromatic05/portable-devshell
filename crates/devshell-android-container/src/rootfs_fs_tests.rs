use super::*;
use std::fs;
use std::os::unix::fs::symlink;
use std::path::PathBuf;

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("devshell-rootfs-fs-{tag}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn blocks_symlink_parent_directory_escape() {
    let rootfs = temp_dir("rootfs");
    let outside = temp_dir("outside");
    symlink(&outside, rootfs.join("etc")).unwrap();

    let dir = RootfsDir::open(&rootfs).unwrap();
    assert!(
        dir.write_atomic("etc/resolv.conf", b"evil\n", 0o644)
            .is_err()
    );
    assert!(!outside.join("resolv.conf").exists());

    let _ = fs::remove_dir_all(&rootfs);
    let _ = fs::remove_dir_all(&outside);
}

#[test]
fn replaces_target_symlink_without_modifying_external_target() {
    let rootfs = temp_dir("rootfs-link");
    let outside = temp_dir("outside-link");
    let outside_file = outside.join("victim.conf");
    fs::write(&outside_file, "original").unwrap();
    fs::create_dir_all(rootfs.join("etc")).unwrap();
    symlink(&outside_file, rootfs.join("etc/resolv.conf")).unwrap();

    let dir = RootfsDir::open(&rootfs).unwrap();
    assert!(dir.is_symlink("etc/resolv.conf").unwrap());
    dir.write_atomic("etc/resolv.conf", b"nameserver 1.1.1.1\n", 0o644)
        .unwrap();

    assert!(!dir.is_symlink("etc/resolv.conf").unwrap());
    assert_eq!(fs::read_to_string(&outside_file).unwrap(), "original");
    assert_eq!(
        dir.read_regular_to_string("etc/resolv.conf")
            .unwrap()
            .unwrap(),
        "nameserver 1.1.1.1\n"
    );

    let _ = fs::remove_dir_all(&rootfs);
    let _ = fs::remove_dir_all(&outside);
}
