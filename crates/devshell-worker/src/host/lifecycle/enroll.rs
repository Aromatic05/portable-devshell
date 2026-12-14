use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use ureq::Agent;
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

mod attempt;

#[derive(Clone, Debug)]
pub struct EnrollOptions {
    pub controller: String,
    pub device_code: Option<String>,
    pub invite_code: Option<String>,
    pub instance: Option<String>,
    pub proxy_url: Option<String>,
    pub replace_running: bool,
    pub no_service: bool,
    pub enroll_only: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EnrollmentRequest<'a> {
    arch: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    attempt_id: Option<&'a str>,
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

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct EnrollmentResponse {
    #[serde(default)]
    commit_token: Option<String>,
    #[serde(default)]
    resumable: bool,
    controller_url: String,
    device_token: String,
    instance: String,
}

#[derive(Deserialize)]
struct CommitResponse {
    committed: bool,
    instance: String,
}

#[derive(Deserialize)]
struct AbortResponse {
    aborted: bool,
    #[serde(default)]
    committed: bool,
    instance: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum InviteOutcome {
    Committed,
    Aborted,
    Unknown,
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
    transport_connected: bool,
    control_ready: bool,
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

    if options.enroll_only && invite_code.is_some() {
        return Err("--enroll-only requires a Device Code; Invite enrollment must start the Worker".to_string());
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
    let endpoint = enrollment_endpoint(&options.controller)?;
    let mut attempt = invite_code
        .map(|invite| {
            attempt::Attempt::open(
                endpoint.as_str(),
                invite,
                requested_instance.as_ref().map(InstanceName::as_str),
            )
        })
        .transpose()?;
    // Hold the instance lock across code redemption when --instance is known
    // so another process cannot race to start the same Worker in between.
    let mut held_lock: Option<(InstanceName, InstanceLock)> = None;
    if let Some(ref preflight_instance) = requested_instance
        && attempt
            .as_ref()
            .and_then(|entry| entry.response())
            .is_none()
    {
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
        if invite_code.is_some() && (running || preflight_paths.config_file.exists()) {
            return Err(format!(
                "Worker {preflight_instance} already has a local identity. Use the existing Worker or choose another --instance. The original enrollment attempt was preserved."
            ));
        }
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
    let client = Agent::config_builder()
        .tls_config(crate::transport::reverse::proxy::default_tls_config())
        .timeout_connect(Some(Duration::from_secs(15)))
        .timeout_global(Some(Duration::from_secs(30)))
        .http_status_as_error(false);
    let client: Agent = apply_http_client_proxy(client, options.proxy_url.as_deref())?
        .build()
        .into();
    let hostname = local_hostname();
    let enrollment = if let Some(saved) = attempt
        .as_ref()
        .and_then(|entry| entry.response())
        .filter(|saved| !saved.resumable)
    {
        saved.clone()
    } else {
        let mut renewed = false;
        loop {
            let mut response = client
            .post(endpoint.as_str())
            .send_json(&EnrollmentRequest {
                arch: std::env::consts::ARCH,
                attempt_id: attempt.as_ref().map(|entry| entry.id()),
                device_code,
                hostname: Some(hostname.as_str()),
                instance: requested_instance.as_ref().map(InstanceName::as_str),
                invite_code,
                os: std::env::consts::OS,
                two_phase: invite_code.is_some(),
                worker_version: env!("CARGO_PKG_VERSION"),
            })
            .map_err(|error| if attempt.is_some() { format!("failed to enroll worker: {error}. The original enrollment attempt was preserved; retry the same enroll command.") } else { format!("failed to enroll worker: {error}") })?;
            let status = response.status();
            if !status.is_success() {
                let body = response.body_mut().read_to_string().unwrap_or_default();
                if !renewed
                    && invite_error_code(&body).as_deref() == Some("reverse.inviteAttemptRetired")
                    && let Some(entry) = attempt.as_mut()
                {
                    drop(held_lock.take());
                    if let Some(saved) = entry.response() {
                        let instance = InstanceName::parse(&saved.instance)?;
                        let paths = InstancePaths::resolve(&instance)?;
                        if paths.instance_root.exists() {
                            let _lock = InstanceLock::acquire(&paths)?;
                            let sockets =
                                crate::transport::endpoint::channel::EndpointPaths::resolve(
                                    &instance,
                                )?;
                            if paths.config_file.exists()
                                || process::daemon_state(&paths, &sockets) != DaemonState::Stopped
                            {
                                return Err(format!(
                                    "The original Control Instance {instance} has been retired, but a local identity or runtime remains. Retire it explicitly before enrolling again."
                                ));
                            }
                        }
                    }
                    entry.renew()?;
                    renewed = true;
                    continue;
                }
                if invite_error_code(&body).as_deref() == Some("reverse.inviteAttemptAborted")
                    && let Some(entry) = attempt.as_ref()
                {
                    drop(held_lock.take());
                    if let Some(saved) = entry.response() {
                        rollback_invite_runtime(saved)?;
                    }
                    entry.clear()?;
                    return Err(format!(
                        "Enrollment attempt cancelled or expired: {body}. Retry the same enroll command to begin a new attempt if the Invite is still valid."
                    ));
                }
                return Err(format!(
                    "worker enrollment rejected ({status}): {body}. Retry the original enrollment if the error is temporary; generate a new code only if the current code is no longer valid."
                ));
            }
            let enrollment = response
                .body_mut()
                .read_json::<EnrollmentResponse>()
                .map_err(|error| format!("invalid enrollment response: {error}"))?;
            validate_controller_url(&enrollment.controller_url)?;
            if let Some(entry) = attempt.as_mut() {
                if let Some(previous) = entry.response() {
                    if previous.instance != enrollment.instance
                        || previous.device_token != enrollment.device_token
                        || previous.commit_token != enrollment.commit_token
                    {
                        return Err("Control returned a different identity for the original enrollment attempt; preserved the previous record.".to_string());
                    }
                }
                entry.remember(&enrollment)?;
            }
            break enrollment;
        }
    };
    validate_controller_url(&enrollment.controller_url)?;
    if let Some(entry) = attempt.as_ref() {
        // A persisted response only represents a provisional identity. New
        // Controls revalidate it on replay before we touch the local runtime.
        if requested_instance
            .as_ref()
            .is_some_and(|name| name.as_str() != enrollment.instance)
        {
            return Err("Control returned an unexpected Instance name; original enrollment attempt preserved.".to_string());
        }
        let (instance, paths, started) = match invite_runtime(
            &options,
            &enrollment,
            &installed_binary,
            held_lock.take(),
        ) {
            Ok(runtime) => runtime,
            Err(error) => {
                return Err(format!(
                    "Could not prepare the local runtime for {}: {error}. Enrollment attempt preserved; retry the same enroll command after fixing the local problem.",
                    enrollment.instance
                ));
            }
        };
        match commit_invite(&client, &options.controller, &enrollment)? {
            InviteOutcome::Committed => {}
            InviteOutcome::Aborted => {
                rollback_invite_runtime(&enrollment)?;
                entry.clear()?;
                return Err("Control confirmed enrollment cancellation. Retry the same enroll command if the Invite is still valid.".to_string());
            }
            InviteOutcome::Unknown => unreachable!(),
        }
        return finish_enrollment(&options, &installed_binary, instance, paths, started);
    }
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
        Ok((
            instance,
            paths,
            socket_paths,
            previous_running,
            previous_config,
        ))
    })();
    let (instance, paths, socket_paths, previous_running, previous_config) = match prepared {
        Ok(tuple) => tuple,
        Err(error) => {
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
            spki_sha256: None,
            device_token: enrollment.device_token.clone(),
            generation: 0,
            proxy_url: options.proxy_url.clone(),
            pending_migration_receipts: Vec::new(),
        });
        write_config(&paths, &config)?;
        credentials_saved = true;
        drop(_lock);
        if !options.enroll_only {
            eprintln!("[4/5] Starting worker daemon...");
            start_installed_worker(&installed_binary, &instance)?;
        }
        Ok(())
    })();
    if let Err(error) = switched {
        if credentials_saved && previous_config.is_none() && !previous_running {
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
    finish_enrollment(&options, &installed_binary, instance, paths, !options.enroll_only)
}

fn invite_error_code(body: &str) -> Option<String> {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()?
        .get("error")?
        .get("code")?
        .as_str()
        .map(str::to_string)
}

fn invite_runtime(
    options: &EnrollOptions,
    enrollment: &EnrollmentResponse,
    installed_binary: &std::path::Path,
    held_lock: Option<(InstanceName, InstanceLock)>,
) -> Result<(InstanceName, InstancePaths, bool), String> {
    let instance = InstanceName::parse(&enrollment.instance)?;
    let paths = InstancePaths::resolve(&instance)?;
    let sockets = crate::transport::endpoint::channel::EndpointPaths::resolve(&instance)?;
    ensure_dir(&paths.instance_root, 0o700)?;
    ensure_dir(&paths.logs_dir, 0o700)?;
    ensure_dir(&paths.artifacts_dir, 0o700)?;
    ensure_dir(&paths.state_dir, 0o700)?;
    let lock = match held_lock {
        Some((name, lock)) if name == instance => lock,
        _ => InstanceLock::acquire(&paths)?,
    };
    let running = process::daemon_state(&paths, &sockets);
    let previous = if paths.config_file.exists() {
        Some(read_config(&paths, &instance)?)
    } else {
        None
    };
    let same_identity = previous
        .as_ref()
        .and_then(|config| config.reverse.as_ref())
        .is_some_and(|reverse| reverse.device_token == enrollment.device_token);
    if (previous.is_some() && !same_identity)
        || (previous.is_none() && running != DaemonState::Stopped)
    {
        return Err(format!(
            "Worker {instance} already has a different local identity or runtime. Choose another --instance; an Invite does not replace an existing Worker."
        ));
    }
    if same_identity && running == DaemonState::Running {
        return Ok((instance, paths, false));
    }
    if running != DaemonState::Stopped {
        return Err(format!(
            "Worker {instance} has a stale runtime. Stop it before retrying the original enrollment."
        ));
    }
    eprintln!("[3/5] Saving device credentials and preparing local runtime for {instance}...");
    if !same_identity {
        let mut config = build_config(&instance)?;
        config.reverse = Some(WorkerReverseConfig {
            controller_url: enrollment.controller_url.clone(),
            spki_sha256: None,
            device_token: enrollment.device_token.clone(),
            generation: 0,
            proxy_url: options.proxy_url.clone(),
            pending_migration_receipts: Vec::new(),
        });
        write_config(&paths, &config)?;
    }
    eprintln!("[4/5] Starting worker daemon...");
    super::install::start_installed_worker_locked(
        installed_binary,
        &instance,
        &paths,
        &sockets,
        &lock,
    )?;
    Ok((instance, paths, true))
}

/// Only a server-confirmed cancellation permits deleting the provisional local
/// identity. Fence this cleanup by the actual persisted token under the same
/// lifecycle lock used by start/stop; never retire another Worker by name.
fn rollback_invite_runtime(enrollment: &EnrollmentResponse) -> Result<(), String> {
    let instance = InstanceName::parse(&enrollment.instance)?;
    let paths = InstancePaths::resolve(&instance)?;
    if !paths.state_dir.exists() {
        return Ok(());
    }
    let sockets = crate::transport::endpoint::channel::EndpointPaths::resolve(&instance)?;
    let _lock = InstanceLock::acquire(&paths)?;
    if !paths.config_file.exists() {
        return Ok(());
    }
    let config = read_config(&paths, &instance)?;
    if !config
        .reverse
        .as_ref()
        .is_some_and(|reverse| reverse.device_token == enrollment.device_token)
    {
        return Ok(());
    }
    super::service::supervisor::mark_stopped_by_user(&paths);
    match process::daemon_state(&paths, &sockets) {
        DaemonState::Running => {
            crate::cli::instance::lifecycle::stop::stop_running_daemon(&paths, &sockets)?;
        }
        DaemonState::Stale => {
            crate::daemon::process::lifecycle::shutdown::stop_stale_daemon(
                &paths,
                &sockets,
                Duration::from_secs(5),
            )?;
        }
        DaemonState::Stopped => {}
    }
    process::clear_runtime_files(&paths, &sockets)?;
    std::fs::remove_file(&paths.config_file)
        .map_err(|e| format!("failed to remove aborted enrollment config: {e}"))?;
    Ok(())
}

fn abort_invite(
    client: &Agent,
    controller: &str,
    enrollment: &EnrollmentResponse,
) -> InviteOutcome {
    if let Some(token) = enrollment.commit_token.as_deref()
        && let Ok(url) = reverse_enroll_phase_endpoint(controller, "enroll-abort")
        && let Ok(mut response) = client
            .post(url.as_str())
            .send_json(&serde_json::json!({ "commitToken": token }))
        && response.status().is_success()
        && let Ok(result) = response.body_mut().read_json::<AbortResponse>()
    {
        if result.committed
            && !result.aborted
            && result.instance.as_deref() == Some(enrollment.instance.as_str())
        {
            return InviteOutcome::Committed;
        }
        if result.aborted && !result.committed {
            return InviteOutcome::Aborted;
        }
    }
    InviteOutcome::Unknown
}

fn commit_invite(
    client: &Agent,
    controller: &str,
    enrollment: &EnrollmentResponse,
) -> Result<InviteOutcome, String> {
    let Some(token) = enrollment.commit_token.as_deref() else {
        // Compatibility with a Control which completes enrollment in one request.
        return Ok(InviteOutcome::Committed);
    };
    let url = reverse_enroll_phase_endpoint(controller, "enroll-commit")?;
    let mut last_error = String::from("Control did not confirm enrollment commit");
    for delay_ms in [0_u64, 300, 1_000] {
        if delay_ms > 0 {
            thread::sleep(Duration::from_millis(delay_ms));
        }
        match client
            .post(url.as_str())
            .send_json(&serde_json::json!({ "commitToken": token }))
        {
            Ok(mut response) if response.status().is_success() => {
                if let Ok(result) = response.body_mut().read_json::<CommitResponse>()
                    && result.committed
                    && result.instance == enrollment.instance
                {
                    return Ok(InviteOutcome::Committed);
                }
            }
            Ok(mut response) => {
                let status = response.status();
                let body = response.body_mut().read_to_string().unwrap_or_default();
                last_error = format!("Control rejected enrollment commit ({status}): {body}");
                if invite_error_code(&body).as_deref() == Some("reverse.inviteAttemptAborted") {
                    return Ok(InviteOutcome::Aborted);
                }
                if status.is_client_error() && !enrollment.resumable {
                    // Old Controls do not return the explicit aborted result.
                    // Only a confirmed abort/commit may resolve a rejected commit.
                    match abort_invite(client, controller, enrollment) {
                        InviteOutcome::Unknown => break,
                        outcome => return Ok(outcome),
                    }
                }
            }
            Err(error) => last_error = format!("failed to commit invite enrollment: {error}"),
        }
    }
    Err(format!(
        "{last_error}. Enrollment result is uncertain; the original attempt and its credentials were preserved. Retry the same enroll command."
    ))
}

fn finish_enrollment(
    options: &EnrollOptions,
    installed_binary: &std::path::Path,
    instance: InstanceName,
    paths: InstancePaths,
    started: bool,
) -> Result<String, String> {
    let service_status = if options.no_service || options.enroll_only {
        None
    } else {
        let status = if options.invite_code.is_some() {
            service::status_if_installed(&instance)
                .unwrap_or_else(|| service::install_for_enroll(&instance, installed_binary))
        } else {
            service::install_for_enroll(&instance, installed_binary)
        };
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
    if !options.enroll_only {
        eprintln!("[5/5] Checking Reverse connection (the worker will keep retrying)...");
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    let connection = loop {
        if options.enroll_only {
            break None;
        }
        let current = state::read(&paths).filter(|connection| {
            connection.pid == process::read_pid(&paths).unwrap_or(0)
                && connection.generation == state::generation(&paths)
        });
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
    let sockets = crate::transport::endpoint::channel::EndpointPaths::resolve(&instance)?;
    let daemon_running = process::daemon_state(&paths, &sockets) == DaemonState::Running;
    let connected = daemon_running
        && connection
            .as_ref()
            .is_some_and(|status| status.state == "connected");
    let transport_connected = daemon_running
        && connection.as_ref().is_some_and(|status| {
            status.transport.is_some()
                && matches!(
                    status.state.as_str(),
                    "connecting" | "upgrading" | "connected"
                )
        });
    let connection_state = if daemon_running {
        connection.map_or_else(|| "connecting".to_string(), |status| status.state)
    } else {
        "stopped".to_string()
    };
    let next_step = if connected {
        None
    } else if transport_connected {
        Some(format!(
            "Transport established; waiting for Control Ready. Inspect: devshell-worker status --instance {instance}"
        ))
    } else if daemon_running {
        Some(format!(
            "Background reconnect is active; do not enroll again. Inspect: devshell-worker status --instance {instance}"
        ))
    } else if options.enroll_only {
        Some("Start the enrolled Worker from its runtime manager.".to_string())
    } else {
        Some(format!(
            "Worker is enrolled but the daemon is not running. Resume with: devshell-worker start --instance {instance}"
        ))
    };
    if connected {
        eprintln!("Reverse transport connected and Control Ready.");
    } else if transport_connected {
        eprintln!(
            "Reverse transport established; Control is not Ready yet ({connection_state}). Do not enroll again."
        );
    } else if daemon_running {
        eprintln!(
            "Worker installed and running, but Reverse is {connection_state}. Background reconnect is active; do not enroll again. Inspect: devshell-worker logs --instance {instance}"
        );
    } else if options.enroll_only {
        eprintln!("Worker enrolled; runtime manager will start it.");
    } else {
        eprintln!(
            "Worker enrolled, but daemon stopped. Resume with: devshell-worker start --instance {instance}"
        );
    }
    serde_json::to_string_pretty(&EnrollResult {
        instance: instance.as_str().to_string(),
        installed_binary: protocol_path(&installed_binary),
        ok: connected || options.enroll_only,
        installed: true,
        enrolled: true,
        daemon_running,
        started,
        connected,
        transport_connected,
        control_ready: connected,
        connection_state,
        stage: if connected {
            "control_ready"
        } else if transport_connected {
            "transport_connected"
        } else if daemon_running {
            "daemon_running"
        } else {
            "enrolled"
        },
        retrying: daemon_running && !connected,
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
