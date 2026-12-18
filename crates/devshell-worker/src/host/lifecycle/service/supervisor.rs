use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

use crate::daemon::log::append_log;
use crate::daemon::process::lifecycle::shutdown;
use crate::daemon::process::{self, DaemonState};
use crate::host::lifecycle::{start, stop};
use crate::instance::storage::{InstancePaths, ensure_dir};
use crate::instance::{InstanceLock, InstanceName, build_config, write_config};
use crate::transport::endpoint::channel::EndpointPaths;

use super::resolve_service_binary;

const STOPPED_BY_USER_FILE: &str = "stopped-by-user";
const SUPERVISOR_LOCK_FILE: &str = "service-supervisor.lock";
const MAX_CONSECUTIVE_RESTART_FAILURES: u32 = 5;
const HEALTHY_RESET_SECS: u64 = 30;

pub fn mark_stopped_by_user(paths: &InstancePaths) {
    if ensure_dir(&paths.state_dir, 0o700).is_ok() {
        let _ = fs::write(stopped_by_user_path(paths), b"stopped\n");
    }
}

pub fn clear_stopped_by_user(paths: &InstancePaths) {
    let _ = fs::remove_file(stopped_by_user_path(paths));
}

pub fn is_stopped_by_user(paths: &InstancePaths) -> bool {
    stopped_by_user_path(paths).exists()
}

fn stopped_by_user_path(paths: &InstancePaths) -> PathBuf {
    paths.state_dir.join(STOPPED_BY_USER_FILE)
}

/// Long-lived foreground supervisor executed by native OS user service managers
/// (`systemd --user`, macOS `LaunchAgent`, Windows Scheduled Task).
///
/// Responsibilities:
/// - Adopts an already-running Worker daemon without double-starting, or starts
///   one waiting only for local IPC readiness (never blocking on Control's
///   Reverse Ready, preventing service-manager startup timeouts while offline).
/// - Monitors the Worker daemon across its entire lifetime and automatically
///   restarts it with bounded backoff after crashes (SIGKILL / OOM / panic).
/// - Exits with code 0 when the user intentionally runs `devshell-worker stop`
///   or when the OS service manager sends SIGTERM/SIGINT, so `Restart=on-failure`
///   / `KeepAlive.SuccessfulExit=false` does not fight intentional stops.
/// - Serializes with `_upgrade-restart` via `InstanceLock` so Worker self-updates
///   are adopted seamlessly without spurious restarts.
pub fn run(instance_raw: &str, home_override: Option<&str>) -> Result<String, String> {
    if let Some(home) = home_override.map(str::trim).filter(|v| !v.is_empty()) {
        // Safe: invoked once at process startup before spawning background threads.
        unsafe {
            std::env::set_var("PORTABLE_DEVSHELL_HOME", home);
        }
    }

    let instance = InstanceName::parse(instance_raw)?;
    let paths = InstancePaths::resolve(&instance)?;
    let sockets = EndpointPaths::resolve(&instance)?;
    ensure_dir(&paths.instance_root, 0o700)?;
    let _ = crate::host::home::set_stable_working_directory(Some(&paths.instance_root));
    ensure_dir(&paths.state_dir, 0o700)?;
    ensure_dir(&paths.logs_dir, 0o700)?;

    let _supervisor_lock = match try_acquire_supervisor_lock(&paths)? {
        Some(lock) => lock,
        None => {
            // Another supervisor is already managing this instance.
            return Ok(String::new());
        }
    };

    let _signal_guard = termination_signal::TerminationSignalGuard::install();
    let poll_interval = std::env::var("DEVSHELL_WORKER_SUPERVISOR_POLL_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|ms| *ms >= 50)
        .map(Duration::from_millis)
        .unwrap_or_else(|| Duration::from_secs(1));

    // Explicit service start clears any previous user-stop marker.
    clear_stopped_by_user(&paths);

    let executable = current_service_executable()?;
    ensure_daemon_running(&instance, &paths, &sockets, &executable, false)?;
    let _ = append_log(&paths, "service supervisor active");

    let mut consecutive_failures: u32 = 0;
    let mut consecutive_crashes: u32 = 0;
    let mut healthy_since: Option<Instant> = Some(Instant::now());

    loop {
        if sleep_interruptible(poll_interval) {
            let _ = append_log(&paths, "service supervisor stopping on termination signal");
            // Avoid acquiring InstanceLock if the daemon is already stopped (e.g. during
            // `devshell-worker retire`, which holds InstanceLock while stopping the service).
            if !is_stopped_by_user(&paths)
                && process::daemon_state(&paths, &sockets) != DaemonState::Stopped
            {
                let _ = stop::stop_instance(&instance);
            }
            return Ok(String::new());
        }

        // Non-blocking lock prevents deadlocking against `retire` / `stop` / `_upgrade-restart`
        // if a termination signal arrives while another lifecycle command holds InstanceLock.
        let Some(lock) = InstanceLock::try_acquire(&paths)? else {
            continue;
        };
        let state = process::daemon_state(&paths, &sockets);
        match state {
            DaemonState::Running => {
                if let Some(since) = healthy_since {
                    if since.elapsed() >= Duration::from_secs(HEALTHY_RESET_SECS) {
                        consecutive_failures = 0;
                        consecutive_crashes = 0;
                    }
                } else {
                    healthy_since = Some(Instant::now());
                }
                drop(lock);
            }
            DaemonState::Stopped | DaemonState::Stale => {
                if is_stopped_by_user(&paths) {
                    let _ = append_log(
                        &paths,
                        "service supervisor exiting cleanly after explicit user stop",
                    );
                    drop(lock);
                    return Ok(String::new());
                }

                healthy_since = None;
                let state_label = match state {
                    DaemonState::Stale => "stale",
                    DaemonState::Stopped => "stopped",
                    DaemonState::Running => unreachable!(),
                };
                let _ = append_log(
                    &paths,
                    &format!(
                        "service supervisor detected worker crash (state={state_label}); restarting"
                    ),
                );
                if state == DaemonState::Stale {
                    let _ = shutdown::stop_stale_daemon(&paths, &sockets, Duration::from_secs(5));
                }
                let _ = process::clear_runtime_files(&paths, &sockets);
                drop(lock);

                let backoff = restart_backoff(consecutive_crashes.max(consecutive_failures));
                consecutive_crashes = consecutive_crashes.saturating_add(1);
                if !backoff.is_zero() && sleep_interruptible(backoff) {
                    let _ =
                        append_log(&paths, "service supervisor stopping during restart backoff");
                    return Ok(String::new());
                }

                let exec_now = current_service_executable().unwrap_or_else(|_| executable.clone());
                match ensure_daemon_running(&instance, &paths, &sockets, &exec_now, true) {
                    Ok(EnsureOutcome::Running) => {
                        let _ = append_log(&paths, "service supervisor restarted worker daemon");
                        consecutive_failures = 0;
                        healthy_since = Some(Instant::now());
                    }
                    Ok(EnsureOutcome::StoppedByUser) => {
                        let _ = append_log(
                            &paths,
                            "service supervisor exiting cleanly after user stop during backoff",
                        );
                        return Ok(String::new());
                    }
                    Err(error) => {
                        consecutive_failures = consecutive_failures.saturating_add(1);
                        let _ = append_log(
                            &paths,
                            &format!(
                                "service supervisor restart attempt {consecutive_failures} failed: {error}"
                            ),
                        );
                        if consecutive_failures >= MAX_CONSECUTIVE_RESTART_FAILURES {
                            return Err(format!(
                                "worker daemon failed to restart after {consecutive_failures} consecutive attempts: {error}"
                            ));
                        }
                    }
                }
            }
        }
    }
}

enum EnsureOutcome {
    Running,
    StoppedByUser,
}

fn ensure_daemon_running(
    instance: &InstanceName,
    paths: &InstancePaths,
    sockets: &EndpointPaths,
    executable: &Path,
    respect_user_stop: bool,
) -> Result<EnsureOutcome, String> {
    let _lock = InstanceLock::acquire(paths)?;
    if respect_user_stop && is_stopped_by_user(paths) {
        return Ok(EnsureOutcome::StoppedByUser);
    }
    match process::daemon_state(paths, sockets) {
        DaemonState::Running => Ok(EnsureOutcome::Running),
        DaemonState::Stale => {
            shutdown::stop_stale_daemon(paths, sockets, Duration::from_secs(5))?;
            process::clear_runtime_files(paths, sockets)?;
            spawn_daemon_local(instance, paths, sockets, executable)?;
            Ok(EnsureOutcome::Running)
        }
        DaemonState::Stopped => {
            process::clear_runtime_files(paths, sockets)?;
            spawn_daemon_local(instance, paths, sockets, executable)?;
            Ok(EnsureOutcome::Running)
        }
    }
}

fn spawn_daemon_local(
    instance: &InstanceName,
    paths: &InstancePaths,
    sockets: &EndpointPaths,
    executable: &Path,
) -> Result<(), String> {
    if !paths.config_file.exists() {
        let config = build_config(instance)?;
        write_config(paths, &config)?;
    }
    let runtime = process::WorkerRuntimeContext {
        instance: instance.clone(),
        platform: process::PlatformInfo {
            os: std::env::consts::OS,
            arch: std::env::consts::ARCH,
        },
        security_mode: process::current_security_mode(),
        worker_sha256: process::current_worker_sha256(),
    };
    start::start_daemon_executable(instance, paths, sockets, &runtime, executable)
}

fn current_service_executable() -> Result<PathBuf, String> {
    let exe = std::env::current_exe()
        .map_err(|error| format!("failed to resolve current worker executable: {error}"))?;
    // The app refreshes this APK-owned executable on container start.
    if std::env::var_os("DEVSHELL_ANDROID_PROOT").as_deref() == Some(std::ffi::OsStr::new("1")) {
        return Ok(exe);
    }
    Ok(resolve_service_binary(&exe))
}

fn restart_backoff(consecutive_failures: u32) -> Duration {
    match consecutive_failures {
        0 => Duration::from_millis(0),
        1 => Duration::from_secs(1),
        2 => Duration::from_secs(2),
        3 => Duration::from_secs(5),
        4 => Duration::from_secs(10),
        _ => Duration::from_secs(30),
    }
}

fn sleep_interruptible(duration: Duration) -> bool {
    let deadline = Instant::now() + duration;
    loop {
        if termination_signal::received_termination_signal().is_some() {
            return true;
        }
        let now = Instant::now();
        if now >= deadline {
            return false;
        }
        let remaining = deadline.saturating_duration_since(now);
        thread::sleep(remaining.min(Duration::from_millis(100)));
    }
}

fn try_acquire_supervisor_lock(paths: &InstancePaths) -> Result<Option<File>, String> {
    let lock_path = paths.state_dir.join(SUPERVISOR_LOCK_FILE);
    let file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)
        .map_err(|error| format!("failed to open {}: {error}", lock_path.display()))?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(error)) => {
            Err(format!("failed to lock {}: {error}", lock_path.display()))
        }
    }
}

#[cfg(unix)]
mod termination_signal {
    use std::sync::atomic::{AtomicI32, Ordering};

    use nix::libc;
    use nix::sys::signal::{SaFlags, SigAction, SigHandler, SigSet, Signal, sigaction};

    static RECEIVED_SIGNAL: AtomicI32 = AtomicI32::new(0);

    extern "C" fn handle_termination_signal(signal: libc::c_int) {
        let _ = RECEIVED_SIGNAL.compare_exchange(0, signal, Ordering::SeqCst, Ordering::SeqCst);
    }

    pub(super) struct TerminationSignalGuard {
        previous_sigterm: Option<SigAction>,
        previous_sigint: Option<SigAction>,
    }

    impl TerminationSignalGuard {
        pub(super) fn install() -> Self {
            RECEIVED_SIGNAL.store(0, Ordering::SeqCst);
            let action = SigAction::new(
                SigHandler::Handler(handle_termination_signal),
                SaFlags::empty(),
                SigSet::empty(),
            );
            let previous_sigterm = unsafe { sigaction(Signal::SIGTERM, &action) }.ok();
            let previous_sigint = unsafe { sigaction(Signal::SIGINT, &action) }.ok();
            Self {
                previous_sigterm,
                previous_sigint,
            }
        }
    }

    impl Drop for TerminationSignalGuard {
        fn drop(&mut self) {
            if let Some(previous) = self.previous_sigterm {
                let _ = unsafe { sigaction(Signal::SIGTERM, &previous) };
            }
            if let Some(previous) = self.previous_sigint {
                let _ = unsafe { sigaction(Signal::SIGINT, &previous) };
            }
        }
    }

    pub(super) fn received_termination_signal() -> Option<&'static str> {
        match RECEIVED_SIGNAL.load(Ordering::SeqCst) {
            0 => None,
            libc::SIGTERM => Some("SIGTERM"),
            libc::SIGINT => Some("SIGINT"),
            _ => Some("signal"),
        }
    }
}

#[cfg(not(unix))]
mod termination_signal {
    pub(super) struct TerminationSignalGuard;

    impl TerminationSignalGuard {
        pub(super) fn install() -> Self {
            Self
        }
    }

    pub(super) fn received_termination_signal() -> Option<&'static str> {
        None
    }
}
