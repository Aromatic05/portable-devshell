use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt, symlink};
use std::path::{Path, PathBuf};

use ring::digest;
use uuid::Uuid;

use super::hex;

pub fn install(bytes: &[u8], home: &Path, target: &str, sha: &str) -> Result<PathBuf, String> {
    verify_payload(bytes, sha)?;
    let install_dir = home.join("workers").join(target).join(sha);
    let bin_dir = home.join("bin");
    let binary = install_dir.join("devshell-worker");
    let sha_file = install_dir.join("devshell-worker.sha256");
    let symlink_path = bin_dir.join("devshell-worker");

    fs::create_dir_all(&install_dir)
        .map_err(|error| format!("failed to create {}: {error}", install_dir.display()))?;
    fs::create_dir_all(&bin_dir)
        .map_err(|error| format!("failed to create {}: {error}", bin_dir.display()))?;
    fs::set_permissions(&install_dir, fs::Permissions::from_mode(0o700))
        .map_err(|error| format!("failed to protect {}: {error}", install_dir.display()))?;
    fs::set_permissions(&bin_dir, fs::Permissions::from_mode(0o700))
        .map_err(|error| format!("failed to protect {}: {error}", bin_dir.display()))?;

    if !installed_payload_is_valid(&binary, &sha_file, sha) {
        atomic_write(&binary, bytes, 0o755)?;
        atomic_write(&sha_file, format!("{sha}\n").as_bytes(), 0o600)?;
        if !installed_payload_is_valid(&binary, &sha_file, sha) {
            return Err(format!(
                "installed worker verification failed after writing {}",
                binary.display()
            ));
        }
    }

    let target_path = PathBuf::from("../workers")
        .join(target)
        .join(sha)
        .join("devshell-worker");
    activate_alias(&symlink_path, &target_path)?;
    sync_directory(&bin_dir)?;
    // The alias is shared by every instance. Callers must execute the verified
    // content path even if another enrollment/update activates a different SHA.
    Ok(binary)
}

fn verify_payload(bytes: &[u8], expected_sha: &str) -> Result<(), String> {
    let actual = hex(digest::digest(&digest::SHA256, bytes).as_ref());
    if actual != expected_sha {
        return Err(format!(
            "worker bundle checksum mismatch: expected {expected_sha}, got {actual}"
        ));
    }
    Ok(())
}

fn installed_payload_is_valid(binary: &Path, sha_file: &Path, expected_sha: &str) -> bool {
    if !fs::symlink_metadata(binary).is_ok_and(|metadata| metadata.file_type().is_file()) {
        return false;
    }
    let Ok(bytes) = fs::read(binary) else {
        return false;
    };
    let Ok(recorded) = fs::read_to_string(sha_file) else {
        return false;
    };
    recorded.trim() == expected_sha && hex(digest::digest(&digest::SHA256, &bytes).as_ref()) == expected_sha
}

fn activate_alias(path: &Path, target: &Path) -> Result<(), String> {
    activate_alias_with(path, target, |source, destination| {
        fs::rename(source, destination)
    })
}

fn activate_alias_with<F>(path: &Path, target: &Path, rename_alias: F) -> Result<(), String>
where
    F: FnOnce(&Path, &Path) -> std::io::Result<()>,
{
    let temp = path.with_file_name(format!(
        ".{}.next-{}",
        path.file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("devshell-worker"),
        Uuid::new_v4()
    ));
    symlink(target, &temp)
        .map_err(|error| format!("failed to create staged alias {}: {error}", temp.display()))?;
    match rename_alias(&temp, path) {
        Ok(()) => Ok(()),
        Err(error) => {
            let _ = fs::remove_file(&temp);
            Err(format!(
                "failed to activate worker alias {}: {error}",
                path.display()
            ))
        }
    }
}

fn atomic_write(path: &Path, bytes: &[u8], mode: u32) -> Result<(), String> {
    let tmp = path.with_file_name(format!(
        ".{}.tmp-{}",
        path.file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("worker"),
        Uuid::new_v4()
    ));
    let result = (|| {
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(mode)
            .open(&tmp)
            .map_err(|error| format!("failed to open {}: {error}", tmp.display()))?;
        file.write_all(bytes)
            .map_err(|error| format!("failed to write {}: {error}", tmp.display()))?;
        file.sync_all()
            .map_err(|error| format!("failed to sync {}: {error}", tmp.display()))?;
        fs::set_permissions(&tmp, fs::Permissions::from_mode(mode))
            .map_err(|error| format!("failed to set mode on {}: {error}", tmp.display()))?;
        fs::rename(&tmp, path)
            .map_err(|error| format!("failed to replace {}: {error}", path.display()))?;
        if let Some(parent) = path.parent() {
            sync_directory(parent)?;
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

fn sync_directory(path: &Path) -> Result<(), String> {
    File::open(path)
        .and_then(|directory| directory.sync_all())
        .map_err(|error| format!("failed to sync directory {}: {error}", path.display()))
}

#[cfg(test)]
mod tests {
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
        let first_binary =
            install(first, home.path(), "linux-x64", &first_sha).expect("install v1");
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
        std::os::unix::fs::symlink("../workers/old/devshell-worker", &alias)
            .expect("create old alias");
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
            assert_eq!(hex(digest::digest(&digest::SHA256, &fs::read(&installed).unwrap()).as_ref()), sha);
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
}
