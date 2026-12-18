use super::*;
use crate::instance::sandbox::policy::{DisabledSecurityPolicy, WorkspaceSecurityPolicy};

#[test]
fn validates_ssh_host_and_quotes_paths_safely() {
    assert!(validate_ssh_host("-oProxyCommand=evil").is_err());
    assert!(validate_ssh_host("host name").is_err());
    assert!(validate_ssh_host("prod-jump.internal").is_ok());
    assert_eq!(posix_single_quote("/tmp/a'b $c"), "'/tmp/a'\\''b $c'");
    assert!(validate_file_mode(Some(0o644)).is_err());
    assert_eq!(validate_file_mode(None).unwrap(), 0o600);
    assert_eq!(validate_file_mode(Some(0o400)).unwrap(), 0o400);
}

#[test]
fn writes_and_reads_secret_file_atomically_with_0600_and_no_clobber() {
    let dir = tempfile::tempdir().unwrap();
    let ws = dir.path().to_string_lossy().to_string();
    let policy = WorkspaceSecurityPolicy::default();
    let payload = b"\x00binary\n'quote' $var\xff";

    let written = write_secret_file("./deploy.key", Some(&ws), payload, 0o600, false, &policy)
        .expect("initial write should succeed");

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&written).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    let err = write_secret_file("./deploy.key", Some(&ws), b"new", 0o600, false, &policy)
        .unwrap_err();
    assert_eq!(err.code, "secret.fileExists");

    let read_back = read_secret_file("./deploy.key", Some(&ws), 1024, &policy).unwrap();
    assert_eq!(read_back, payload);

    write_secret_file("./deploy.key", Some(&ws), b"updated", 0o600, true, &policy).unwrap();
    assert_eq!(
        read_secret_file("./deploy.key", Some(&ws), 1024, &policy).unwrap(),
        b"updated"
    );
}

#[test]
fn enforces_workspace_policy_and_max_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("big.key");
    fs::write(&file, vec![b'x'; 64]).unwrap();

    let ws_policy = WorkspaceSecurityPolicy::default();
    let abs = file.to_string_lossy().to_string();
    assert_eq!(
        read_secret_file(&abs, None, 1024, &ws_policy)
            .unwrap_err()
            .code,
        "security.denied"
    );

    let disabled = DisabledSecurityPolicy;
    assert_eq!(
        read_secret_file(&abs, None, 16, &disabled)
            .unwrap_err()
            .code,
        "secret.tooLarge"
    );
}
