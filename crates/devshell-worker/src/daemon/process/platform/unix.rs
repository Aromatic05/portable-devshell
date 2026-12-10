use std::os::unix::process::CommandExt;
use std::process::Command;

use nix::errno::Errno;
use nix::sys::signal::{Signal, kill};
use nix::unistd::{Pid, setsid};

pub fn process_is_running(pid: u32) -> bool {
    match kill(Pid::from_raw(pid as i32), None) {
        Ok(()) | Err(Errno::EPERM) => {
            // kill(pid, 0) also succeeds for zombies. In particular, a start
            // CLI waiting for Reverse Ready can still be the exited daemon's
            // parent, so waiting for that CLI to reap it would deadlock stop.
            #[cfg(any(target_os = "linux", target_os = "android"))]
            if let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) {
                return !proc_stat_has_exited(&stat);
            }
            #[cfg(target_os = "macos")]
            if let Some(exited) = macos_process_has_exited(pid) {
                return !exited;
            }
            // An unreadable process state is not evidence of termination.
            true
        }
        Err(_) => false,
    }
}

#[cfg(target_os = "macos")]
fn macos_process_has_exited(pid: u32) -> Option<bool> {
    use nix::libc;

    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of_val(&info) as libc::c_int;
    // XNU requires a nonzero arg to include zombies for PROC_PIDTBSDINFO.
    // Unlike waitid, this also works in a separate stop CLI, which is not the
    // daemon's parent. Never reap another caller's child to test liveness.
    let count = unsafe {
        libc::proc_pidinfo(
            pid as libc::c_int,
            libc::PROC_PIDTBSDINFO,
            1,
            (&mut info as *mut libc::proc_bsdinfo).cast(),
            size,
        )
    };
    (count == size && info.pbi_pid == pid).then_some(info.pbi_status == libc::SZOMB)
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn proc_stat_has_exited(stat: &str) -> bool {
    // comm is parenthesized and can itself contain spaces and parentheses.
    matches!(
        stat.rsplit_once(") ")
            .and_then(|(_, rest)| rest.as_bytes().first()),
        Some(b'Z' | b'X')
    )
}

pub fn terminate_process(pid: u32, force: bool) -> Result<(), String> {
    let signal = if force {
        Signal::SIGKILL
    } else {
        Signal::SIGTERM
    };
    match kill(Pid::from_raw(pid as i32), signal) {
        Ok(()) => Ok(()),
        Err(Errno::ESRCH) => Ok(()),
        Err(error) => Err(format!(
            "failed to terminate process {pid} with {signal:?}: {error}"
        )),
    }
}

pub fn terminate_process_group(pid: i32, force: bool) -> Result<(), String> {
    let signal = if force {
        Signal::SIGKILL
    } else {
        Signal::SIGTERM
    };
    match kill(Pid::from_raw(-pid), signal) {
        Ok(()) => Ok(()),
        Err(Errno::ESRCH) => Ok(()),
        #[cfg(target_os = "macos")]
        Err(Errno::EPERM) if macos_eperm_is_exited_process_group(pid, signal) => Ok(()),
        Err(error) => Err(format!(
            "failed to terminate process group {pid} with {signal:?}: {error}"
        )),
    }
}

#[cfg(target_os = "macos")]
fn macos_eperm_is_exited_process_group(pid: i32, signal: Signal) -> bool {
    if group_contains_only_exited_processes(pid) {
        return true;
    }
    // XNU killpg1 skips both SZOMB and P_LEXIT (exiting) processes and returns
    // EPERM when no signalable member remains, whereas PROC_PIDTBSDINFO only
    // reports SZOMB once exit1 finishes. Wait briefly when our group leader
    // has already exited so concurrently killed members can finish exiting.
    if !leader_has_exited_unreaped(pid) {
        return false;
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(200);
    loop {
        std::thread::sleep(std::time::Duration::from_millis(5));
        match kill(Pid::from_raw(-pid), signal) {
            Ok(()) | Err(Errno::ESRCH) => return true,
            Err(Errno::EPERM) if group_contains_only_exited_processes(pid) => return true,
            Err(Errno::EPERM) => {}
            Err(_) => return false,
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
    }
}

#[cfg(target_os = "macos")]
fn leader_has_exited_unreaped(pid: i32) -> bool {
    use nix::libc;

    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    loop {
        let result = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        };
        if result == 0 {
            break;
        }
        if std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted {
            return false;
        }
    }
    unsafe { info.si_pid() == pid }
}

#[cfg(target_os = "macos")]
fn group_contains_only_exited_processes(pid: i32) -> bool {
    use nix::libc;

    // XNU killpg1 filters SZOMB and returns EPERM when no target is found.
    // EPERM also means permission denied for live members. The caller must
    // keep its exited group leader unreaped to preserve the group identity;
    // a killed group can still contain other zombies awaiting their reapers.
    if !leader_has_exited_unreaped(pid) {
        return false;
    }

    // The sizing call covers all processes, including zombies. A full list
    // is required; never interpret an empty or failed enumeration as success.
    let capacity = unsafe { libc::proc_listpgrppids(pid, std::ptr::null_mut(), 0) };
    if capacity <= 0 {
        return false;
    }
    let mut members = vec![0 as libc::pid_t; (capacity as usize).saturating_add(32)];
    let list = |members: &mut [libc::pid_t]| {
        let count = unsafe {
            libc::proc_listpgrppids(
                pid,
                members.as_mut_ptr().cast(),
                std::mem::size_of_val(members) as libc::c_int,
            )
        };
        (count > 0 && (count as usize) < members.len()).then_some(count as usize)
    };
    let Some(count) = list(&mut members) else {
        return false;
    };
    let exited: Vec<_> = members[..count]
        .iter()
        .copied()
        .filter(|member| *member == pid || macos_process_has_exited(*member as u32) == Some(true))
        .collect();
    // Members can be reaped during inspection. Re-read the group and require
    // every remaining member to have positive exit evidence. A new/live
    // member or failed query retains the original permission error.
    let Some(count) = list(&mut members) else {
        return false;
    };
    members[..count].contains(&pid)
        && members[..count]
            .iter()
            .all(|member| exited.contains(member))
}

pub fn configure_daemon_command(command: &mut Command) {
    unsafe {
        command.pre_exec(|| {
            setsid().map_err(std::io::Error::other)?;
            Ok(())
        });
    }
}

#[cfg_attr(target_os = "android", allow(dead_code))]
pub const SYSTEMD_SCOPE_ENV: &str = "DEVSHELL_SYSTEMD_SCOPE";

#[cfg_attr(target_os = "android", allow(dead_code))]
fn is_systemd_scope_disabled(value: Option<&str>) -> bool {
    matches!(
        value
            .map(|entry| entry.trim().to_ascii_lowercase())
            .as_deref(),
        Some("0" | "false" | "no" | "off")
    )
}

#[cfg_attr(target_os = "android", allow(dead_code))]
fn sanitize_systemd_unit_segment(raw: &str, max_len: usize, fallback: &str) -> String {
    let mut sanitized = String::with_capacity(raw.len().min(max_len));
    let mut previous_dash = false;
    for ch in raw.chars() {
        let valid = ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-');
        if valid {
            sanitized.push(ch);
            previous_dash = false;
        } else if !previous_dash {
            sanitized.push('-');
            previous_dash = true;
        }
        if sanitized.len() >= max_len {
            break;
        }
    }
    let trimmed = sanitized.trim_matches('-');
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.to_string()
    }
}

#[cfg_attr(target_os = "android", allow(dead_code))]
fn format_systemd_scope_unit_name(role: &str, instance: &str, pid: u32, suffix: u128) -> String {
    let role_part = sanitize_systemd_unit_segment(role, 32, "daemon");
    let instance_part = sanitize_systemd_unit_segment(instance, 64, "default");
    format!("portable-devshell-{role_part}-{instance_part}-{pid}-{suffix:x}.scope")
}

/// Best-effort move of a detached daemon process into its own transient
/// systemd user `.scope` unit on Linux so stopping the caller's `.scope`
/// does not SIGTERM the daemon.
pub fn isolate_daemon_in_systemd_scope(pid: u32, role: &str, instance: &str) -> bool {
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (pid, role, instance);
        false
    }
    #[cfg(target_os = "linux")]
    {
        use std::path::Path;
        use std::process::Stdio;
        use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

        if pid == 0 {
            return false;
        }
        if is_systemd_scope_disabled(std::env::var(SYSTEMD_SCOPE_ENV).ok().as_deref()) {
            return false;
        }
        if !Path::new("/run/systemd/system").exists() {
            return false;
        }
        let has_user_bus = std::env::var("DBUS_SESSION_BUS_ADDRESS")
            .ok()
            .is_some_and(|value| !value.trim().is_empty())
            || std::env::var("XDG_RUNTIME_DIR")
                .ok()
                .is_some_and(|dir| !dir.is_empty() && Path::new(&dir).join("bus").exists());
        if !has_user_bus {
            return false;
        }

        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos() & 0xffff_ffff)
            .unwrap_or(0);
        let unit_name = format_systemd_scope_unit_name(role, instance, pid, suffix);
        let description = format!("Portable DevShell {role} ({instance})");
        let pid_str = pid.to_string();

        let mut child = match Command::new("busctl")
            .current_dir("/")
            .args([
                "--user",
                "call",
                "org.freedesktop.systemd1",
                "/org/freedesktop/systemd1",
                "org.freedesktop.systemd1.Manager",
                "StartTransientUnit",
                "ssa(sv)a(sa(sv))",
                &unit_name,
                "fail",
                "4",
                "Description",
                "s",
                &description,
                "PIDs",
                "au",
                "1",
                &pid_str,
                "CollectMode",
                "s",
                "inactive-or-failed",
                "Slice",
                "s",
                "background.slice",
                "0",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            Ok(child) => child,
            Err(_) => return false,
        };

        let busctl_deadline = Instant::now() + Duration::from_secs(2);
        let succeeded = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status.success(),
                Ok(None) => {
                    if Instant::now() >= busctl_deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        break false;
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(_) => break false,
            }
        };
        if !succeeded {
            return false;
        }

        let cgroup_path = format!("/proc/{pid}/cgroup");
        let settle_deadline = Instant::now() + Duration::from_millis(250);
        while Instant::now() < settle_deadline {
            match std::fs::read_to_string(&cgroup_path) {
                Ok(cgroup) if cgroup.split(['/', '\n']).any(|part| part == unit_name) => {
                    return true;
                }
                Ok(_) => std::thread::sleep(Duration::from_millis(5)),
                Err(_) => return false,
            }
        }
        false
    }
}

#[cfg(test)]
mod tests {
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
}
