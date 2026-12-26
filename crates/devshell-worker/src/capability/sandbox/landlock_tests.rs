use super::*;
use crate::capability::sandbox::SandboxProfile;
use nix::libc;

#[test]
fn enforces_landlock_workspace_write_in_pre_exec_when_supported() {
    if probe_landlock_abi().is_err() {
        return;
    }
    let base = std::env::temp_dir().join(format!("devshell-landlock-test-{}", std::process::id()));
    let ws = base.join("ws");
    let outside = base.join("outside");
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&ws).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("secret.txt"), "top-secret").unwrap();

    let policy = ResolvedSandboxPolicy {
        profile: SandboxProfile::WorkspaceWrite,
        read_paths: vec![ws.to_string_lossy().into_owned()],
        write_paths: vec![ws.to_string_lossy().into_owned()],
        unix_socket_paths: vec![],
        restrict_network: false,
        allow_tcp_connect: vec![],
        fail_closed: true,
    };
    let prepared = PreparedLandlock::prepare(&policy)
        .unwrap()
        .expect("landlock rules prepared");
    assert_eq!(
        prepared.path_rules.len(),
        1,
        "write_paths should be deduplicated from read_paths"
    );

    let pid = unsafe { libc::fork() };
    assert!(pid >= 0, "fork failed");
    if pid == 0 {
        if prepared.apply_in_pre_exec().is_err() {
            unsafe { libc::_exit(10) };
        }
        if std::fs::write(ws.join("ok.txt"), "hello").is_err() {
            unsafe { libc::_exit(11) };
        }
        if std::fs::write(outside.join("escape.txt"), "nope").is_ok() {
            unsafe { libc::_exit(12) };
        }
        if std::fs::read_to_string(outside.join("secret.txt")).is_ok() {
            unsafe { libc::_exit(13) };
        }
        unsafe { libc::_exit(0) };
    }
    let mut status: i32 = 0;
    let waited = unsafe { libc::waitpid(pid, &mut status, 0) };
    assert_eq!(waited, pid);
    let _ = std::fs::remove_dir_all(&base);
    assert!(
        libc::WIFEXITED(status) && libc::WEXITSTATUS(status) == 0,
        "child failed landlock check with raw status {status} (exit {})",
        libc::WEXITSTATUS(status)
    );
}
