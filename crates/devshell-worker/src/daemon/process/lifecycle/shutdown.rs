use std::thread;
use std::time::{Duration, Instant};

use crate::capability::rpc::request::RpcRequest;
use crate::daemon::process;
use crate::daemon::process::platform::{process_is_running, terminate_process};
use crate::instance::InstanceLock;
use crate::instance::storage::InstancePaths;
use crate::transport::endpoint::channel::EndpointPaths;

pub fn request_stop(socket_paths: &EndpointPaths) -> Result<(), String> {
    let response = crate::capability::rpc::bridge::send_request_with_timeout(
        &socket_paths.socket_file,
        &RpcRequest::request("stop-1", "worker.stop", serde_json::json!({})),
        Duration::from_secs(1),
    )?;

    if response.ok {
        Ok(())
    } else {
        let error = response
            .error
            .map(|value| value.message)
            .unwrap_or_else(|| "daemon stop request failed".to_string());
        Err(error)
    }
}

pub fn stop_stale_daemon(
    instance_paths: &InstancePaths,
    socket_paths: &EndpointPaths,
    timeout: Duration,
) -> Result<bool, String> {
    let Some(pid) = process::read_pid(instance_paths) else {
        process::clear_runtime_files(instance_paths, socket_paths)?;
        return Ok(false);
    };

    if !process_is_running(pid) {
        process::clear_runtime_files(instance_paths, socket_paths)?;
        return Ok(false);
    }

    if InstanceLock::try_acquire_daemon(instance_paths)?.is_some() {
        process::clear_runtime_files(instance_paths, socket_paths)?;
        return Ok(false);
    }

    terminate_daemon_process(pid, instance_paths, socket_paths, timeout)?;
    Ok(true)
}

pub fn terminate_daemon_process(
    pid: u32,
    instance_paths: &InstancePaths,
    socket_paths: &EndpointPaths,
    timeout: Duration,
) -> Result<(), String> {
    if InstanceLock::try_acquire_daemon(instance_paths)?.is_some() {
        return process::clear_runtime_files(instance_paths, socket_paths);
    }
    if process_is_running(pid) {
        verify_daemon_process_identity(pid)?;
        terminate_process(pid, false)?;
        if !wait_for_daemon_exit(pid, instance_paths, timeout)? {
            if InstanceLock::try_acquire_daemon(instance_paths)?.is_some() {
                return process::clear_runtime_files(instance_paths, socket_paths);
            }
            verify_daemon_process_identity(pid)?;
            terminate_process(pid, true)?;
            if !wait_for_daemon_exit(pid, instance_paths, timeout)? {
                return Err(format!("daemon process {pid} did not stop"));
            }
        }
    }
    process::clear_runtime_files(instance_paths, socket_paths)
}

pub fn terminate_spawned_daemon(
    daemon: &mut process::SpawnedDaemon,
    instance_paths: &InstancePaths,
    socket_paths: &EndpointPaths,
    timeout: Duration,
) -> Result<(), String> {
    let pid = daemon.pid();
    if !daemon.has_exited() {
        terminate_process(pid, false)?;
        if !wait_for_spawned_process_exit(daemon, timeout) {
            terminate_process(pid, true)?;
            if !wait_for_spawned_process_exit(daemon, timeout) {
                return Err(format!("daemon process {pid} did not stop"));
            }
        }
    }
    process::clear_runtime_files(instance_paths, socket_paths)
}

pub fn wait_until_stopped(
    expected_pid: Option<u32>,
    instance_paths: &InstancePaths,
    timeout: Duration,
) -> Result<(), String> {
    let started = Instant::now();
    while started.elapsed() <= timeout {
        let stopped = match expected_pid {
            Some(pid) => {
                !process_is_running(pid)
                    || InstanceLock::try_acquire_daemon(instance_paths)?.is_some()
            }
            None => InstanceLock::try_acquire_daemon(instance_paths)?.is_some(),
        };
        if stopped {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(50));
    }

    Err(format!(
        "daemon did not stop for {}",
        instance_paths.instance_root.display()
    ))
}

fn wait_for_daemon_exit(
    pid: u32,
    instance_paths: &InstancePaths,
    timeout: Duration,
) -> Result<bool, String> {
    let started = Instant::now();
    while started.elapsed() <= timeout {
        if !process_is_running(pid) || InstanceLock::try_acquire_daemon(instance_paths)?.is_some() {
            return Ok(true);
        }
        thread::sleep(Duration::from_millis(50));
    }
    Ok(false)
}

fn wait_for_spawned_process_exit(daemon: &mut process::SpawnedDaemon, timeout: Duration) -> bool {
    let started = Instant::now();
    while started.elapsed() <= timeout {
        if daemon.has_exited() {
            return true;
        }
        thread::sleep(Duration::from_millis(50));
    }
    daemon.has_exited()
}

fn verify_daemon_process_identity(pid: u32) -> Result<(), String> {
    match check_daemon_process_identity(pid) {
        Some(true) | None => Ok(()),
        Some(false) => Err(format!(
            "refusing to terminate pid {pid}: process does not match a devshell-worker daemon"
        )),
    }
}

#[cfg(any(target_os = "linux", target_os = "android", target_os = "macos"))]
fn current_executable_name() -> Option<String> {
    std::env::current_exe().ok().and_then(|path| {
        path.file_name()
            .map(|name| name.to_string_lossy().into_owned())
    })
}

#[cfg(any(target_os = "linux", target_os = "android", target_os = "macos", test))]
fn binary_name_matches_worker(name: &str, current_exe_name: Option<&str>) -> bool {
    let normalized = name
        .strip_suffix(" (deleted)")
        .unwrap_or(name)
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(name);
    if normalized.is_empty() {
        return false;
    }
    let lower = normalized.to_ascii_lowercase();
    if lower == "devshell-worker"
        || lower == "devshell-worker.exe"
        || lower.starts_with("devshell-worker-")
        || lower.starts_with("devshell_worker-")
        || lower == "libdevshell_worker.so"
    {
        return true;
    }
    current_exe_name.is_some_and(|exe| normalized == exe)
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn check_daemon_process_identity(pid: u32) -> Option<bool> {
    let current_name = current_executable_name();
    let mut inspected = false;
    if let Ok(exe) = std::fs::read_link(format!("/proc/{pid}/exe")) {
        inspected = true;
        if binary_name_matches_worker(&exe.to_string_lossy(), current_name.as_deref()) {
            return Some(true);
        }
    }
    if let Ok(cmdline) = std::fs::read(format!("/proc/{pid}/cmdline"))
        && !cmdline.is_empty()
    {
        inspected = true;
        for arg in cmdline.split(|byte| *byte == 0) {
            if arg.is_empty() {
                continue;
            }
            let text = String::from_utf8_lossy(arg);
            if binary_name_matches_worker(&text, current_name.as_deref()) {
                return Some(true);
            }
        }
    }
    inspected.then_some(false)
}

#[cfg(target_os = "macos")]
fn check_daemon_process_identity(pid: u32) -> Option<bool> {
    let current_name = current_executable_name();
    let mut buf = vec![0u8; 4096];
    let len = unsafe {
        libc::proc_pidpath(
            pid as libc::c_int,
            buf.as_mut_ptr().cast(),
            buf.len() as u32,
        )
    };
    if len <= 0 {
        return None;
    }
    let path = String::from_utf8_lossy(&buf[..len as usize]);
    Some(binary_name_matches_worker(&path, current_name.as_deref()))
}

#[cfg(not(any(target_os = "linux", target_os = "android", target_os = "macos")))]
fn check_daemon_process_identity(_pid: u32) -> Option<bool> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binary_name_matcher_recognizes_worker_binaries_and_rejects_unrelated() {
        assert!(binary_name_matches_worker(
            "/usr/local/bin/devshell-worker",
            None
        ));
        assert!(binary_name_matches_worker(
            "/opt/devshell/devshell-worker (deleted)",
            None
        ));
        assert!(binary_name_matches_worker("libdevshell_worker.so", None));
        assert!(binary_name_matches_worker(
            "/tmp/devshell-worker-abc123",
            None
        ));
        assert!(!binary_name_matches_worker("/usr/bin/sleep", None));
        assert!(!binary_name_matches_worker("/usr/sbin/sshd", None));
    }

    #[cfg(unix)]
    #[test]
    fn terminate_daemon_process_does_not_kill_unrelated_pid_when_lock_free_or_identity_mismatch() {
        use std::process::{Command, Stdio};

        struct KillChildOnDrop(std::process::Child);
        impl Drop for KillChildOnDrop {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        let dir = devshell_worker_core::testing::temp_dir();
        let instance_root = dir.path().join("inst");
        let state_dir = instance_root.join("state");
        std::fs::create_dir_all(&state_dir).unwrap();
        let instance_paths = InstancePaths {
            home_root: dir.path().to_path_buf(),
            instance_root: instance_root.clone(),
            config_file: instance_root.join("config.toml"),
            logs_dir: instance_root.join("logs"),
            log_file: instance_root.join("logs/worker.log"),
            artifacts_dir: instance_root.join("artifacts"),
            state_dir: state_dir.clone(),
            pid_file: state_dir.join("worker.pid"),
            lock_file: state_dir.join("worker.lock"),
            daemon_lock_file: state_dir.join("worker-daemon.lock"),
        };
        let socket_paths = EndpointPaths {
            instance_runtime_dir: dir.path().join("rt"),
            socket_file: dir.path().join("rt/worker.sock"),
            transport_socket_file: dir.path().join("rt/transport.sock"),
        };

        let mut child = KillChildOnDrop(
            Command::new("sleep")
                .arg("60")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap(),
        );
        let unrelated_pid = child.0.id();
        std::fs::write(&instance_paths.pid_file, format!("{unrelated_pid}\n")).unwrap();

        // Case 1: Daemon lock is free -> recycled PID must NOT be signaled.
        terminate_daemon_process(
            unrelated_pid,
            &instance_paths,
            &socket_paths,
            Duration::from_millis(200),
        )
        .unwrap();
        assert!(
            child.0.try_wait().unwrap().is_none(),
            "unrelated process must remain alive when daemon lock is free"
        );
        assert!(!instance_paths.pid_file.exists());

        // Case 2: On Linux/Android/macOS, even if daemon lock is held, an unrelated
        // process identity must be refused instead of killed.
        #[cfg(any(target_os = "linux", target_os = "android", target_os = "macos"))]
        {
            let _held_lock = InstanceLock::try_acquire_daemon(&instance_paths)
                .unwrap()
                .expect("acquire daemon lock");
            std::fs::write(&instance_paths.pid_file, format!("{unrelated_pid}\n")).unwrap();
            let err = terminate_daemon_process(
                unrelated_pid,
                &instance_paths,
                &socket_paths,
                Duration::from_millis(200),
            )
            .unwrap_err();
            assert!(
                err.contains("refusing to terminate pid"),
                "expected identity mismatch error, got: {err}"
            );
            assert!(
                child.0.try_wait().unwrap().is_none(),
                "unrelated process must remain alive on identity mismatch"
            );
        }
    }
}
