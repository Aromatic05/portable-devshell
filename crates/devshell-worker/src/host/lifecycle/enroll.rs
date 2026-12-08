use std::thread;
use std::time::{Duration, Instant};

use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use url::Url;

use crate::capability::rpc::path::protocol_path;
use crate::cli::instance::observe::status::local_hostname;
use crate::daemon::process::{self, DaemonState};
use crate::host::lifecycle::install::{install_current_binary, start_installed_worker};
use crate::host::lifecycle::service::{self, ServiceStatus};
use crate::instance::storage::InstancePaths;
use crate::instance::storage::ensure_dir;
use crate::instance::{
    InstanceLock, InstanceName, WorkerReverseConfig, build_config, read_config, write_config,
};
use crate::transport::reverse::proxy::{apply_http_client_proxy, validate_proxy_url};
use crate::transport::reverse::state;

#[derive(Clone, Debug)]
pub struct EnrollOptions {
    pub controller: String,
    pub device_code: Option<String>,
    pub invite_code: Option<String>,
    pub instance: Option<String>,
    pub proxy_url: Option<String>,
    pub replace_running: bool,
    pub no_service: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EnrollmentRequest<'a> {
    arch: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    device_code: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    hostname: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    instance: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    invite_code: Option<&'a str>,
    os: &'a str,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    two_phase: bool,
    worker_version: &'a str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnrollmentResponse {
    #[serde(default)]
    commit_token: Option<String>,
    controller_url: String,
    device_token: String,
    instance: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EnrollResult {
    instance: String,
    installed_binary: String,
    ok: bool,
    installed: bool,
    enrolled: bool,
    daemon_running: bool,
    started: bool,
    connected: bool,
    connection_state: String,
    stage: &'static str,
    retrying: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_step: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    service: Option<ServiceStatus>,
}

pub fn run(options: EnrollOptions) -> Result<String, String> {
    let device_code = options
        .device_code
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let invite_code = options
        .invite_code
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    match (device_code, invite_code) {
        (None, None) => {
            return Err(
                "enrollment requires --device-code (or DEVSHELL_DEVICE_CODE) or --invite (or DEVSHELL_INVITE_CODE)".to_string(),
            );
        }
        (Some(_), Some(_)) => {
            return Err("pass either --device-code or --invite, not both".to_string());
        }
        _ => {}
    }

    eprintln!("[1/5] Checking local prerequisites and installing worker binary...");
    validate_controller_url(&options.controller)?;
    if let Some(proxy_url) = options.proxy_url.as_deref() {
        validate_proxy_url(proxy_url)?;
    }
    let requested_instance = match options.instance.as_deref().map(str::trim) {
        Some(name) if !name.is_empty() => Some(InstanceName::parse(name)?),
        _ => None,
    };
    // Hold the instance lock across code redemption when --instance is known
    // so another process cannot race to start the same Worker in between.
    let mut held_lock: Option<(InstanceName, InstanceLock)> = None;
    if let Some(ref preflight_instance) = requested_instance {
        let preflight_paths = InstancePaths::resolve(preflight_instance)?;
        let preflight_sockets =
            crate::transport::endpoint::channel::EndpointPaths::resolve(preflight_instance)?;
        ensure_dir(&preflight_paths.instance_root, 0o700)?;
        ensure_dir(&preflight_paths.logs_dir, 0o700)?;
        ensure_dir(&preflight_paths.artifacts_dir, 0o700)?;
        ensure_dir(&preflight_paths.state_dir, 0o700)?;
        let lock = InstanceLock::acquire(&preflight_paths)?;
        let running =
            process::daemon_state(&preflight_paths, &preflight_sockets) == DaemonState::Running;
        if running && !options.replace_running {
            return Err(format!(
                "Worker {preflight_instance} is already running. Re-enrollment stops it and terminates its managed processes. For a normal reconnect, do not enroll again; inspect devshell-worker status --instance {preflight_instance}. To intentionally replace it, rerun enroll with --replace-running (your code has NOT been consumed)."
            ));
        }
        if preflight_paths.config_file.exists() {
            let _ = read_config(&preflight_paths, preflight_instance)?;
        }
        held_lock = Some((preflight_instance.clone(), lock));
    }
    // Install the binary BEFORE calling Control so local permission/disk errors
    // never waste a single-use Device Code or Invite slot.
    let installed_binary = install_current_binary()?;

    eprintln!("[2/5] Enrolling with Control...");
    let endpoint = enrollment_endpoint(&options.controller)?;
    let client = Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(30));
    let client = apply_http_client_proxy(client, options.proxy_url.as_deref())?
        .build()
        .map_err(|error| format!("failed to create enrollment client: {error}"))?;
    let hostname = local_hostname();
    let response = client
        .post(endpoint)
        .json(&EnrollmentRequest {
            arch: std::env::consts::ARCH,
            device_code,
            hostname: Some(hostname.as_str()),
            instance: requested_instance.as_ref().map(InstanceName::as_str),
            invite_code,
            os: std::env::consts::OS,
            two_phase: invite_code.is_some(),
            worker_version: env!("CARGO_PKG_VERSION"),
        })
        .send()
        .map_err(|error| format!("failed to enroll worker: {error}"))?;
    let status = response.status();
    if !status.is_success() {
        let body = response.text().unwrap_or_default();
        return Err(format!(
            "worker enrollment rejected ({status}): {body}\nFor an expired, invalid, revoked, or exhausted code, generate a new Invite or Device Code from Control."
        ));
    }
    let enrollment = response
        .json::<EnrollmentResponse>()
        .map_err(|error| format!("invalid enrollment response: {error}"))?;
    validate_controller_url(&enrollment.controller_url)?;
    let commit_token = enrollment.commit_token.clone();
    let abort_two_phase = |token: &Option<String>| {
        if let Some(tok) = token.as_deref()
            && let Ok(abort_url) = reverse_enroll_phase_endpoint(&options.controller, "enroll-abort")
        {
            let _ = client
                .post(abort_url)
                .json(&serde_json::json!({ "commitToken": tok }))
                .send();
        }
    };

    let prepared = (|| -> Result<_, String> {
        let instance = InstanceName::parse(&enrollment.instance)?;
        let paths = InstancePaths::resolve(&instance)?;
        let socket_paths = crate::transport::endpoint::channel::EndpointPaths::resolve(&instance)?;
        let previous_running = process::daemon_state(&paths, &socket_paths) == DaemonState::Running;
        require_runtime_replacement(previous_running, options.replace_running, instance.as_str())?;
        ensure_dir(&paths.instance_root, 0o700)?;
        ensure_dir(&paths.logs_dir, 0o700)?;
        ensure_dir(&paths.artifacts_dir, 0o700)?;
        ensure_dir(&paths.state_dir, 0o700)?;
        let previous_config = if paths.config_file.exists() {
            Some(read_config(&paths, &instance)?)
        } else {
            None
        };
        Ok((instance, paths, socket_paths, previous_running, previous_config))
    })();
    let (instance, paths, socket_paths, previous_running, previous_config) = match prepared {
        Ok(tuple) => tuple,
        Err(error) => {
            abort_two_phase(&commit_token);
            return Err(error);
        }
    };
    if previous_running {
        eprintln!(
            "Replacing running Worker {instance}: stopping the Worker and terminating its managed processes (--replace-running)."
        );
    }
    eprintln!("[3/5] Saving device credentials and preparing local runtime for {instance}...");
    let mut credentials_saved = false;
    let mut two_phase_committed = commit_token.is_none();
    let mut daemon_started = false;
    let switched = (|| -> Result<(), String> {
        // Release any preflight lock before stop_instance/retire which may acquire it,
        // then re-acquire for the config write.
        let preflight_held = held_lock.take();
        drop(preflight_held);
        crate::cli::instance::lifecycle::stop::stop_instance(&instance)?;
        // Keep persisted user config, logs and artifacts across re-enrollment.
        crate::capability::process::client::retire(&instance, &paths, &socket_paths)?;
        let _lock = InstanceLock::acquire(&paths)?;
        let mut config = match &previous_config {
            Some(config) => config.clone(),
            None => build_config(&instance)?,
        };
        config.reverse = Some(WorkerReverseConfig {
            controller_url: enrollment.controller_url.clone(),
            device_token: enrollment.device_token.clone(),
            generation: 0,
            proxy_url: options.proxy_url.clone(),
        });
        write_config(&paths, &config)?;
        credentials_saved = true;
        drop(_lock);
        eprintln!("[4/5] Starting worker daemon...");
        start_installed_worker(&installed_binary, &instance)?;
        daemon_started = true;
        if let Some(tok) = commit_token.as_deref() {
            let commit_url = reverse_enroll_phase_endpoint(&options.controller, "enroll-commit")?;
            // Commit AFTER the local daemon starts cleanly. enroll-commit is
            // idempotent on Control, so retry transient network failures.
            let mut last_error = None;
            for delay_ms in [0_u64, 300, 1_000] {
                if delay_ms > 0 {
                    thread::sleep(Duration::from_millis(delay_ms));
                }
                match client
                    .post(commit_url.clone())
                    .json(&serde_json::json!({ "commitToken": tok }))
                    .send()
                {
                    Ok(resp) if resp.status().is_success() => {
                        two_phase_committed = true;
                        last_error = None;
                        break;
                    }
                    Ok(resp) => {
                        let status = resp.status();
                        let body = resp.text().unwrap_or_default();
                        last_error = Some(format!(
                            "Control rejected enrollment commit ({status}): {body}"
                        ));
                        if status.is_client_error() {
                            break;
                        }
                    }
                    Err(error) => {
                        last_error = Some(format!("failed to commit invite enrollment: {error}"));
                    }
                }
            }
            if let Some(error) = last_error {
                return Err(error);
            }
        }
        Ok(())
    })();
    if let Err(error) = switched {
        if !two_phase_committed {
            abort_two_phase(&commit_token);
        }
        if daemon_started && !two_phase_committed {
            let _ = crate::cli::instance::lifecycle::stop::stop_instance(&instance);
        }
        if credentials_saved && two_phase_committed && previous_config.is_none() && !previous_running {
            // Preserve newly enrolled credentials on disk so the user can resume
            // with `devshell-worker start` without consuming another Invite/Device Code.
            return Err(format!(
                "worker binary installed and device enrolled as {instance}, but starting the daemon failed: {error}. Credentials were saved; do not enroll again. Resume with: devshell-worker start --instance {instance}"
            ));
        }
        let rollback = (|| -> Result<(), String> {
            if let Some(config) = &previous_config {
                write_config(&paths, config)?;
            } else if paths.config_file.exists() {
                std::fs::remove_file(&paths.config_file)
                    .map_err(|failure| format!("failed to remove provisional config: {failure}"))?;
            }
            if previous_running {
                start_installed_worker(&installed_binary, &instance)?;
            }
            Ok(())
        })();
        return Err(match rollback {
            Ok(()) => format!(
                "worker enrollment installation failed: {error}. The previous configuration was restored. Generate a new Device Code before retrying."
            ),
            Err(rollback_error) => format!(
                "worker enrollment installation failed: {error}; restoring the previous worker also failed: {rollback_error}. Generate a new Device Code before retrying."
            ),
        });
    }
    let service_status = if options.no_service {
        None
    } else {
        let status = service::install_for_enroll(&instance, &installed_binary);
        if status.installed {
            eprintln!(
                "Installed user service ({}): {}",
                status.manager, status.service_name
            );
        }
        if let Some(warning) = &status.warning {
            eprintln!("warning: {warning}");
        }
        if let Some(step) = &status.next_step {
            eprintln!("hint: {step}");
        }
        Some(status)
    };
    eprintln!("[5/5] Checking Reverse connection (the worker will keep retrying)...");
    let deadline = Instant::now() + Duration::from_secs(5);
    let connection = loop {
        let current = state::read(&paths);
        if current
            .as_ref()
            .is_some_and(|status| status.state == "connected")
        {
            break current;
        }
        if Instant::now() >= deadline {
            break current;
        }
        thread::sleep(Duration::from_millis(150));
    };
    let connected = connection
        .as_ref()
        .is_some_and(|status| status.state == "connected");
    let connection_state =
        connection.map_or_else(|| "connecting".to_string(), |status| status.state);
    let next_step = if connected {
        None
    } else {
        Some(format!(
            "Background reconnect is active; do not enroll again. Inspect: devshell-worker status --instance {instance}"
        ))
    };
    if connected {
        eprintln!("Reverse transport connected. Check Control for instance readiness.");
    } else {
        eprintln!(
            "Worker installed and running, but Reverse is {connection_state}. Background reconnect is active; do not enroll again. Inspect: devshell-worker logs --instance {instance}"
        );
    }
    serde_json::to_string_pretty(&EnrollResult {
        instance: instance.as_str().to_string(),
        installed_binary: protocol_path(&installed_binary),
        ok: connected,
        installed: true,
        enrolled: true,
        daemon_running: true,
        started: true,
        connected,
        connection_state,
        stage: if connected {
            "transport_connected"
        } else {
            "daemon_running"
        },
        retrying: !connected,
        next_step,
        service: service_status,
    })
    .map_err(|error| error.to_string())
}

fn require_runtime_replacement(
    running: bool,
    replace_running: bool,
    instance: &str,
) -> Result<(), String> {
    if running && !replace_running {
        return Err(format!(
            "Worker {instance} is already running. Re-enrollment stops it and terminates its managed processes. For a normal reconnect, do not enroll again; inspect devshell-worker logs --instance {instance}. To intentionally replace it, generate a new Device Code (the submitted code has been consumed) and rerun enroll with --replace-running. The local Worker has not been stopped or reconfigured."
        ));
    }
    Ok(())
}

fn enrollment_endpoint(base: &str) -> Result<Url, String> {
    let mut url = Url::parse(base).map_err(|error| format!("invalid controller URL: {error}"))?;
    let base_path = url.path().trim_end_matches('/');
    url.set_path(&format!("{base_path}/reverse/v1/enroll"));
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

fn reverse_enroll_phase_endpoint(base: &str, suffix: &str) -> Result<Url, String> {
    let mut url = Url::parse(base).map_err(|error| format!("invalid controller URL: {error}"))?;
    let base_path = url.path().trim_end_matches('/');
    url.set_path(&format!("{base_path}/reverse/v1/{suffix}"));
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

fn validate_controller_url(value: &str) -> Result<(), String> {
    let url = Url::parse(value).map_err(|error| format!("invalid controller URL: {error}"))?;
    match url.scheme() {
        "https" => Ok(()),
        "http" if is_loopback(url.host_str()) => Ok(()),
        "http" => {
            Err("unencrypted controller URL is only allowed for loopback development".to_string())
        }
        other => Err(format!("unsupported controller URL scheme: {other}")),
    }
}

fn is_loopback(host: Option<&str>) -> bool {
    matches!(host, Some("localhost" | "127.0.0.1" | "::1"))
}

#[cfg(test)]
mod tests {
    use super::{enrollment_endpoint, validate_controller_url, validate_proxy_url};

    #[test]
    fn replacement_requires_explicit_consent_only_for_a_running_worker() {
        assert!(super::require_runtime_replacement(false, false, "fixture").is_ok());
        assert!(super::require_runtime_replacement(true, true, "fixture").is_ok());
        let error = super::require_runtime_replacement(true, false, "fixture").unwrap_err();
        assert!(error.contains("terminates its managed processes"));
        assert!(error.contains("--replace-running"));
        assert!(error.contains("new Device Code"));
    }

    #[test]
    fn enrollment_endpoint_preserves_base_path() {
        assert_eq!(
            enrollment_endpoint("https://example.test/base")
                .unwrap()
                .as_str(),
            "https://example.test/base/reverse/v1/enroll"
        );
    }

    #[test]
    fn rejects_public_plain_http() {
        assert!(validate_controller_url("http://example.test").is_err());
        assert!(validate_controller_url("http://127.0.0.1:17890").is_ok());
    }

    #[test]
    fn reverse_proxy_url_accepts_only_supported_anonymous_proxy_schemes() {
        assert!(validate_proxy_url("http://127.0.0.1:8080").is_ok());
        assert!(validate_proxy_url("socks5://127.0.0.1:1080").is_ok());
        assert!(validate_proxy_url("socks5h://proxy.example:1080").is_ok());
        assert!(validate_proxy_url("https://proxy.example:8443").is_err());
        assert!(validate_proxy_url("socks5://user:secret@127.0.0.1:1080").is_err());
        assert!(validate_proxy_url("http://proxy.example").is_ok());
    }
}
