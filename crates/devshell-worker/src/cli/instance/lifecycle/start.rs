use serde::Serialize;

use crate::capability::rpc::bridge::send_request_with_timeout;
use crate::capability::rpc::codec::PROTOCOL_VERSION;
use crate::capability::rpc::request::RpcRequest;
use crate::cli::InstanceArgs;
use crate::cli::instance::observe::status::local_hostname;
use crate::daemon::process;
use crate::daemon::process::DaemonState;
use crate::daemon::process::lifecycle::{readiness, shutdown};
use crate::host::lifecycle::service::supervisor;
use crate::instance::storage::InstancePaths;
use crate::instance::storage::ensure_dir;
use crate::instance::{InstanceLock, InstanceName, build_config, read_config, write_config};
use crate::transport::endpoint::channel::EndpointPaths;
use crate::transport::reverse::state::{self, ReverseConnectionState};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StartResponse {
    ok: bool,
    instance: String,
    host: String,
    mode: &'static str,
    enrolled: bool,
    started: bool,
    pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reverse: Option<ReverseConnectionState>,
}

pub fn run(args: InstanceArgs) -> Result<String, String> {
    let instance = InstanceName::parse(&args.instance)?;
    let instance_paths = InstancePaths::resolve(&instance)?;
    let socket_paths = EndpointPaths::resolve(&instance)?;

    ensure_dir(&instance_paths.instance_root, 0o700)?;
    ensure_dir(&instance_paths.logs_dir, 0o700)?;
    ensure_dir(&instance_paths.artifacts_dir, 0o700)?;
    ensure_dir(&instance_paths.state_dir, 0o700)?;
    ensure_dir(&socket_paths.instance_runtime_dir, 0o700)?;

    let _lock = InstanceLock::acquire(&instance_paths)?;
    let reverse = instance_paths.config_file.exists()
        && read_config(&instance_paths, &instance)?.reverse.is_some();
    let mut previous_generation = state::generation(&instance_paths);
    let started = match process::daemon_state(&instance_paths, &socket_paths) {
        DaemonState::Running if running_daemon_matches_current_worker(&socket_paths)? => false,
        DaemonState::Running => {
            crate::cli::instance::lifecycle::stop::stop_running_daemon(
                &instance_paths,
                &socket_paths,
            )?;
            start_daemon(&instance, &instance_paths, &socket_paths)?;
            true
        }
        DaemonState::Stale => {
            shutdown::stop_stale_daemon(
                &instance_paths,
                &socket_paths,
                std::time::Duration::from_secs(5),
            )?;
            start_daemon(&instance, &instance_paths, &socket_paths)?;
            true
        }
        DaemonState::Stopped => {
            start_daemon(&instance, &instance_paths, &socket_paths)?;
            true
        }
    };

    let status = send_request_with_timeout(
        &socket_paths.socket_file,
        &RpcRequest::request("status-1", "worker.status", serde_json::json!({})),
        std::time::Duration::from_secs(5),
    )?;
    if !status.ok {
        return Err(status
            .error
            .map(|error| error.message)
            .unwrap_or_else(|| "worker status request failed".to_string()));
    }

    let pid = process::read_pid(&instance_paths);
    // Reconnect and generation allocation take this lock too. The request
    // returns a baseline serialized with generation allocation, so an older
    // Ready cannot satisfy it even if a natural reconnect raced with start.
    drop(_lock);
    if reverse && !started {
        let request = send_request_with_timeout(
            &socket_paths.socket_file,
            &RpcRequest::request(
                "reconnect-1",
                "worker.reconnect",
                serde_json::json!({"expectedPid": pid}),
            ),
            std::time::Duration::from_secs(5),
        )?;
        match request
            .result
            .as_ref()
            .and_then(|value| value.get("generation"))
            .and_then(serde_json::Value::as_u64)
        {
            Some(generation) if request.ok => previous_generation = generation,
            _ if request
                .error
                .as_ref()
                .is_some_and(|error| error.code == "rpc.methodNotFound") =>
            {
                return Err("running Worker does not support worker.reconnect; cannot prove fresh Reverse Ready; daemon preserved; explicitly upgrade it before retrying".to_string());
            }
            _ => {
                let reason = request.error.map(|error| error.message).unwrap_or_else(|| {
                    "Worker reconnect did not provide a generation baseline".to_string()
                });
                return Err(format!(
                    "{reason}; cannot prove fresh Reverse Ready; daemon preserved"
                ));
            }
        }
    }
    // Upgrade restart and daemon replacement also acquire this lock. Never
    // hold it while waiting for the Control-side final Ready handshake.
    if reverse {
        eprintln!("Waiting for Reverse Worker {instance} to become Ready...");
        wait_for_reverse_ready(
            instance.as_str(),
            &instance_paths,
            &socket_paths,
            previous_generation,
            started,
        )?;
    }

    serde_json::to_string_pretty(&StartResponse {
        ok: true,
        instance: instance.as_str().to_string(),
        host: local_hostname(),
        mode: if reverse { "reverse" } else { "local" },
        enrolled: reverse,
        started,
        pid: process::read_pid(&instance_paths),
        reverse: if reverse {
            state::read(&instance_paths)
        } else {
            None
        },
    })
    .map_err(|error| error.to_string())
}

fn running_daemon_matches_current_worker(socket_paths: &EndpointPaths) -> Result<bool, String> {
    let current_sha256 = process::current_worker_sha256();
    let status = send_request_with_timeout(
        &socket_paths.socket_file,
        &RpcRequest::request("status-identity", "worker.status", serde_json::json!({})),
        std::time::Duration::from_secs(5),
    )?;
    if !status.ok {
        return Err(status
            .error
            .map(|error| error.message)
            .unwrap_or_else(|| "worker status identity request failed".to_string()));
    }
    let running_sha256 = status
        .result
        .as_ref()
        .and_then(|result| result.get("workerSha256"))
        .and_then(serde_json::Value::as_str);
    let running_version = status
        .result
        .as_ref()
        .and_then(|result| result.get("workerVersion"))
        .and_then(serde_json::Value::as_str);
    if let (Some(running), Some(current)) = (running_sha256, current_sha256.as_deref()) {
        if running == current {
            return Ok(true);
        }
        if running_version == Some(env!("CARGO_PKG_VERSION")) {
            return Err("running Worker has the same version but a different build; daemon preserved; use an explicit upgrade to replace it".to_string());
        }
    }
    if let Some(running_version) = running_version {
        let running = semver::Version::parse(running_version)
            .map_err(|_| "cannot determine running Worker version; daemon preserved".to_string())?;
        let current =
            semver::Version::parse(env!("CARGO_PKG_VERSION")).map_err(|error| error.to_string())?;
        if running > current {
            return Err(format!(
                "running Worker {running} is newer than this CLI {current}; daemon preserved"
            ));
        }
    }
    let protocol = status
        .result
        .as_ref()
        .and_then(|value| value.get("protocolVersion"))
        .and_then(serde_json::Value::as_str);
    if protocol == Some(PROTOCOL_VERSION)
        && (running_version.is_none() || running_version == Some(env!("CARGO_PKG_VERSION")))
    {
        // Missing content identity is not evidence of a different binary.
        // Reuse a protocol-compatible daemon unless its version proves that
        // this CLI start requests a version change.
        return Ok(true);
    }
    if protocol.is_none()
        || running_version.is_none()
        || running_version == Some(env!("CARGO_PKG_VERSION"))
    {
        return Err(
            "cannot establish compatibility of running Worker; daemon preserved".to_string(),
        );
    }
    eprintln!(
        "Running Worker version differs from this CLI; restarting with {}.",
        env!("CARGO_PKG_VERSION")
    );
    Ok(false)
}

pub(crate) fn start_daemon(
    instance: &InstanceName,
    instance_paths: &InstancePaths,
    socket_paths: &EndpointPaths,
) -> Result<(), String> {
    if !instance_paths.config_file.exists() {
        let config = build_config(instance)?;
        write_config(instance_paths, &config)?;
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
    let executable = std::env::current_exe().map_err(|error| error.to_string())?;
    start_daemon_executable(
        instance,
        instance_paths,
        socket_paths,
        &runtime,
        &executable,
    )
}

pub(crate) fn start_daemon_executable(
    instance: &InstanceName,
    instance_paths: &InstancePaths,
    socket_paths: &EndpointPaths,
    runtime: &process::WorkerRuntimeContext,
    executable: &std::path::Path,
) -> Result<(), String> {
    supervisor::clear_stopped_by_user(instance_paths);
    let mut daemon = process::spawn_executable(instance, instance_paths, runtime, executable)?;
    let readiness_timeout = std::env::var("DEVSHELL_WORKER_TEST_READY_TIMEOUT_MS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .map(std::time::Duration::from_millis)
        .unwrap_or_else(|| std::time::Duration::from_secs(5));
    if let Err(error) = readiness::wait_until_ready(socket_paths, readiness_timeout) {
        let cleanup = shutdown::terminate_spawned_daemon(
            &mut daemon,
            instance_paths,
            socket_paths,
            std::time::Duration::from_secs(5),
        );
        if let Err(cleanup_error) = cleanup {
            return Err(format!("{error}; cleanup failed: {cleanup_error}"));
        }
        return Err(error);
    }
    Ok(())
}

const DEFAULT_DIRECT_ANNOUNCE_WAIT: std::time::Duration = std::time::Duration::from_millis(1_500);
const DEFAULT_DIRECT_PROBE_SETTLE_WAIT: std::time::Duration = std::time::Duration::from_secs(8);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct DirectSettleBudget {
    announce_wait: std::time::Duration,
    probe_wait: std::time::Duration,
}

impl DirectSettleBudget {
    fn from_env() -> Self {
        match std::env::var("DEVSHELL_WORKER_TEST_DIRECT_SETTLE_MS")
            .ok()
            .and_then(|value| value.parse::<u64>().ok())
        {
            Some(ms) => {
                let capped = std::time::Duration::from_millis(ms);
                Self {
                    announce_wait: capped.min(DEFAULT_DIRECT_ANNOUNCE_WAIT),
                    probe_wait: capped,
                }
            }
            None => Self {
                announce_wait: DEFAULT_DIRECT_ANNOUNCE_WAIT,
                probe_wait: DEFAULT_DIRECT_PROBE_SETTLE_WAIT,
            },
        }
    }
}

#[derive(Default)]
struct RelaySettleTracker {
    relay_generation: Option<u64>,
    relay_connected_at: Option<std::time::Instant>,
    probe_observed: bool,
}

impl RelaySettleTracker {
    fn evaluate(
        &mut self,
        connection: &ReverseConnectionState,
        previous_generation: u64,
        now: std::time::Instant,
        budget: DirectSettleBudget,
    ) -> bool {
        if connection.generation <= previous_generation || connection.state != "connected" {
            return false;
        }
        if connection.link_mode.as_deref() != Some("relay") {
            return true;
        }
        let probe_outcome = connection
            .last_probe
            .as_ref()
            .map(|probe| probe.outcome.as_str());
        if let Some(outcome) = probe_outcome {
            if outcome != "probing" {
                return true;
            }
            self.probe_observed = true;
        }
        let connected_at = *self.relay_connected_at.get_or_insert(now);
        self.relay_generation.get_or_insert(connection.generation);
        let wait = if self.probe_observed {
            budget.probe_wait
        } else {
            budget.announce_wait
        };
        now.saturating_duration_since(connected_at) >= wait
    }

    fn deadline_reached(&self, now: std::time::Instant, budget: DirectSettleBudget) -> bool {
        let Some(connected_at) = self.relay_connected_at else {
            return false;
        };
        let wait = if self.probe_observed {
            budget.probe_wait
        } else {
            budget.announce_wait
        };
        now.saturating_duration_since(connected_at) >= wait
    }
}

fn format_reverse_progress(instance: &str, connection: &ReverseConnectionState) -> String {
    let transport_label = connection
        .transport
        .as_deref()
        .map(|transport| format!(" via {transport}"))
        .unwrap_or_default();
    let error_label = connection
        .last_error
        .as_deref()
        .map(|error| format!(" ({error})"))
        .unwrap_or_default();
    let link_label = connection
        .link_mode
        .as_deref()
        .map(|mode| {
            let scope = connection
                .endpoint_scope
                .as_deref()
                .map(|scope| format!(" ({scope})"))
                .unwrap_or_default();
            let endpoint = connection
                .endpoint
                .as_deref()
                .map(|endpoint| format!(" {endpoint}"))
                .unwrap_or_default();
            let rtt = connection
                .rtt_ms
                .map(|rtt| format!(" {rtt}ms"))
                .unwrap_or_default();
            format!(" · {mode}{scope}{endpoint}{rtt}")
        })
        .unwrap_or_default();
    let probe_label = if connection.state == "connected"
        && connection.link_mode.as_deref() == Some("relay")
    {
        match connection
            .last_probe
            .as_ref()
            .map(|probe| probe.outcome.as_str())
        {
            Some("probing") => " (probing direct endpoints...)".to_string(),
            Some(outcome) if outcome != "upgraded" => format!(" (direct probe: {outcome})"),
            _ => String::new(),
        }
    } else {
        String::new()
    };
    format!(
        "Reverse Worker {instance}: {}{transport_label}{link_label}{probe_label}{error_label}",
        connection.state
    )
}

fn wait_for_reverse_ready(
    instance: &str,
    paths: &InstancePaths,
    sockets: &EndpointPaths,
    previous_generation: u64,
    started: bool,
) -> Result<(), String> {
    // Bound only an observed Control upgrade, including a stalled helper.
    // Ordinary offline reconnects may wait indefinitely and remain interruptible.
    let settle_budget = DirectSettleBudget::from_env();
    let mut settle = RelaySettleTracker::default();
    let mut upgrade_deadline: Option<std::time::Instant> = None;
    let mut last_reported = None;
    loop {
        let now = std::time::Instant::now();
        // The lifecycle lock also covers replacement and rollback. Observe only
        // completed lifecycle operations, never their temporary stopped state.
        if let Some(_lock) = InstanceLock::try_acquire(paths)? {
            if process::daemon_state(paths, sockets) != DaemonState::Running {
                return Err("Worker stopped before Reverse Ready".to_string());
            }
            let current_pid = process::read_pid(paths).unwrap_or(0);
            let current_generation = state::generation(paths);
            let connection = state::read(paths).filter(|connection| {
                if connection.pid != current_pid {
                    return false;
                }
                if let Some(relay_gen) = settle.relay_generation {
                    // Direct candidate dialing allocates a higher generation in
                    // `reverse-generation` before replacing `reverse-connection.json`.
                    connection.generation >= relay_gen
                } else {
                    connection.generation == current_generation
                        && (started || connection.generation > previous_generation)
                }
            });
            if let Some(connection) = connection {
                let fingerprint = (
                    connection.state.clone(),
                    connection.transport.clone(),
                    connection.link_mode.clone(),
                    connection.endpoint_scope.clone(),
                    connection.endpoint.clone(),
                    connection.last_error.clone(),
                    connection
                        .last_probe
                        .as_ref()
                        .map(|probe| probe.outcome.clone()),
                );
                if last_reported.as_ref() != Some(&fingerprint) {
                    eprintln!("{}", format_reverse_progress(instance, &connection));
                    last_reported = Some(fingerprint);
                }
                if connection.state == "failed" {
                    return Err(connection
                        .last_error
                        .unwrap_or_else(|| "Reverse connector failed".to_string()));
                }
                if settle.evaluate(&connection, previous_generation, now, settle_budget) {
                    return Ok(());
                }
                if connection.state == "upgrading" && upgrade_deadline.is_none() {
                    // Once an upgrade is observed, later reconnecting states
                    // must not turn the bounded upgrade wait into an infinite
                    // ordinary-offline wait.
                    upgrade_deadline =
                        Some(now + std::time::Duration::from_secs(300));
                }
            } else if settle.deadline_reached(now, settle_budget) {
                return Ok(());
            }
        }
        if upgrade_deadline.is_some_and(|deadline| std::time::Instant::now() >= deadline) {
            return Err("timed out waiting for Reverse Ready after Control reported upgrading; daemon preserved; inspect Worker logs".to_string());
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transport::reverse::state::DirectProbeSummary;
    use std::time::{Duration, Instant};

    fn state_fixture(
        generation: u64,
        state: &str,
        link_mode: Option<&str>,
        probe_outcome: Option<&str>,
    ) -> ReverseConnectionState {
        ReverseConnectionState {
            state: state.to_string(),
            generation,
            pid: 42,
            transport: Some("wss".to_string()),
            link_mode: link_mode.map(ToString::to_string),
            endpoint_scope: (link_mode == Some("direct")).then(|| "lan".to_string()),
            endpoint: Some("192.168.50.200:17890".to_string()),
            rtt_ms: Some(3),
            last_error: None,
            last_probe: probe_outcome.map(|outcome| DirectProbeSummary {
                outcome: outcome.to_string(),
                reason: None,
                relay_rtt_ms: Some(30),
                winner_endpoint: None,
                winner_rtt_ms: None,
                candidates: Vec::new(),
                updated_at_ms: 1,
            }),
            updated_at_ms: 1,
        }
    }

    #[test]
    fn relay_waits_for_direct_probe_then_completes_immediately_on_direct_upgrade() {
        let budget = DirectSettleBudget {
            announce_wait: Duration::from_millis(1_500),
            probe_wait: Duration::from_secs(8),
        };
        let t0 = Instant::now();
        let mut tracker = RelaySettleTracker::default();

        // Initial relay connection waits for announcement window.
        let relay = state_fixture(10, "connected", Some("relay"), None);
        assert!(!tracker.evaluate(&relay, 0, t0, budget));
        assert_eq!(tracker.relay_generation, Some(10));

        // Probe starts before announce timeout -> extends wait to probe_wait.
        let probing = state_fixture(10, "connected", Some("relay"), Some("probing"));
        assert!(!tracker.evaluate(&probing, 0, t0 + Duration::from_millis(500), budget));
        assert!(tracker.probe_observed);
        assert!(!tracker.evaluate(&probing, 0, t0 + Duration::from_secs(3), budget));

        // Direct promotion completes immediately.
        let direct = state_fixture(11, "connected", Some("direct"), Some("upgraded"));
        assert!(tracker.evaluate(&direct, 0, t0 + Duration::from_secs(4), budget));
    }

    #[test]
    fn relay_completes_immediately_when_probe_finishes_without_direct_winner() {
        let budget = DirectSettleBudget {
            announce_wait: Duration::from_millis(1_500),
            probe_wait: Duration::from_secs(8),
        };
        let t0 = Instant::now();
        let mut tracker = RelaySettleTracker::default();

        let probing = state_fixture(10, "connected", Some("relay"), Some("probing"));
        assert!(!tracker.evaluate(&probing, 0, t0, budget));

        let no_winner = state_fixture(10, "connected", Some("relay"), Some("no_winner"));
        assert!(tracker.evaluate(&no_winner, 0, t0 + Duration::from_millis(900), budget));
    }

    #[test]
    fn relay_without_direct_announcement_exits_after_announce_wait() {
        let budget = DirectSettleBudget {
            announce_wait: Duration::from_millis(1_500),
            probe_wait: Duration::from_secs(8),
        };
        let t0 = Instant::now();
        let mut tracker = RelaySettleTracker::default();

        let relay = state_fixture(10, "connected", Some("relay"), None);
        assert!(!tracker.evaluate(&relay, 0, t0, budget));
        assert!(!tracker.evaluate(&relay, 0, t0 + Duration::from_millis(1_400), budget));
        assert!(tracker.evaluate(&relay, 0, t0 + Duration::from_millis(1_500), budget));
    }

    #[test]
    fn progress_formatting_includes_probe_and_direct_details() {
        let probing = state_fixture(10, "connected", Some("relay"), Some("probing"));
        assert!(
            format_reverse_progress("chrome-windows", &probing)
                .contains("relay 192.168.50.200:17890 3ms (probing direct endpoints...)")
        );

        let direct = state_fixture(11, "connected", Some("direct"), Some("upgraded"));
        assert_eq!(
            format_reverse_progress("chrome-windows", &direct),
            "Reverse Worker chrome-windows: connected via wss · direct (lan) 192.168.50.200:17890 3ms"
        );
    }
}
