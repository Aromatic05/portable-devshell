use std::time::Duration;

use super::status;
use super::{install, update};
use crate::capability::process::client::discover_instance_names;
use crate::daemon::process::{self, DaemonState, lifecycle::shutdown};
use crate::instance::storage::{InstancePaths, ensure_dir};
use crate::instance::{InstanceLock, InstanceName, read_config};
use crate::transport::endpoint::channel::EndpointPaths;

// The APK supplies the executable. Never accept an update URL or payload from Control.
pub fn run(name: Option<String>, start: bool) -> Result<String, String> {
    if std::env::var("DEVSHELL_ANDROID_CONTAINER").as_deref() != Ok("1")
        || std::env::var_os("DEVSHELL_ANDROID_PROOT").is_some()
    {
        return Err("Requires the rootful Android Arch container".into());
    }
    let Some(name) = name else {
        let mut candidates = Vec::new();
        for instance in discover_instance_names()? {
            let paths = InstancePaths::resolve(&instance)?;
            if !paths.config_file.try_exists().map_err(|e| e.to_string())? {
                continue;
            }
            let config = read_config(&paths, &instance)
                .map_err(|_| format!("Cannot read Worker configuration for {instance}"))?;
            if let Some(reverse) = config.reverse {
                let url = url::Url::parse(&reverse.controller_url)
                    .map_err(|_| format!("Invalid controller for {instance}"))?;
                candidates.push(serde_json::json!({
                    "instance": instance.as_str(), "origin": url.origin().ascii_serialization(),
                }));
            }
        }
        return serde_json::to_string(&candidates).map_err(|e| e.to_string());
    };
    let instance = InstanceName::parse(&name)?;
    let paths = InstancePaths::resolve(&instance)?;
    let sockets = EndpointPaths::resolve(&instance)?;
    ensure_dir(&paths.state_dir, 0o700)?;
    let lock = InstanceLock::acquire(&paths)?;
    read_config(&paths, &instance)
        .map_err(|_| format!("Cannot read Worker configuration for {instance}"))?
        .reverse
        .ok_or("Worker is not enrolled")?;
    let current = status::inspect(&instance)?;
    if !current.running && !start {
        return serde_json::to_string(&current).map_err(|e| e.to_string());
    }
    let sha = process::current_worker_sha256().ok_or("Cannot identify APK Worker")?;
    if current.running {
        let previous = current
            .worker_sha256
            .as_deref()
            .ok_or("Unknown running Worker SHA")?;
        if previous == sha {
            return serde_json::to_string(&current).map_err(|e| e.to_string());
        }
        let version = current
            .worker_version
            .as_deref()
            .ok_or("Unknown running Worker version")?;
        if semver::Version::parse(version).map_err(|e| e.to_string())?
            > semver::Version::parse(env!("CARGO_PKG_VERSION")).map_err(|e| e.to_string())?
        {
            return Err(format!(
                "Running Worker {version} is newer than APK; daemon preserved"
            ));
        }
        update::replace_daemon(&instance, &paths, &sockets, previous)?;
    } else {
        if process::daemon_state(&paths, &sockets) == DaemonState::Stale {
            shutdown::stop_stale_daemon(&paths, &sockets, Duration::from_secs(5))?;
        }
        ensure_dir(&paths.logs_dir, 0o700)?;
        ensure_dir(&paths.artifacts_dir, 0o700)?;
        ensure_dir(&sockets.instance_runtime_dir, 0o700)?;
        let binary = install::install_current_binary()?;
        install::start_installed_worker_locked(&binary, &instance, &paths, &sockets, &lock)?;
    }
    let active = status::inspect(&instance)?;
    if !active.running || active.worker_sha256.as_deref() != Some(&sha) {
        return Err("APK Worker failed local identity verification".into());
    }
    serde_json::to_string(&active).map_err(|e| e.to_string())
}
