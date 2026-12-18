use std::process::Command;

use nix::unistd::{Pid, getsid};

use super::configure_daemon_command;

#[cfg(target_os = "linux")]
#[test]
fn process_state_handles_parentheses_and_preserves_live_or_unknown_states() {
    assert!(super::proc_stat_has_exited(
        "123 (worker (with ) spaces)) Z 1 2 3"
    ));
    assert!(super::proc_stat_has_exited("123 (worker) X 1 2 3"));
    for state in ["R", "S", "D", "T", "t", "I", ""] {
        assert!(!super::proc_stat_has_exited(&format!(
            "123 (worker) {state} 1 2 3"
        )));
    }
    assert!(!super::proc_stat_has_exited("unreadable"));
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn terminated_unreaped_child_is_stopped_before_parent_waits() {
    use nix::libc;
    use nix::sys::signal::kill;

    for force in [false, true] {
        let mut child = Command::new("/bin/sleep").arg("60").spawn().unwrap();
        let pid = child.id();
        assert!(super::process_is_running(pid));
        super::terminate_process(pid, force).unwrap();

        // Observe exit without reaping, matching a daemon whose start CLI
        // still waits for Ready while a separate stop CLI waits for exit.
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        loop {
            let result = unsafe {
                libc::waitid(
                    libc::P_PID,
                    pid as libc::id_t,
                    &mut info,
                    libc::WEXITED | libc::WNOWAIT,
                )
            };
            if result == 0 {
                break;
            }
            assert_eq!(
                std::io::Error::last_os_error().kind(),
                std::io::ErrorKind::Interrupted
            );
        }
        assert_eq!(unsafe { info.si_pid() }, pid as i32);
        assert!(kill(Pid::from_raw(pid as i32), None).is_ok());
        assert!(!super::process_is_running(pid));
        assert!(!child.wait().unwrap().success());
        assert!(!super::process_is_running(pid));
    }
}

#[test]
fn daemon_command_starts_in_a_new_session() {
    let mut command = Command::new("/bin/sh");
    command.args(["-c", "sleep 5"]);
    configure_daemon_command(&mut command);

    let mut child = command.spawn().unwrap();
    let pid = Pid::from_raw(child.id() as i32);
    assert_eq!(getsid(Some(pid)).unwrap(), pid);
    child.kill().unwrap();
    child.wait().unwrap();
}

#[test]
fn systemd_scope_unit_name_and_opt_out_are_sanitized() {
    assert_eq!(
        super::format_systemd_scope_unit_name("worker", "my/instance@1", 1234, 0xabcd),
        "portable-devshell-worker-my-instance-1-1234-abcd.scope"
    );
    assert!(super::is_systemd_scope_disabled(Some("0")));
    assert!(super::is_systemd_scope_disabled(Some("false")));
    assert!(super::is_systemd_scope_disabled(Some("OFF")));
    assert!(!super::is_systemd_scope_disabled(Some("1")));
    assert!(!super::is_systemd_scope_disabled(None));
}

#[cfg(target_os = "linux")]
#[test]
fn daemon_scope_isolation_moves_process_when_systemd_user_bus_is_available() {
    if !std::path::Path::new("/run/systemd/system").exists() {
        return;
    }
    let has_bus = std::env::var("DBUS_SESSION_BUS_ADDRESS")
        .ok()
        .is_some_and(|v| !v.trim().is_empty())
        || std::env::var("XDG_RUNTIME_DIR")
            .ok()
            .is_some_and(|dir| std::path::Path::new(&dir).join("bus").exists());
    if !has_bus {
        return;
    }
    let mut command = Command::new("/bin/sh");
    command.args(["-c", "sleep 10"]);
    configure_daemon_command(&mut command);
    let mut child = command.spawn().unwrap();
    let pid = child.id();
    let isolated = super::isolate_daemon_in_systemd_scope(pid, "worker-test", "unit");
    if isolated {
        let cgroup = std::fs::read_to_string(format!("/proc/{pid}/cgroup")).unwrap();
        assert!(
            cgroup.contains(&format!("portable-devshell-worker-test-unit-{pid}-")),
            "expected daemon pid {pid} in transient scope, got: {cgroup}"
        );
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(target_os = "macos")]
#[test]
fn live_process_group_is_not_an_exited_child_exception() {
    let mut command = Command::new("/bin/sh");
    command.args(["-c", "exec sleep 60"]);
    configure_daemon_command(&mut command);
    let mut child = command.spawn().unwrap();
    let pid = child.id() as i32;

    assert!(!super::group_contains_only_exited_processes(pid));
    super::terminate_process_group(pid, true).unwrap();
    assert!(!child.wait().unwrap().success());
}

#[cfg(target_os = "macos")]
#[test]
fn exited_leader_with_a_live_member_is_not_an_exited_child_exception() {
    use nix::libc;
    use std::io::{BufRead, BufReader, Read};
    use std::process::Stdio;

    let mut command = Command::new("/bin/sh");
    command.args(["-c", "sleep 5 & printf 'ready\\n'; exit 7"]);
    command.stdout(Stdio::piped());
    configure_daemon_command(&mut command);
    let mut child = command.spawn().unwrap();
    let pid = Pid::from_raw(child.id() as i32);
    let mut output = BufReader::new(child.stdout.take().unwrap());
    let mut ready = String::new();
    output.read_line(&mut ready).unwrap();
    assert_eq!(ready, "ready\n");
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    assert_eq!(
        unsafe {
            libc::waitid(
                libc::P_PID,
                pid.as_raw() as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOWAIT,
            )
        },
        0
    );
    assert_eq!(unsafe { info.si_pid() }, pid.as_raw());
    assert!(!super::group_contains_only_exited_processes(pid.as_raw()));
    let started = std::time::Instant::now();
    super::terminate_process_group(pid.as_raw(), true).unwrap();
    assert_eq!(child.wait().unwrap().code(), Some(7));
    let mut remaining = String::new();
    output.read_to_string(&mut remaining).unwrap();
    assert!(remaining.is_empty());
    assert!(started.elapsed() < std::time::Duration::from_secs(2));
}

#[cfg(target_os = "macos")]
#[test]
fn terminate_process_group_tolerates_exiting_members_after_leader_exit() {
    use nix::libc;
    use std::io::{BufRead, BufReader};
    use std::process::Stdio;

    for _ in 0..5 {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "printf 'ready\\n'; sleep 30"]);
        command.stdout(Stdio::piped());
        configure_daemon_command(&mut command);
        let mut child = command.spawn().unwrap();
        let pid = child.id() as i32;
        let mut output = BufReader::new(child.stdout.take().unwrap());
        let mut ready = String::new();
        output.read_line(&mut ready).unwrap();
        assert_eq!(ready, "ready\n");

        super::terminate_process_group(pid, true).unwrap();
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        assert_eq!(
            unsafe {
                libc::waitid(
                    libc::P_PID,
                    pid as libc::id_t,
                    &mut info,
                    libc::WEXITED | libc::WNOWAIT,
                )
            },
            0
        );
        assert_eq!(unsafe { info.si_pid() }, pid);
        super::terminate_process_group(pid, true).unwrap();
        let _ = child.wait().unwrap();
    }
}
