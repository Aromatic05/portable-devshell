#[cfg(not(target_os = "android"))]
use crate::capability::rpc::bridge::send_request_with_timeout;
#[cfg(not(target_os = "android"))]
use crate::capability::rpc::request::RpcRequest;
#[derive(Debug, Clone)]
pub struct UpgradeRestartOptions {
    pub instance: String,
    pub expected_pid: u32,
    pub expected_generation: u64,
}
#[cfg(not(target_os = "android"))]
use crate::host::lifecycle::{start, stop};
#[cfg(not(target_os = "android"))]
use crate::daemon::log::append_log;
#[cfg(not(target_os = "android"))]
use crate::daemon::process::{self, DaemonState};
#[cfg(not(target_os = "android"))]
use crate::host::lifecycle::install;
#[cfg(not(target_os = "android"))]
use crate::host::lifecycle::service;
#[cfg(not(target_os = "android"))]
use crate::instance::InstanceLock;
#[cfg(not(target_os = "android"))]
use crate::instance::InstanceName;
#[cfg(not(target_os = "android"))]
use crate::instance::storage::InstancePaths;
#[cfg(not(target_os = "android"))]
use crate::transport::endpoint::channel::EndpointPaths;
#[cfg(not(target_os = "android"))]
use crate::transport::reverse::state;

/// Run by the *new* Worker binary, detached from the old Reverse connection.
/// The old executable remains available until the replacement is running.
pub fn restart(args: UpgradeRestartOptions) -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        let _ = args;
        return Err(
            "Native Android APK Worker self-update is disabled; update the Android APK instead."
                .to_string(),
        );
    }
    #[cfg(not(target_os = "android"))]
    {
    if self_update_disabled() {
        return Err(
            "Worker self-update is disabled by environment policy; update the host package instead."
                .to_string(),
        );
    }
    let instance = InstanceName::parse(&args.instance)?;
    let paths = InstancePaths::resolve(&instance)?;
    let sockets = EndpointPaths::resolve(&instance)?;
    let _lock = InstanceLock::acquire(&paths)?;
    let result = restart_locked(&args, &instance, &paths, &sockets);
    if let Err(error) = &result {
        // The shell detached this helper with stderr discarded. Keep its real
        // failure observable locally without assigning it to a successor's state.
        let _ = append_log(
            &paths,
            &format!(
                "reverse Worker update helper failed pid={} generation={}: {error}",
                args.expected_pid, args.expected_generation,
            ),
        );
    }
    result
    }
}

#[cfg(not(target_os = "android"))]
fn restart_locked(
    args: &UpgradeRestartOptions,
    instance: &InstanceName,
    paths: &InstancePaths,
    sockets: &EndpointPaths,
) -> Result<String, String> {
    // A staged job owns only the daemon/connection that requested it. Holding
    // the existing instance lock through stop, spawn and rollback makes a user
    // stop linearize either before this check or after the replacement exists.
    if process::read_pid(paths) != Some(args.expected_pid)
        || state::generation(paths) != args.expected_generation
        || process::daemon_state(paths, sockets) != DaemonState::Running
    {
        return Err("staged Worker update expired; daemon preserved".to_string());
    }
    let status = send_request_with_timeout(
        &sockets.socket_file,
        &RpcRequest::request("update-identity", "worker.status", serde_json::json!({})),
        std::time::Duration::from_secs(5),
    )?;
    let previous_sha = status
        .result
        .as_ref()
        .filter(|_| status.ok)
        .and_then(|value| value.get("workerSha256"))
        .and_then(serde_json::Value::as_str)
        .ok_or("cannot identify previous Worker content; daemon preserved")?;
    replace_daemon(instance, paths, sockets, previous_sha)
}

#[cfg(not(target_os = "android"))]
pub(super) fn replace_daemon(
    instance: &InstanceName,
    paths: &InstancePaths,
    sockets: &EndpointPaths,
    previous_sha: &str,
) -> Result<String, String> {
    let previous = install::verified_installed_binary(previous_sha)?;

    // Installation verifies the content and returns its immutable path. Any
    // Unix CLI alias activation is independent of this instance's execution.
    // Keep the old daemon running until binary preparation succeeds.
    let installed = install::install_current_binary()?;
    let _ = append_log(paths, "reverse Worker update staged; restarting daemon");
    if let Err(error) = stop::stop_running_daemon(paths, sockets) {
        let _ = append_log(
            paths,
            &format!("reverse Worker update could not stop daemon: {error}"),
        );
        return Err(error);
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
    // Installing can replace the inode this staged helper is executing. Its
    // current_exe() may now name a deleted file; launch the installed path.
    // The daemon derives its identity from its own executable's contents.
    match start::start_daemon_executable(instance, paths, sockets, &runtime, &installed) {
        Ok(()) => {
            service::refresh_after_update(instance, &installed);
            let _ = append_log(paths, "reverse Worker update daemon started");
            Ok(String::new())
        }
        Err(error) => {
            // Roll back this instance's daemon directly. Reinstalling would
            // overwrite another instance's newer CLI alias. Both executables
            // remain available at their verified content paths.
            let restored = install::verify_path(&previous, previous_sha).map_err(|rollback| {
                format!(
                    "Worker update failed: {error}; rollback unavailable at {}: {rollback}",
                    previous.display()
                )
            })?;
            // Roll back under the same lock, using local IPC readiness only.
            // Waiting for network Ready here would block an explicit user stop.
            let runtime = process::WorkerRuntimeContext {
                instance: instance.clone(),
                platform: process::PlatformInfo {
                    os: std::env::consts::OS,
                    arch: std::env::consts::ARCH,
                },
                security_mode: process::current_security_mode(),
                worker_sha256: None,
            };
            start::start_daemon_executable(instance, paths, sockets, &runtime, &restored).map_err(
                |rollback| {
                    let message =
                        format!("Worker update failed: {error}; rollback failed: {rollback}");
                    let _ = append_log(paths, &message);
                    message
                },
            )?;
            let message = format!("Worker update failed, previous version restored: {error}");
            let _ = append_log(paths, &message);
            Err(message)
        }
    }
}

pub const DISABLE_SELF_UPDATE_ENV: &str = "PORTABLE_DEVSHELL_DISABLE_SELF_UPDATE";
const ANDROID_CONTAINER_ENV: &str = "DEVSHELL_ANDROID_CONTAINER";

pub fn self_update_disabled() -> bool {
    if cfg!(target_os = "android") {
        return true;
    }
    env_flag_enabled(DISABLE_SELF_UPDATE_ENV) || env_flag_enabled(ANDROID_CONTAINER_ENV)
}

fn env_flag_enabled(name: &str) -> bool {
    std::env::var(name)
        .ok()
        .is_some_and(|value| is_truthy_flag(&value))
}

fn is_truthy_flag(value: &str) -> bool {
    matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truthy_env_flag_parsing_handles_standard_values() {
        for truthy in ["1", "true", "TRUE", "yes", "On", " 1 "] {
            assert!(is_truthy_flag(truthy), "expected truthy: {truthy}");
        }
        for falsy in ["", "0", "false", "no", "off", "random"] {
            assert!(!is_truthy_flag(falsy), "expected falsy: {falsy}");
        }
    }
}
