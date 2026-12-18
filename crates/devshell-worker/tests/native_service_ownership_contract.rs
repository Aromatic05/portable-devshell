#![cfg(target_os = "linux")]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Command;

#[test]
fn another_home_cannot_replace_or_remove_the_native_service() {
    let sandbox = tempfile::tempdir().unwrap();
    let root = sandbox.path();
    let owner = root.join("devshell home%&-owner");
    let other = root.join("devshell home%&");
    let service_dir = root.join("units");
    let unit = service_dir.join("devshell-worker-test-owned.service");
    let calls = root.join("systemctl.log");
    let systemctl = root.join("systemctl");
    fs::write(
        &systemctl,
        r#"#!/bin/sh
printf '%s\n' "$*" >> "$SYSTEMCTL_LOG"
case "$*" in
    '--user show-environment'|'--user daemon-reload'|\
    '--user enable devshell-worker-test-owned.service'|\
    '--user start devshell-worker-test-owned.service'|\
    '--user disable --now devshell-worker-test-owned.service') exit 0 ;;
    *) exit 1 ;;
esac
"#,
    )
    .unwrap();
    fs::set_permissions(&systemctl, fs::Permissions::from_mode(0o755)).unwrap();

    let service = |operation: &str, home: Option<&Path>| {
        let mut command = Command::new(env!("CARGO_BIN_EXE_devshell-worker"));
        command
            .args(["service", operation, "--instance", "test-owned"])
            .env("PATH", root)
            .env("SYSTEMCTL_LOG", &calls)
            .env("HOME", root)
            .env("DEVSHELL_WORKER_SERVICE_DIR", &service_dir)
            .env_remove("USER")
            .env_remove("LOGNAME")
            .env_remove("PORTABLE_DEVSHELL_HOME");
        if let Some(home) = home {
            command.env("PORTABLE_DEVSHELL_HOME", home);
        }
        command.output().unwrap()
    };

    let install = service("install", Some(&owner));
    assert!(install.status.success(), "{:?}", install);
    let original = fs::read(&unit).unwrap();
    assert!(
        fs::read_to_string(&calls)
            .unwrap()
            .contains("--user start ")
    );
    fs::write(&calls, "").unwrap();

    for home in [Some(other.as_path()), None] {
        for operation in ["uninstall", "install"] {
            let rejected = service(operation, home);
            assert!(!rejected.status.success(), "{operation}: {rejected:?}");
            assert!(
                String::from_utf8_lossy(&rejected.stderr).contains("another DevShell home"),
                "{operation}: {rejected:?}"
            );
            assert_eq!(fs::read(&unit).unwrap(), original);
            assert_eq!(fs::read_to_string(&calls).unwrap(), "");
        }
    }

    let reinstall = service("install", Some(&owner));
    assert!(reinstall.status.success(), "{:?}", reinstall);
    assert_eq!(fs::read(&unit).unwrap(), original);
    let uninstall = service("uninstall", Some(&owner));
    assert!(uninstall.status.success(), "{:?}", uninstall);
    assert!(!unit.exists());
    assert!(
        fs::read_to_string(&calls)
            .unwrap()
            .contains("--user disable --now devshell-worker-test-owned.service\n")
    );

    fs::write(&calls, "").unwrap();
    let absent = service("uninstall", Some(&other));
    assert!(absent.status.success(), "{:?}", absent);
    assert!(!unit.exists());
    assert!(!fs::read_to_string(&calls).unwrap().contains("disable"));
}
