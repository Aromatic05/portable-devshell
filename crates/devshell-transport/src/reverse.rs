mod bridge;
mod direct;
pub mod proxy;
mod sse;
pub mod state;
mod websocket;

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use ureq::Agent;
use url::Url;

use devshell_worker_core::log::append_log;
use devshell_worker_core::instance::storage::InstancePaths;
use devshell_worker_core::instance::storage::ensure_file_mode;
use devshell_worker_core::instance::{InstanceLock, InstanceName, WorkerReverseConfig, read_config};
use bridge::ReverseBridge;
use direct::{DirectUpgradePolicy, build_pinned_tls_config};
use websocket::{
    DirectUpgradeChannel, MigrationCommitOutcome, MigrationController, PromotedDirectWss,
    PromotedMigratedWss, PromotedSession, WssTarget,
};

const WSS_FAILURES_BEFORE_SSE: u32 = 3;
const MAX_RECONNECT_BACKOFF: Duration = Duration::from_secs(30);
const DIRECT_FALLBACK_DELAY: Duration = Duration::from_millis(200);
const SSE_RETRY_AFTER: Duration = Duration::from_secs(5);
const SSE_READ_TIMEOUT: Duration = Duration::from_secs(45);
const UPGRADE_READY_TIMEOUT: Duration = Duration::from_secs(135);

#[derive(Clone)]
pub struct ReverseConnector {
    instance: InstanceName,
    paths: InstancePaths,
    config: WorkerReverseConfig,
    bridge: Arc<ReverseBridge>,
    transport_endpoint: PathBuf,
    router: Arc<dyn devshell_worker_core::rpc::RpcDispatcher>,
    generation_state: Arc<Mutex<u64>>,
    direct_policy: Arc<Mutex<DirectUpgradePolicy>>,
    reconnect_requested: Arc<AtomicBool>,
}

impl ReverseConnector {
    pub fn new(
        instance: InstanceName,
        paths: InstancePaths,
        config: WorkerReverseConfig,
        transport_endpoint: PathBuf,
        router: Arc<dyn devshell_worker_core::rpc::RpcDispatcher>,
        reconnect_requested: Arc<AtomicBool>,
    ) -> Self {
        let initial_generation = config.generation;
        Self {
            instance,
            paths,
            config,
            bridge: Arc::new(ReverseBridge::new(
                transport_endpoint.clone(),
                Arc::clone(&router),
            )),
            transport_endpoint,
            router,
            generation_state: Arc::new(Mutex::new(initial_generation)),
            direct_policy: Arc::new(Mutex::new(DirectUpgradePolicy::default())),
            reconnect_requested,
        }
    }

    fn new_bridge(&self) -> Arc<ReverseBridge> {
        Arc::new(ReverseBridge::new(
            self.transport_endpoint.clone(),
            Arc::clone(&self.router),
        ))
    }

    pub fn spawn(self) -> thread::JoinHandle<()> {
        thread::spawn(move || self.run())
    }

    fn run(mut self) {
        let mut client_setup = self.build_controller_http_client();
        let mut wss_failures = 0_u32;
        let mut backoff = Duration::from_secs(1);
        let mut pending_direct: Option<PromotedDirectWss> = None;
        let mut pending_migrated: Option<PromotedMigratedWss> = None;
        let mut migration_controller = MigrationController::new();
        self.spawn_migration_receipt_delivery();

        while !self.bridge.is_stopping() {
            self.flush_pending_migration_ack();
            if let Some(mut migrated) = pending_migrated.take() {
                if !migration_controller.is_authorized(&migrated.migration_id) {
                    let _ = append_log(
                        &self.paths,
                        &format!(
                            "reverse endpoint migration discarded (cancelled or superseded) id={}",
                            migrated.migration_id
                        ),
                    );
                    migrated.bridge.close();
                    let _ = migrated.socket.close(None);
                    continue;
                }
                // Server-arbitrated commit boundary: confirm with old Control's
                // serialized migration store that this migration was not cancelled
                // or superseded before committing locally.
                let commit_outcome =
                    self.commit_migration_on_control(&migrated.migration_id);
                if commit_outcome == MigrationCommitOutcome::Rejected {
                    let _ = append_log(
                        &self.paths,
                        &format!(
                            "reverse endpoint migration rejected at server commit boundary id={}",
                            migrated.migration_id
                        ),
                    );
                    migration_controller.mark_committed(&migrated.migration_id);
                    migrated.bridge.close();
                    let _ = migrated.socket.close(None);
                    continue;
                }
                if let Err(error) = self.persist_migrated_controller(
                    &migrated.controller_url,
                    migrated.spki_sha256.as_deref(),
                    &migrated.migration_id,
                ) {
                    let _ = append_log(
                        &self.paths,
                        &format!(
                            "reverse endpoint migration config persist failed id={}: {error}",
                            migrated.migration_id
                        ),
                    );
                    self.post_migration_ack(
                        &migrated.migration_id,
                        false,
                        Some(&error),
                    );
                    migrated.bridge.close();
                    let _ = migrated.socket.close(None);
                    continue;
                }
                migration_controller.mark_committed(&migrated.migration_id);
                self.config.controller_url = migrated.controller_url;
                self.config.spki_sha256 = migrated.spki_sha256;
                client_setup = self.build_controller_http_client();
                let endpoint = state::sanitize_endpoint(&self.config.controller_url);
                let _ = state::write_connection_details(
                    &self.paths,
                    migrated.generation,
                    "connected",
                    Some("wss"),
                    Some("relay"),
                    None,
                    Some(&endpoint),
                    None,
                    None,
                );
                let _ = append_log(
                    &self.paths,
                    &format!(
                        "reverse endpoint migration active url={} generation={}",
                        endpoint, migrated.generation
                    ),
                );
                let (upgrade_tx, upgrade_rx) = mpsc::channel::<PromotedDirectWss>();
                let upgrade_in_flight = Arc::new(AtomicBool::new(false));
                let migrated_result = self.run_wss_session(
                    Arc::clone(&migrated.bridge),
                    migrated.socket,
                    migrated.protocol,
                    migrated.generation,
                    false,
                    true,
                    migrated.sent_through,
                    Some(DirectUpgradeChannel {
                        tx: upgrade_tx,
                        rx: &upgrade_rx,
                        in_flight: Arc::clone(&upgrade_in_flight),
                    }),
                    &mut migration_controller,
                );
                migrated.bridge.close();
                match migrated_result {
                    Ok(Some(PromotedSession::Direct(promoted))) => {
                        pending_direct = Some(promoted);
                        wss_failures = 0;
                        backoff = Duration::from_secs(1);
                        continue;
                    }
                    Ok(Some(PromotedSession::Migrated(next_migrated))) => {
                        pending_migrated = Some(next_migrated);
                        wss_failures = 0;
                        backoff = Duration::from_secs(1);
                        continue;
                    }
                    Ok(None) => {
                        if let Some(next_migrated) =
                            migration_controller.wait_for_promoted(&self.bridge)
                        {
                            pending_migrated = Some(next_migrated);
                            wss_failures = 0;
                            backoff = Duration::from_secs(1);
                            continue;
                        }
                        if !self.wait_for_reconnect() {
                            return;
                        }
                        continue;
                    }
                    Err(error) => {
                        if let Some(next_migrated) =
                            migration_controller.wait_for_promoted(&self.bridge)
                        {
                            pending_migrated = Some(next_migrated);
                            wss_failures = 0;
                            backoff = Duration::from_secs(1);
                            continue;
                        }
                        if let Some(promoted) =
                            recv_promoted(&upgrade_rx, &upgrade_in_flight, &self.bridge)
                        {
                            pending_direct = Some(promoted);
                            wss_failures = 0;
                            backoff = Duration::from_secs(1);
                            continue;
                        }
                        let _ = append_log(
                            &self.paths,
                            &format!("reverse migrated wss ended ({error}); reconnecting"),
                        );
                        let _ =
                            state::write(&self.paths, "reconnecting", Some("wss"), Some(&error));
                        wss_failures = 0;
                        backoff = Duration::from_secs(1);
                        continue;
                    }
                }
            }
            if let Some(mut promoted) = pending_direct.take() {
                let direct_started = promoted.connected_at;
                let direct_url = promoted.url.clone();
                let direct_endpoint = state::sanitize_endpoint(&promoted.url);
                let _ = state::write_connection_snapshot(
                    &self.paths,
                    promoted.generation,
                    "connected",
                    Some("wss"),
                    Some("direct"),
                    Some(&promoted.scope),
                    Some(&direct_endpoint),
                    Some(promoted.rtt.as_millis().min(u64::MAX as u128) as u64),
                    None,
                    Some(promoted.probe_summary.clone()),
                );
                if promoted.accepts_diag
                    && let Ok(payload) = serde_json::to_string(&promoted.probe_summary)
                {
                    let _ = self.send_wss_with_bridge(
                        &promoted.bridge,
                        &mut promoted.socket,
                        tungstenite::Message::Text(format!("DSR2:diag:{payload}").into()),
                    );
                }
                let _ = append_log(
                    &self.paths,
                    &format!(
                        "reverse direct upgrade ready url={} scope={} rtt={}ms generation={}",
                        promoted.url,
                        promoted.scope,
                        promoted.rtt.as_millis(),
                        promoted.generation,
                    ),
                );
                let direct_result = self.run_wss_session(
                    Arc::clone(&promoted.bridge),
                    promoted.socket,
                    promoted.protocol,
                    promoted.generation,
                    true,
                    true,
                    promoted.sent_through,
                    None,
                    &mut migration_controller,
                );
                promoted.bridge.close();
                match direct_result {
                    Ok(Some(PromotedSession::Migrated(migrated))) => {
                        pending_migrated = Some(migrated);
                        wss_failures = 0;
                        backoff = Duration::from_secs(1);
                        continue;
                    }
                    Ok(_) => {
                        if let Some(migrated) =
                            migration_controller.wait_for_promoted(&self.bridge)
                        {
                            pending_migrated = Some(migrated);
                            wss_failures = 0;
                            backoff = Duration::from_secs(1);
                            continue;
                        }
                        if !self.wait_for_reconnect() {
                            return;
                        }
                        continue;
                    }
                    Err(error) => {
                        if let Some(migrated) =
                            migration_controller.wait_for_promoted(&self.bridge)
                        {
                            pending_migrated = Some(migrated);
                            wss_failures = 0;
                            backoff = Duration::from_secs(1);
                            continue;
                        }
                        let lifetime = direct_started.elapsed();
                        if let Ok(mut policy) = self.direct_policy.lock() {
                            policy.record_direct_disconnect(&direct_url, lifetime, Instant::now());
                        }
                        let _ = append_log(
                            &self.paths,
                            &format!(
                                "reverse direct wss ended after {}ms ({error}); falling back to relay",
                                lifetime.as_millis()
                            ),
                        );
                        let _ =
                            state::write(&self.paths, "reconnecting", Some("wss"), Some(&error));
                        wss_failures = 0;
                        backoff = Duration::from_secs(1);
                        if !self.bridge.is_stopping() {
                            thread::sleep(DIRECT_FALLBACK_DELAY);
                        }
                        continue;
                    }
                }
            }

            let attempt_started = Instant::now();
            let generation = match self.next_generation() {
                Ok(generation) => generation,
                Err(error) => {
                    let _ = append_log(
                        &self.paths,
                        &format!("reverse generation persistence failed: {error}"),
                    );
                    let _ = state::write(&self.paths, "reconnecting", None, Some(&error));
                    thread::sleep(backoff);
                    backoff = (backoff * 2).min(MAX_RECONNECT_BACKOFF);
                    continue;
                }
            };
            let client = match &client_setup {
                Ok(client) => client,
                Err(error) => {
                    let _ = append_log(
                        &self.paths,
                        &format!("reverse connector client setup failed: {error}"),
                    );
                    // Initialization failures own a fresh generation too. Keep
                    // the connector alive so each explicit start can observe a
                    // new failure instead of waiting forever on an old one.
                    let _ = state::write_connection(
                        &self.paths,
                        generation,
                        "failed",
                        None,
                        Some(error),
                    );
                    if !self.wait_for_reconnect() {
                        return;
                    }
                    // Only a failed initialization reloads configuration on an
                    // explicit retry, allowing the user to repair it in place.
                    client_setup = read_config(&self.paths, &self.instance).and_then(|config| {
                        let mut reverse = config.reverse.ok_or("Reverse configuration removed")?;
                        reverse.generation = self.config.generation;
                        self.config = reverse;
                        self.build_controller_http_client()
                    });
                    continue;
                }
            };
            // Invalidate the previous Ready before attempting a new physical connection.
            let _ = state::write(&self.paths, "connecting", None, None);
            let (upgrade_tx, upgrade_rx) = mpsc::channel::<PromotedDirectWss>();
            let upgrade_in_flight = Arc::new(AtomicBool::new(false));
            let (transport, established, result) = if wss_failures < WSS_FAILURES_BEFORE_SSE {
                match self.connect_wss_with_bridge(
                    &self.bridge,
                    generation,
                    WssTarget::Controller {
                        controller_url: &self.config.controller_url,
                        spki_sha256: self.config.spki_sha256.as_deref(),
                    },
                ) {
                    Ok((socket, protocol)) => (
                        "wss",
                        true,
                        self.run_wss_session(
                            Arc::clone(&self.bridge),
                            socket,
                            protocol,
                            generation,
                            false,
                            false,
                            0,
                            Some(DirectUpgradeChannel {
                                tx: upgrade_tx,
                                rx: &upgrade_rx,
                                in_flight: Arc::clone(&upgrade_in_flight),
                            }),
                            &mut migration_controller,
                        ),
                    ),
                    Err(error) => ("wss", false, Err(error)),
                }
            } else {
                (
                    "sse",
                    false,
                    self.run_sse(
                        client,
                        generation,
                        DirectUpgradeChannel {
                            tx: upgrade_tx,
                            rx: &upgrade_rx,
                            in_flight: Arc::clone(&upgrade_in_flight),
                        },
                        &mut migration_controller,
                    )
                )
            };

            if let Ok(Some(promoted)) = result {
                match promoted {
                    PromotedSession::Direct(direct) => pending_direct = Some(direct),
                    PromotedSession::Migrated(migrated) => pending_migrated = Some(migrated),
                }
                wss_failures = 0;
                backoff = Duration::from_secs(1);
                continue;
            }
            if let Some(promoted) =
                recv_promoted(&upgrade_rx, &upgrade_in_flight, &self.bridge)
            {
                pending_direct = Some(promoted);
                wss_failures = 0;
                backoff = Duration::from_secs(1);
                continue;
            }
            if let Some(migrated) =
                migration_controller.wait_for_promoted(&self.bridge)
            {
                pending_migrated = Some(migrated);
                wss_failures = 0;
                backoff = Duration::from_secs(1);
                continue;
            }

            match result {
                // Keep a terminal Control failure visible until an explicit
                // reconnect. The daemon stays usable and can recover without
                // stopping its tools or launching another connector thread.
                Ok(_) => {
                    if !self.wait_for_reconnect() {
                        return;
                    }
                    continue;
                }
                Err(error) => {
                    let _ = append_log(
                        &self.paths,
                        &format!("reverse {transport} connection ended: {error}"),
                    );
                    let _ =
                        state::write(&self.paths, "reconnecting", Some(transport), Some(&error));
                    if transport == "wss" {
                        if !established
                            || attempt_started.elapsed() < Duration::from_secs(5)
                            || error.contains(websocket::HEARTBEAT_TIMEOUT_ERROR)
                            || error == "reverse Ready timed out"
                        {
                            wss_failures = wss_failures.saturating_add(1);
                        } else {
                            wss_failures = 0;
                        }
                    } else if transport == "sse" {
                        wss_failures = 0;
                    }
                }
            }

            if self.bridge.is_stopping() {
                break;
            }
            thread::sleep(if wss_failures >= WSS_FAILURES_BEFORE_SSE {
                SSE_RETRY_AFTER
            } else {
                backoff
            });
            backoff = (backoff * 2).min(MAX_RECONNECT_BACKOFF);
        }
    }

    fn build_controller_http_client(&self) -> Result<Agent, String> {
        build_http_client(
            self.config.proxy_url.as_deref(),
            self.config.spki_sha256.as_deref(),
        )
    }

    fn wait_for_reconnect(&self) -> bool {
        while !self.bridge.is_stopping()
            && !self
                .reconnect_requested
                .load(std::sync::atomic::Ordering::SeqCst)
        {
            thread::sleep(Duration::from_millis(200));
        }
        !self.bridge.is_stopping()
    }

    /// Control progress belongs to this physical connection, never to a
    /// generation read later from disk. Failed admission waits for an explicit
    /// start to request another attempt without stopping the daemon.
    fn accept_control_state(
        &self,
        generation: u64,
        transport: &str,
        data: &str,
    ) -> Result<bool, String> {
        #[derive(serde::Deserialize)]
        struct ControlState {
            state: String,
            message: Option<String>,
        }
        let signal: ControlState = serde_json::from_str(data)
            .map_err(|error| format!("invalid reverse Control state: {error}"))?;
        if !matches!(signal.state.as_str(), "upgrading" | "failed") {
            return Err("unknown reverse Control state".to_string());
        }
        state::write_connection(
            &self.paths,
            generation,
            &signal.state,
            Some(transport),
            signal.message.as_deref(),
        )?;
        Ok(signal.state == "failed")
    }

    fn next_generation(&mut self) -> Result<u64, String> {
        let generation = self.allocate_generation()?;
        self.config.generation = generation;
        Ok(generation)
    }

    fn allocate_generation(&self) -> Result<u64, String> {
        let mut current_guard = self
            .generation_state
            .lock()
            .map_err(|_| "reverse generation lock poisoned".to_string())?;
        // Serialize generation changes with reconnect requests and the helper's
        // PID/generation check, including its stop/spawn/rollback interval.
        let _lock = InstanceLock::acquire(&self.paths)?;
        self.reconnect_requested
            .store(false, std::sync::atomic::Ordering::SeqCst);
        let generation_file = self.paths.state_dir.join("reverse-generation");
        let persisted = match fs::read_to_string(&generation_file) {
            Ok(value) => value.trim().parse::<u64>().map_err(|error| {
                format!(
                    "invalid reverse generation file {}: {error}",
                    generation_file.display()
                )
            })?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => 0,
            Err(error) => {
                return Err(format!(
                    "failed to read {}: {error}",
                    generation_file.display()
                ));
            }
        };
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
            .min(u64::MAX as u128) as u64;
        let previous = (*current_guard).max(persisted);
        if previous == u64::MAX {
            return Err("reverse generation exhausted".to_string());
        }
        let generation = next_generation_value(*current_guard, persisted, now);
        let temporary = generation_file.with_extension("tmp");
        let mut file = OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(&temporary)
            .map_err(|error| format!("failed to open {}: {error}", temporary.display()))?;
        writeln!(file, "{generation}")
            .map_err(|error| format!("failed to write {}: {error}", temporary.display()))?;
        file.sync_all()
            .map_err(|error| format!("failed to sync {}: {error}", temporary.display()))?;
        fs::rename(&temporary, &generation_file)
            .map_err(|error| format!("failed to replace {}: {error}", generation_file.display()))?;
        ensure_file_mode(&generation_file, 0o600)?;
        *current_guard = generation;
        Ok(generation)
    }
}

fn recv_promoted<T>(
    rx: &mpsc::Receiver<T>,
    in_flight: &AtomicBool,
    bridge: &ReverseBridge,
) -> Option<T> {
    if let Ok(promoted) = rx.try_recv() {
        return Some(promoted);
    }
    // Control closes the superseded Relay connection right before sending
    // DSR2:ready on the promoted Direct or Migrated channel. Wait briefly while
    // an in-flight candidate completes its handshake instead of dropping it.
    let deadline = Instant::now() + Duration::from_secs(22);
    while in_flight.load(std::sync::atomic::Ordering::SeqCst)
        && !bridge.is_stopping()
        && Instant::now() < deadline
    {
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(promoted) => return Some(promoted),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    rx.try_recv().ok()
}

fn build_http_client(proxy_url: Option<&str>, spki_sha256: Option<&str>) -> Result<Agent, String> {
    let mut builder = Agent::config_builder()
        .tls_config(proxy::default_tls_config())
        .timeout_connect(Some(Duration::from_secs(15)))
        .timeout_recv_response(Some(SSE_READ_TIMEOUT))
        .timeout_recv_body(Some(SSE_READ_TIMEOUT))
        .http_status_as_error(false);
    if let Some(pin) = spki_sha256 {
        // A pin authorizes only the configured entrance, not a redirect target
        // or an HTTPS proxy inherited from the environment. Explicit Reverse
        // proxies are applied below and support only HTTP CONNECT and SOCKS.
        let pinned_tls = build_pinned_tls_config(pin)?;
        builder = builder
            .https_only(true)
            .max_redirects(0)
            .proxy(None);
        let config = proxy::apply_http_client_proxy(builder, proxy_url)?.build();
        return Ok(proxy::build_pinned_agent(config, pinned_tls));
    }
    let config = proxy::apply_http_client_proxy(builder, proxy_url)?.build();
    Ok(config.into())
}

pub(crate) fn next_generation_value(configured: u64, persisted: u64, now: u64) -> u64 {
    configured.max(persisted).saturating_add(1).max(now)
}

pub(crate) fn reverse_endpoint(
    base: &str,
    endpoint_path: &str,
    websocket: bool,
) -> Result<Url, String> {
    let mut url = Url::parse(base).map_err(|error| format!("invalid controller URL: {error}"))?;
    let base_path = url.path().trim_end_matches('/');
    let endpoint = endpoint_path.trim_start_matches('/');
    url.set_path(&format!("{base_path}/{endpoint}"));
    url.set_query(None);
    url.set_fragment(None);
    if websocket {
        let scheme = match url.scheme() {
            "https" => "wss",
            "http" => "ws",
            "wss" => "wss",
            "ws" => "ws",
            other => return Err(format!("unsupported controller URL scheme: {other}")),
        };
        url.set_scheme(scheme)
            .map_err(|_| "failed to set websocket URL scheme".to_string())?;
    }
    Ok(url)
}


#[cfg(test)]
pub(crate) mod tests {
    use std::sync::Arc;
    use devshell_worker_core::rpc::{
        RpcDispatcher, RpcPermit,
        error::RpcError,
        request::{RpcOwner, RpcRequest},
        response::RpcResponse,
    };

    struct NoopRpcDispatcher;

    impl RpcDispatcher for NoopRpcDispatcher {
        fn is_control_method(&self, _method: &str) -> bool { false }
        fn is_cancellable_control_method(&self, _method: &str) -> bool { false }
        fn acquire_tool_permit(&self, _request: &RpcRequest) -> Result<RpcPermit, RpcError> {
            Ok(Box::new(()))
        }
        fn dispatch_tool(&self, request: RpcRequest, _permit: RpcPermit) -> RpcResponse {
            RpcResponse::success(request.id, serde_json::json!({}))
        }
        fn acquire_control_permit(&self, _request: &RpcRequest) -> Result<RpcPermit, RpcError> {
            Ok(Box::new(()))
        }
        fn dispatch_cancellable_control(&self, request: RpcRequest, _permit: RpcPermit) -> RpcResponse {
            RpcResponse::success(request.id, serde_json::json!({}))
        }
        fn dispatch_control(&self, request: RpcRequest) -> RpcResponse {
            RpcResponse::success(request.id, serde_json::json!({}))
        }
        fn cancel_request(&self, _id: &str, _owner: Option<&RpcOwner>) -> Result<bool, RpcError> {
            Ok(false)
        }
        fn shutdown_requested(&self) -> bool { false }
        fn register_notification_waker(&self, _waker: Arc<dyn Fn() + Send + Sync>) -> Box<dyn Send + Sync> {
            Box::new(())
        }
        fn try_pop_notification(&self) -> Result<Option<serde_json::Value>, String> {
            Ok(None)
        }
    }

    pub(crate) fn test_router() -> Arc<dyn RpcDispatcher> {
        Arc::new(NoopRpcDispatcher)
    }
}
