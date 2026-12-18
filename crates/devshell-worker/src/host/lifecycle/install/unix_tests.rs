use std::fs;
use std::io;

use ring::digest;

use super::hex;
use super::{activate_alias_with, install};

#[test]
fn validates_repairs_and_atomically_switches_worker_bundle() {
    let home = crate::testing::temp_dir();
    let first = b"worker-v1";
    let first_sha = hex(digest::digest(&digest::SHA256, first).as_ref());
    let first_binary = install(first, home.path(), "linux-x64", &first_sha).expect("install v1");
    let alias = home.path().join("bin/devshell-worker");
    let first_target = fs::read_link(&alias).expect("read v1 alias");

    let installed = home
        .path()
        .join("workers/linux-x64")
        .join(&first_sha)
        .join("devshell-worker");
    assert_eq!(first_binary, installed);
    fs::write(&installed, b"corrupt").expect("corrupt installed binary");
    install(first, home.path(), "linux-x64", &first_sha).expect("repair v1");
    assert_eq!(fs::read(&installed).expect("read repaired binary"), first);

    let second = b"worker-v2";
    let second_sha = hex(digest::digest(&digest::SHA256, second).as_ref());
    install(second, home.path(), "linux-x64", &second_sha).expect("install v2");
    assert_ne!(fs::read_link(&alias).expect("read v2 alias"), first_target);

    let mismatch = install(second, home.path(), "linux-x64", &first_sha)
        .expect_err("checksum mismatch must fail");
    assert!(mismatch.contains("checksum mismatch"));
}

#[test]
fn alias_activation_failure_preserves_previous_worker() {
    let home = crate::testing::temp_dir();
    let bin = home.path().join("bin");
    fs::create_dir_all(&bin).expect("create bin");
    let alias = bin.join("devshell-worker");
    std::os::unix::fs::symlink("../workers/old/devshell-worker", &alias).expect("create old alias");
    let previous = fs::read_link(&alias).expect("read previous alias");

    let error = activate_alias_with(
        &alias,
        std::path::Path::new("../workers/new/devshell-worker"),
        |_source, _destination| Err(io::Error::other("injected rename failure")),
    )
    .expect_err("activation must fail");

    assert!(error.contains("injected rename failure"));
    assert_eq!(fs::read_link(&alias).expect("old alias remains"), previous);
}

#[test]
fn concurrent_instance_install_cannot_redirect_a_prepared_executable() {
    use std::process::Command;

    let home = crate::testing::temp_dir();
    let target = b"#!/bin/sh\nprintf 'target-T'\n";
    let unrelated = b"#!/bin/sh\nprintf 'instance-B-U'\n";
    let target_sha = hex(digest::digest(&digest::SHA256, target).as_ref());
    let other_sha = hex(digest::digest(&digest::SHA256, unrelated).as_ref());
    let prepared = install(target, home.path(), "linux-x64", &target_sha).unwrap();

    // Another instance completes its installation after A prepares T but
    // before A starts it. Exercise the real installer and OS execution.
    let other_home = home.path().to_path_buf();
    let other = std::thread::spawn(move || {
        install(unrelated, &other_home, "linux-x64", &other_sha).unwrap()
    })
    .join()
    .unwrap();
    let alias = home.path().join("bin/devshell-worker");
    assert_eq!(alias.canonicalize().unwrap(), other.canonicalize().unwrap());
    assert_eq!(
        hex(digest::digest(&digest::SHA256, &fs::read(&prepared).unwrap()).as_ref()),
        target_sha
    );
    assert_eq!(
        Command::new(&prepared).output().unwrap().stdout,
        b"target-T"
    );
    assert_eq!(
        Command::new(&other).output().unwrap().stdout,
        b"instance-B-U"
    );
    assert_eq!(alias.canonicalize().unwrap(), other.canonicalize().unwrap());
}

#[cfg(target_os = "linux")]
#[test]
fn installed_path_executes_after_staging_inode_is_replaced() {
    use std::os::unix::fs::MetadataExt;
    use std::process::Command;

    const CHILD_HOME: &str = "DEVSHELL_WORKER_TEST_STAGED_INSTALL_HOME";
    if std::env::var_os(CHILD_HOME).is_some() {
        let source = std::env::current_exe().expect("staged executable");
        let inode = fs::metadata(&source).expect("staged inode").ino();
        let installed = super::super::install_current_binary().expect("install staged binary");
        let sha = crate::daemon::process::current_worker_sha256().expect("staged content SHA");
        assert_ne!(fs::metadata(&source).expect("installed inode").ino(), inode);
        assert!(
            fs::read_link("/proc/self/exe")
                .expect("executing inode")
                .as_os_str()
                .as_encoded_bytes()
                .ends_with(b" (deleted)")
        );
        let stale = Command::new(std::env::current_exe().expect("deleted executable path"))
            .arg("--list")
            .output()
            .expect_err("deleted current_exe path must not execute");
        assert_eq!(stale.kind(), io::ErrorKind::NotFound);
        assert_eq!(
            hex(digest::digest(&digest::SHA256, &fs::read(&installed).unwrap()).as_ref()),
            sha
        );
        let output = Command::new(&installed)
            .arg("--list")
            .env_remove(CHILD_HOME)
            .output()
            .expect("execute installed path");
        assert!(output.status.success(), "{output:?}");
        return;
    }

    let home = crate::testing::temp_dir();
    let source = std::env::current_exe().expect("test executable");
    let bytes = fs::read(&source).expect("test executable bytes");
    let sha = hex(digest::digest(&digest::SHA256, &bytes).as_ref());
    let staged = home
        .path()
        .join("workers")
        .join(super::super::target_key().unwrap())
        .join(sha)
        .join("devshell-worker");
    fs::create_dir_all(staged.parent().unwrap()).unwrap();
    fs::copy(&source, &staged).expect("stage test executable without sidecar");
    let test = format!(
        "{}::installed_path_executes_after_staging_inode_is_replaced",
        module_path!().split_once("::").unwrap().1
    );
    let output = Command::new(staged)
        .args(["--exact", &test, "--test-threads=1"])
        .env(CHILD_HOME, home.path())
        .env("PORTABLE_DEVSHELL_HOME", home.path())
        .output()
        .expect("run staged helper");
    assert!(output.status.success(), "{output:?}");
    assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
}
