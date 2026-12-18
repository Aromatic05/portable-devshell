use super::*;
use crate::capability::sandbox::SandboxProfile;

#[test]
fn compiles_workspace_write_and_network_restricted_seatbelt_profiles() {
    let policy = ResolvedSandboxPolicy {
        profile: SandboxProfile::Strict,
        read_paths: vec!["/usr".into(), "/tmp/my \"ws\"".into()],
        write_paths: vec!["/tmp/my \"ws\"".into()],
        unix_socket_paths: vec!["/tmp/devshell/model-cli.sock".into()],
        restrict_network: true,
        allow_tcp_connect: vec![443],
        fail_closed: true,
    };
    let sbpl = compile_seatbelt_profile(&policy).unwrap();
    assert!(sbpl.contains("(deny default)"));
    assert!(sbpl.contains("(allow pseudo-tty)"));
    assert!(sbpl.contains("(allow file-read* (subpath \"/tmp/my \\\"ws\\\"\"))"));
    assert!(sbpl.contains("(allow file-write* (subpath \"/tmp/my \\\"ws\\\"\"))"));
    assert!(sbpl.contains(
        "(allow network-outbound (local unix-socket (literal \"/tmp/devshell/model-cli.sock\")))"
    ));
    assert!(!sbpl.contains("(allow network*)"));
    assert!(sbpl.contains("(allow network-outbound (remote tcp \"*:443\"))"));
}

#[cfg(target_os = "macos")]
#[test]
fn enforces_seatbelt_workspace_write_on_macos() {
    use std::process::Command;

    let base = std::env::temp_dir().join(format!("devshell-seatbelt-test-{}", std::process::id()));
    let ws = base.join("ws");
    let outside = base.join("outside");
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&ws).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("secret.txt"), "top-secret").unwrap();

    let ws_canon = std::fs::canonicalize(&ws).unwrap();
    let out_canon = std::fs::canonicalize(&outside).unwrap();

    let policy = ResolvedSandboxPolicy::from_config(
        &crate::capability::sandbox::DeclarativeSandboxConfig::default(),
        crate::capability::sandbox::SandboxContext {
            workspace_root: Some(&ws_canon),
            cwd: Some(&ws_canon),
            private_tmp_parent: None,
            env: None,
        },
        Some(&ws_canon),
    )
    .unwrap();
    let sbpl = compile_seatbelt_profile(&policy).unwrap();
    let script = format!(
        "echo ok > '{}/ok.txt' && (! echo bad > '{}/bad.txt' 2>/dev/null) && (! cat '{}/secret.txt' 2>/dev/null)",
        ws_canon.display(),
        out_canon.display(),
        out_canon.display()
    );
    let output = Command::new("/usr/bin/sandbox-exec")
        .args(["-p", &sbpl, "--", "/bin/sh", "-c", &script])
        .output()
        .expect("run sandbox-exec");
    let _ = std::fs::remove_dir_all(&base);
    assert!(
        output.status.success(),
        "seatbelt enforcement check failed: {}\nstdout: {}\nstderr: {}",
        output.status,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );
}
