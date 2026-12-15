use std::collections::HashSet;
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use tungstenite::http::header::AUTHORIZATION;
use rustls::{ClientConnection, StreamOwned};
use rustls_pki_types::ServerName;
use serde::{Deserialize, Serialize};
use tungstenite::client::IntoClientRequest;
use tungstenite::http::HeaderValue;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Error as WebSocketError, Message, WebSocket, client, client_tls};
use url::Url;

use crate::daemon::log::append_log;

use super::bridge::ReverseBridge;
use super::direct::{
    DirectEndpointsAnnouncement, DirectUpgradePolicy, build_pinned_tls_config, probe_candidates,
};
use super::state::DirectProbeSummary;
use super::{ReverseConnector, proxy, reverse_endpoint};

const WSS_ATTEMPT_TIMEOUT: Duration = Duration::from_secs(15);
const WSS_WRITE_TIMEOUT: Duration = Duration::from_secs(15);
const DIRECT_CANDIDATE_READY_TIMEOUT: Duration = Duration::from_secs(20);
const INITIAL_IMMEDIATE_UPGRADE_WINDOW: Duration = Duration::from_secs(15);
const IDLE_QUIET_WINDOW: Duration = Duration::from_millis(1500);
const IDLE_WAIT_MAX: Duration = Duration::from_secs(15);
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);
const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(15);
pub(super) const HEARTBEAT_TIMEOUT_ERROR: &str = "reverse websocket heartbeat timed out";

#[derive(Clone, Copy)]
pub(super) enum WssProtocol {
    V1,
    V2,
    V3,
    V4,
}

impl WssProtocol {
    fn acknowledged(&self) -> bool {
        matches!(self, Self::V2 | Self::V3 | Self::V4)
    }

    fn supports_state(&self) -> bool {
        matches!(self, Self::V3 | Self::V4)
    }

    fn supports_control(&self) -> bool {
        matches!(self, Self::V4)
    }
}

pub(super) enum WssTarget<'a> {
    Direct {
        scope: &'a str,
        spki_sha256: &'a str,
        url: &'a str,
    },
    Controller {
        controller_url: &'a str,
        spki_sha256: Option<&'a str>,
    },
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::transport::reverse) struct MigrateDirective {
    controller_url: String,
    migration_id: String,
    #[serde(default)]
    spki_sha256: Option<String>,
    #[allow(dead_code)]
    version: u32,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MigrateCancelDirective {
    migration_id: String,
    #[allow(dead_code)]
    version: u32,
}

pub(super) struct PromotedMigratedWss {
    pub(super) bridge: Arc<ReverseBridge>,
    pub(super) controller_url: String,
    pub(super) generation: u64,
    pub(super) migration_id: String,
    pub(super) spki_sha256: Option<String>,
    pub(super) protocol: WssProtocol,
    pub(super) sent_through: u64,
    pub(super) socket: WebSocket<MaybeTlsStream<TcpStream>>,
}

pub(super) enum PromotedSession {
    Direct(PromotedDirectWss),
    Migrated(PromotedMigratedWss),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::transport::reverse) enum MigrationCommitOutcome {
    Committed,
    Rejected,
    Unreachable,
}

pub(super) struct PromotedDirectWss {
    pub(super) accepts_diag: bool,
    pub(super) bridge: Arc<ReverseBridge>,
    pub(super) connected_at: Instant,
    pub(super) generation: u64,
    pub(super) probe_summary: DirectProbeSummary,
    pub(super) protocol: WssProtocol,
    pub(super) rtt: Duration,
    pub(super) scope: String,
    pub(super) sent_through: u64,
    pub(super) socket: WebSocket<MaybeTlsStream<TcpStream>>,
    pub(super) url: String,
}

pub(super) struct DirectUpgradeChannel<'a> {
    pub(super) tx: mpsc::Sender<PromotedDirectWss>,
    pub(super) rx: &'a mpsc::Receiver<PromotedDirectWss>,
    pub(super) in_flight: Arc<AtomicBool>,
}

/// Connector-owned single-flight migration controller shared across WSS and SSE
/// sessions. Owns the receiver for the lifetime of ReverseConnector::run() so
/// migrated connections are never orphaned across old-session teardown, and
/// defers config persistence + ACK commit to the main loop.
pub(in crate::transport::reverse) struct MigrationController {
    tx: mpsc::Sender<PromotedMigratedWss>,
    rx: mpsc::Receiver<PromotedMigratedWss>,
    in_flight: Arc<AtomicBool>,
    running_id: Option<String>,
    active_target_id: Option<String>,
    active_cancel: Option<Arc<AtomicBool>>,
    pending: Option<MigrateDirective>,
    cancelled_ids: HashSet<String>,
}

impl MigrationController {
    pub(in crate::transport::reverse) fn new() -> Self {
        let (tx, rx) = mpsc::channel();
        Self {
            tx,
            rx,
            in_flight: Arc::new(AtomicBool::new(false)),
            running_id: None,
            active_target_id: None,
            active_cancel: None,
            pending: None,
            cancelled_ids: HashSet::new(),
        }
    }

    pub(in crate::transport::reverse) fn is_authorized(&self, migration_id: &str) -> bool {
        self.active_target_id.as_deref() == Some(migration_id)
            && !self.cancelled_ids.contains(migration_id)
    }

    pub(in crate::transport::reverse) fn mark_committed(&mut self, migration_id: &str) {
        if self.active_target_id.as_deref() == Some(migration_id) {
            self.active_target_id = None;
        }
        if self.running_id.as_deref() == Some(migration_id) {
            self.running_id = None;
            self.active_cancel = None;
        }
    }

    pub(in crate::transport::reverse) fn try_take_promoted(&self) -> Option<PromotedMigratedWss> {
        self.rx.try_recv().ok()
    }

    pub(in crate::transport::reverse) fn wait_for_promoted(
        &self,
        bridge: &ReverseBridge,
    ) -> Option<PromotedMigratedWss> {
        if let Ok(migrated) = self.rx.try_recv() {
            return Some(migrated);
        }
        // Bound by WSS_ATTEMPT_TIMEOUT (15s) + DIRECT_CANDIDATE_READY_TIMEOUT (20s) + margin.
        let deadline = Instant::now() + WSS_ATTEMPT_TIMEOUT + DIRECT_CANDIDATE_READY_TIMEOUT + Duration::from_secs(5);
        while self.in_flight.load(Ordering::SeqCst)
            && !bridge.is_stopping()
            && Instant::now() < deadline
        {
            match self.rx.recv_timeout(Duration::from_millis(50)) {
                Ok(migrated) => return Some(migrated),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
        self.rx.try_recv().ok()
    }

    /// Handles `migrate` and `migrateCancel` control frames. Returns true if consumed.
    pub(in crate::transport::reverse) fn handle_control_frame(
        &mut self,
        connector: &ReverseConnector,
        data: &str,
    ) -> bool {
        if let Some(cancel) = parse_migrate_cancel_control(data) {
            if self.cancelled_ids.len() >= 64 {
                self.cancelled_ids.clear();
            }
            self.cancelled_ids.insert(cancel.migration_id.clone());
            if self.active_target_id.as_deref() == Some(cancel.migration_id.as_str()) {
                self.active_target_id = None;
            }
            if self.running_id.as_deref() == Some(cancel.migration_id.as_str())
                && let Some(flag) = self.active_cancel.as_ref()
            {
                flag.store(true, Ordering::SeqCst);
            }
            if self
                .pending
                .as_ref()
                .is_some_and(|pending| pending.migration_id == cancel.migration_id)
            {
                self.pending = None;
            }
            let _ = append_log(
                &connector.paths,
                &format!("reverse endpoint migration cancelled id={}", cancel.migration_id),
            );
            return true;
        }
        if let Some(directive) = parse_migrate_control(data) {
            if self.cancelled_ids.contains(&directive.migration_id) {
                return true;
            }
            // Supersede any previously active or running migration so cancelling
            // the newer directive can never resurrect an older in-flight migration.
            if let Some(prev_target) = self.active_target_id.take()
                && prev_target != directive.migration_id
            {
                if self.cancelled_ids.len() >= 64 {
                    self.cancelled_ids.clear();
                }
                self.cancelled_ids.insert(prev_target);
            }
            if let Some(prev_running) = self.running_id.as_deref()
                && prev_running != directive.migration_id
            {
                self.cancelled_ids.insert(prev_running.to_string());
                if let Some(flag) = self.active_cancel.as_ref() {
                    flag.store(true, Ordering::SeqCst);
                }
            }
            self.active_target_id = Some(directive.migration_id.clone());
            self.pending = Some(directive);
            self.tick(connector);
            return true;
        }
        false
    }

    pub(in crate::transport::reverse) fn tick(&mut self, connector: &ReverseConnector) {
        if self.in_flight.load(Ordering::SeqCst) {
            return;
        }
        self.running_id = None;
        self.active_cancel = None;
        let Some(directive) = self.pending.take() else {
            return;
        };
        if !self.is_authorized(&directive.migration_id) {
            return;
        }
        let cancel_flag = Arc::new(AtomicBool::new(false));
        self.running_id = Some(directive.migration_id.clone());
        self.active_cancel = Some(Arc::clone(&cancel_flag));
        connector.spawn_endpoint_migration(
            directive,
            self.tx.clone(),
            Arc::clone(&self.in_flight),
            cancel_flag,
        );
    }
}

/// Unified single-flight controller for Direct candidate lifecycle, cancellation,
/// and diagnostic reporting shared by both WSS and SSE relay sessions.
pub(in crate::transport::reverse) struct DirectUpgradeController<'a> {
    upgrade: DirectUpgradeChannel<'a>,
    diag_tx: mpsc::Sender<DirectProbeSummary>,
    diag_rx: mpsc::Receiver<DirectProbeSummary>,
    active_cancel: Option<Arc<AtomicBool>>,
    cached: Option<(DirectEndpointsAnnouncement, Instant)>,
    pending_announcement: Option<(DirectEndpointsAnnouncement, bool)>,
    deferred_for_cooldown: bool,
    rtt_reeval_needed: Arc<AtomicBool>,
    accepts_diag: bool,
    is_sse: bool,
    relay_generation: u64,
}

impl<'a> DirectUpgradeController<'a> {
    pub(in crate::transport::reverse) fn new(
        upgrade: DirectUpgradeChannel<'a>,
        is_sse: bool,
        relay_generation: u64,
    ) -> Self {
        let (diag_tx, diag_rx) = mpsc::channel();
        Self {
            upgrade,
            diag_tx,
            diag_rx,
            active_cancel: None,
            cached: None,
            pending_announcement: None,
            deferred_for_cooldown: false,
            rtt_reeval_needed: Arc::new(AtomicBool::new(false)),
            accepts_diag: false,
            is_sse,
            relay_generation,
        }
    }

    pub(in crate::transport::reverse) fn accepts_diag(&self) -> bool {
        self.accepts_diag
    }

    pub(in crate::transport::reverse) fn try_take_promoted(&mut self) -> Option<PromotedDirectWss> {
        let promoted = self.upgrade.rx.try_recv().ok()?;
        self.active_cancel = None;
        self.pending_announcement = None;
        Some(promoted)
    }

    pub(in crate::transport::reverse) fn drain_diagnostics(
        &mut self,
        paths: &crate::instance::storage::InstancePaths,
        generation: u64,
        mut on_summary: impl FnMut(&DirectProbeSummary),
    ) {
        while let Ok(summary) = self.diag_rx.try_recv() {
            if let Err(error) =
                super::state::update_probe_summary_for_generation(paths, generation, summary.clone())
            {
                let _ = append_log(
                    paths,
                    &format!("reverse probe state persistence skipped: {error}"),
                );
            }
            on_summary(&summary);
        }
    }

    pub(in crate::transport::reverse) fn handle_control_frame(
        &mut self,
        connector: &ReverseConnector,
        data: &str,
        relay_rtt: Option<Duration>,
        session_started: Instant,
        relay_bridge: &Arc<ReverseBridge>,
    ) {
        let Some(announcement) = parse_endpoints_control(data) else {
            return;
        };
        self.accepts_diag = announcement.accepts_diag;
        let new_sig = candidate_signature(&announcement);
        let previous_sig = self.cached.as_ref().map(|(prev, _)| candidate_signature(prev));
        let candidates_changed = previous_sig.as_ref() != Some(&new_sig);
        let new_urls: Vec<String> = announcement
            .candidates
            .iter()
            .map(|candidate| candidate.url.clone())
            .collect();

        if announcement.candidates.is_empty() {
            if let Some(cancel) = self.active_cancel.as_ref() {
                cancel.store(true, Ordering::SeqCst);
            }
            self.cached = None;
            self.pending_announcement = None;
            self.deferred_for_cooldown = false;
            let _ = self.diag_tx.send(DirectProbeSummary {
                outcome: "skipped".to_string(),
                reason: Some("direct candidates cleared by Control".to_string()),
                relay_rtt_ms: relay_rtt.map(|d| d.as_millis().min(u64::MAX as u128) as u64),
                winner_endpoint: None,
                winner_rtt_ms: None,
                candidates: Vec::new(),
                updated_at_ms: super::state::now_ms(),
            });
            return;
        }

        self.cached = Some((announcement.clone(), Instant::now()));
        self.rtt_reeval_needed.store(false, Ordering::SeqCst);
        if candidates_changed {
            // Cancel the previous attempt without losing its handle; the new
            // announcement stays queued until single-flight releases cleanly.
            if let Some(cancel) = self.active_cancel.as_ref() {
                cancel.store(true, Ordering::SeqCst);
            }
            if let Ok(mut policy) = connector.direct_policy.lock() {
                policy.clear_blacklist_for(&new_urls);
            }
            self.pending_announcement = Some((announcement, true));
            self.try_launch_pending(connector, relay_rtt, session_started, relay_bridge);
        } else if !self.upgrade.in_flight.load(Ordering::SeqCst) {
            self.pending_announcement = Some((announcement, false));
            self.try_launch_pending(connector, relay_rtt, session_started, relay_bridge);
        }
    }

    pub(in crate::transport::reverse) fn tick(
        &mut self,
        connector: &ReverseConnector,
        relay_rtt: Option<Duration>,
        session_started: Instant,
        relay_bridge: &Arc<ReverseBridge>,
    ) {
        if self.upgrade.in_flight.load(Ordering::SeqCst) {
            return;
        }
        if self.pending_announcement.is_some() {
            self.try_launch_pending(connector, relay_rtt, session_started, relay_bridge);
            return;
        }
        let Some((ref announcement, received_at)) = self.cached else {
            return;
        };
        let fresh = announcement.ttl_sec > 0
            && received_at.elapsed() < Duration::from_secs(announcement.ttl_sec);
        if !fresh {
            return;
        }
        let retry_cooldown = self.deferred_for_cooldown
            && connector
                .direct_policy
                .lock()
                .is_ok_and(|policy| !policy.in_cooldown(Instant::now()));
        let retry_rtt = !self.is_sse
            && relay_rtt.is_some()
            && self.rtt_reeval_needed.swap(false, Ordering::SeqCst);
        if retry_cooldown || retry_rtt {
            self.deferred_for_cooldown = false;
            self.pending_announcement = Some((announcement.clone(), retry_rtt));
            self.try_launch_pending(connector, relay_rtt, session_started, relay_bridge);
        }
    }

    fn try_launch_pending(
        &mut self,
        connector: &ReverseConnector,
        relay_rtt: Option<Duration>,
        session_started: Instant,
        relay_bridge: &Arc<ReverseBridge>,
    ) {
        if self.upgrade.in_flight.load(Ordering::SeqCst) {
            return;
        }
        let Some((announcement, bypass_cooldown)) = self.pending_announcement.take() else {
            return;
        };
        let probe_cancel = Arc::new(AtomicBool::new(false));
        let outcome = connector.spawn_direct_upgrade(
            announcement.clone(),
            relay_rtt,
            self.is_sse,
            session_started,
            Arc::clone(relay_bridge),
            self.upgrade.tx.clone(),
            Arc::clone(&self.upgrade.in_flight),
            if self.is_sse {
                None
            } else {
                Some(Arc::clone(&self.rtt_reeval_needed))
            },
            bypass_cooldown,
            Some(self.diag_tx.clone()),
            Arc::clone(&probe_cancel),
        );
        match outcome {
            UpgradeStart::Started => {
                self.active_cancel = Some(probe_cancel);
                self.deferred_for_cooldown = false;
                let _ = super::state::update_probe_summary_for_generation(
                    &connector.paths,
                    self.relay_generation,
                    DirectProbeSummary {
                        outcome: "probing".to_string(),
                        reason: None,
                        relay_rtt_ms: relay_rtt
                            .map(|duration| duration.as_millis().min(u64::MAX as u128) as u64),
                        winner_endpoint: None,
                        winner_rtt_ms: None,
                        candidates: Vec::new(),
                        updated_at_ms: super::state::now_ms(),
                    },
                );
            }
            UpgradeStart::InCooldown => {
                self.deferred_for_cooldown = true;
            }
            UpgradeStart::InFlight => {
                // Another attempt is still winding down; keep queued for next tick.
                self.pending_announcement = Some((announcement, bypass_cooldown));
            }
            UpgradeStart::Skipped => {}
        }
    }
}

enum UpgradeStart {
    Started,
    InCooldown,
    InFlight,
    Skipped,
}

/// A readable TCP socket is not necessarily alive: blackholed networks do not
/// send FIN/RST. An explicit Ping/Pong exchange provides a bounded liveness
/// check without confusing a temporary read timeout with a broken link.
struct WssHeartbeat {
    next_ping: Instant,
    outstanding: Option<(Vec<u8>, Instant, Instant)>,
    last_rtt: Option<Duration>,
    sequence: u64,
}

impl WssHeartbeat {
    fn new(now: Instant) -> Self {
        Self {
            next_ping: now + HEARTBEAT_INTERVAL,
            outstanding: None,
            last_rtt: None,
            sequence: 0,
        }
    }

    fn tick(&mut self, now: Instant) -> Result<Option<Vec<u8>>, String> {
        if let Some((_, _, deadline)) = &self.outstanding {
            if now >= *deadline {
                return Err(HEARTBEAT_TIMEOUT_ERROR.to_string());
            }
            return Ok(None);
        }
        if now < self.next_ping {
            return Ok(None);
        }
        self.sequence = self.sequence.wrapping_add(1);
        let token = self.sequence.to_be_bytes().to_vec();
        self.outstanding = Some((token.clone(), now, now + HEARTBEAT_TIMEOUT));
        Ok(Some(token))
    }

    fn pong(&mut self, payload: &[u8], now: Instant) -> bool {
        if self
            .outstanding
            .as_ref()
            .is_some_and(|(token, _, _)| token == payload)
        {
            if let Some((_, sent_at, _)) = self.outstanding.take() {
                self.last_rtt = Some(now.saturating_duration_since(sent_at));
            }
            self.next_ping = now + HEARTBEAT_INTERVAL;
            return true;
        }
        false
    }

    fn last_rtt(&self) -> Option<Duration> {
        self.last_rtt
    }
}

impl ReverseConnector {
    pub(in crate::transport::reverse) fn connect_wss_with_bridge(
        &self,
        bridge: &Arc<ReverseBridge>,
        generation: u64,
        target: WssTarget<'_>,
    ) -> Result<(WebSocket<MaybeTlsStream<TcpStream>>, WssProtocol), String> {
        let (endpoint, direct_scope, pinned_spki, use_proxy) = match target {
            WssTarget::Direct {
                scope,
                spki_sha256,
                url,
            } => {
                let parsed = Url::parse(url)
                    .map_err(|error| format!("invalid direct websocket URL: {error}"))?;
                if parsed.scheme() != "wss" {
                    return Err("direct reverse websocket URL must use wss://".to_string());
                }
                (parsed, Some(scope), Some(spki_sha256), false)
            }
            WssTarget::Controller {
                controller_url,
                spki_sha256,
            } => {
                let parsed = reverse_endpoint(controller_url, "/reverse/v1/connect", true)?;
                (parsed, None, spki_sha256, true)
            }
        };
        let pinned_tls_config = if let Some(pin) = pinned_spki {
            if endpoint.scheme() != "wss" {
                return Err("a pinned reverse websocket URL must use wss://".to_string());
            }
            Some(Arc::new(build_pinned_tls_config(pin)?))
        } else {
            None
        };
        let mut request = endpoint
            .as_str()
            .into_client_request()
            .map_err(|error| format!("failed to build websocket request: {error}"))?;
        let headers = request.headers_mut();
        headers.insert(
            AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {}", self.config.device_token))
                .map_err(|error| error.to_string())?,
        );
        headers.insert(
            "x-devshell-instance",
            HeaderValue::from_str(self.instance.as_str()).map_err(|error| error.to_string())?,
        );
        headers.insert(
            "x-devshell-generation",
            HeaderValue::from_str(&generation.to_string()).map_err(|error| error.to_string())?,
        );
        headers.insert(
            "sec-websocket-protocol",
            HeaderValue::from_static(
                "devshell-worker-transport.v4, devshell-worker-transport.v3, devshell-worker-transport.v2, devshell-worker-transport.v1",
            ),
        );
        if let Some(scope) = direct_scope {
            headers.insert("x-devshell-link-mode", HeaderValue::from_static("direct"));
            headers.insert(
                "x-devshell-endpoint-scope",
                HeaderValue::from_str(scope).map_err(|error| error.to_string())?,
            );
        }

        let stop_bridge = Arc::clone(bridge);
        let proxy_url = if use_proxy {
            self.config.proxy_url.as_deref()
        } else {
            None
        };
        let (stream, attempt) = proxy::connect_tcp(
            proxy_url,
            &endpoint,
            Instant::now() + WSS_ATTEMPT_TIMEOUT,
            move || stop_bridge.is_stopping(),
        )?;
        let result = if let Some(tls_config) = pinned_tls_config {
            // Wrap with rustls directly instead of tungstenite::client_tls_with_config,
            // because tungstenite passes bracketed IPv6 hosts ("[fd00::1]") into
            // ServerName::try_from() which rejects square brackets with InvalidDnsName.
            let server_name_host = endpoint
                .host_str()
                .unwrap_or("devshell-reverse-direct.local")
                .trim_start_matches('[')
                .trim_end_matches(']');
            let server_name = ServerName::try_from(server_name_host.to_string())
                .or_else(|_| ServerName::try_from("devshell-reverse-direct.local".to_string()))
                .map_err(|error| format!("invalid direct TLS server name: {error}"))?;
            let conn = ClientConnection::new(tls_config, server_name)
                .map_err(|error| format!("failed to init direct TLS client: {error}"))?;
            let tls_stream = MaybeTlsStream::Rustls(StreamOwned::new(conn, stream));
            client(request, tls_stream)
                .map_err(|error| format!("failed to connect pinned reverse websocket: {error}"))
        } else {
            client_tls(request, stream)
                .map_err(|error| format!("failed to connect reverse websocket: {error}"))
        };
        drop(attempt);
        let (mut socket, response) = result?;
        let protocol = match response
            .headers()
            .get("sec-websocket-protocol")
            .and_then(|value| value.to_str().ok())
        {
            Some("devshell-worker-transport.v4") => WssProtocol::V4,
            Some("devshell-worker-transport.v3") => WssProtocol::V3,
            Some("devshell-worker-transport.v2") => WssProtocol::V2,
            Some("devshell-worker-transport.v1") => WssProtocol::V1,
            _ => return Err("invalid reverse WSS subprotocol".to_string()),
        };
        let acknowledged = protocol.acknowledged();
        set_websocket_read_timeout(&mut socket, Some(Duration::from_millis(50)))?;
        let abandoned = bridge.prepare()?;
        if abandoned > 0 {
            let _ = append_log(
                &self.paths,
                &format!(
                    "reverse discarded {abandoned} stale Frame(s) on WSS reconnect; prior RPC result is uncertain"
                ),
            );
        }
        let mode = if direct_scope.is_some() {
            "direct"
        } else {
            "relay"
        };
        append_log(
            &self.paths,
            &format!(
                "reverse connection established transport=wss mode={mode} generation={generation} acknowledged={acknowledged}"
            ),
        )?;
        Ok((socket, protocol))
    }

    #[allow(clippy::too_many_arguments)]
    pub(in crate::transport::reverse) fn run_wss_session(
        &self,
        bridge: Arc<ReverseBridge>,
        mut socket: WebSocket<MaybeTlsStream<TcpStream>>,
        protocol: WssProtocol,
        generation: u64,
        is_direct: bool,
        already_ready: bool,
        initial_sent_through: u64,
        upgrade: Option<DirectUpgradeChannel<'_>>,
        migration: &mut MigrationController,
    ) -> Result<Option<PromotedSession>, String> {
        let acknowledged = protocol.acknowledged();
        let mut remote_frame_received = already_ready;
        if !already_ready {
            // The active WebSocket handshake completed, but Control has not
            // yet acknowledged Ready. Keep these as distinct observations.
            let _ = super::state::write_connection(
                &self.paths, generation, "connecting", Some("wss"), None,
            );
        }
        // Progress is sent after staging so older Workers can finish the
        // transfer first. Allow Control's 120s transfer budget before staging.
        let session_started = Instant::now();
        let mut ready_deadline = session_started + Duration::from_secs(180);
        let mut upgrading = false;
        // Each connection starts a fresh Frame/Envelope stream and sequence;
        // never replay raw DATA from the previous physical transport.
        let mut sent_through = initial_sent_through;
        let mut heartbeat = WssHeartbeat::new(session_started);
        let mut controller = upgrade.map(|up| DirectUpgradeController::new(up, false, generation));
        let mut direct_cached_sig: Option<CandidateSignature> = None;
        while !bridge.is_stopping() {
            // Zero-delay Make-Before-Break handoff: as soon as the background
            // Direct candidate receives DSR2:ready, leave Relay immediately
            // without waiting for the old tunnel to deliver Close.
            migration.tick(self);
            if let Some(migrated) = migration.try_take_promoted() {
                if migration.is_authorized(&migrated.migration_id) {
                    let _ = socket.close(None);
                    return Ok(Some(PromotedSession::Migrated(migrated)));
                } else {
                    let mut discarded = migrated;
                    discarded.bridge.close();
                    let _ = discarded.socket.close(None);
                }
            }
            if let Some(ref mut ctrl) = controller
                && let Some(promoted) = ctrl.try_take_promoted()
            {
                let _ = socket.close(None);
                return Ok(Some(PromotedSession::Direct(promoted)));
            }
            if let Some(ref mut ctrl) = controller {
                let can_send_diag =
                    ctrl.accepts_diag() && protocol.supports_control() && remote_frame_received;
                ctrl.drain_diagnostics(&self.paths, generation, |summary| {
                    if can_send_diag && let Ok(payload) = serde_json::to_string(summary) {
                        let _ = self.send_wss_with_bridge(
                            &bridge,
                            &mut socket,
                            Message::Text(format!("DSR2:diag:{payload}").into()),
                        );
                    }
                });
            }
            if !remote_frame_received && Instant::now() >= ready_deadline {
                return Err("reverse Ready timed out".to_string());
            }
            if self.reconnect_requested.swap(false, Ordering::SeqCst) {
                return Err("reverse reconnect requested".to_string());
            }
            if !is_direct && let Some(ref mut ctrl) = controller {
                ctrl.tick(self, heartbeat.last_rtt(), session_started, &bridge);
            }
            if let Some(token) = heartbeat.tick(Instant::now())? {
                self.send_wss_with_bridge(&bridge, &mut socket, Message::Ping(token.into()))
                    .map_err(|error| error.to_string())?;
            }
            self.flush_wss_responses_with_bridge(
                &bridge,
                &mut socket,
                acknowledged,
                &mut sent_through,
            )?;
            match socket.read() {
                Ok(Message::Binary(frame)) => {
                    if let Some(response) = bridge.accept_inbound(&frame)? {
                        if acknowledged {
                            bridge.requeue_front(response)?;
                        } else if let Err(error) = self.send_wss_with_bridge(
                            &bridge,
                            &mut socket,
                            Message::Binary(response.clone().into()),
                        ) {
                            bridge.requeue_front(response)?;
                            return Err(error.to_string());
                        }
                    }
                    // Legacy binary traffic does not prove Control completed
                    // its Ready handshake. Only the existing Ready event does.
                }
                Ok(Message::Ping(payload)) => {
                    self.send_wss_with_bridge(&bridge, &mut socket, Message::Pong(payload))
                        .map_err(|error| error.to_string())?;
                }
                Ok(Message::Close(_)) => return Err("controller closed websocket".to_string()),
                Ok(Message::Text(text)) if acknowledged => {
                    if text.as_str() == "DSR2:ready" {
                        remote_frame_received = true;
                        let endpoint = super::state::sanitize_endpoint(&self.config.controller_url);
                        let rtt_ms = heartbeat
                            .last_rtt()
                            .map(|duration| duration.as_millis().min(u64::MAX as u128) as u64);
                        if let Err(error) = super::state::write_connection_details(
                            &self.paths,
                            generation,
                            "connected",
                            Some("wss"),
                            Some(if is_direct { "direct" } else { "relay" }),
                            None,
                            Some(&endpoint),
                            rtt_ms,
                            None,
                        ) {
                            let _ = append_log(
                                &self.paths,
                                &format!("reverse ready state persistence skipped: {error}"),
                            );
                        }
                    } else if let Some(data) = text.as_str().strip_prefix("DSR2:state:") {
                        if !protocol.supports_state() {
                            return Err("controller sent state without reverse WSS v3".to_string());
                        }
                        if self.accept_control_state(generation, "wss", data)? {
                            return Ok(None);
                        }
                        if !upgrading {
                            upgrading = true;
                            ready_deadline = Instant::now() + super::UPGRADE_READY_TIMEOUT;
                        }
                    } else if let Some(data) = text.as_str().strip_prefix("DSR2:ctrl:") {
                        if !protocol.supports_control() {
                            return Err("controller sent ctrl without reverse WSS v4".to_string());
                        }
                        if migration.handle_control_frame(self, data) {
                            continue;
                        }
                        if is_direct {
                            if let Some(announcement) = parse_endpoints_control(data) {
                                let new_sig = candidate_signature(&announcement);
                                if direct_cached_sig.as_ref() != Some(&new_sig) {
                                    let count = announcement.candidates.len();
                                    direct_cached_sig = Some(new_sig);
                                    let _ = append_log(
                                        &self.paths,
                                        &format!(
                                            "reverse direct session received updated candidate set (count={})",
                                            count
                                        ),
                                    );
                                }
                            }
                        } else if let Some(ref mut ctrl) = controller {
                            ctrl.handle_control_frame(
                                self,
                                data,
                                heartbeat.last_rtt(),
                                session_started,
                                &bridge,
                            );
                        }
                    } else {
                        self.accept_wss_ack_with_bridge(&bridge, text.as_str(), sent_through)?;
                    }
                }
                Ok(Message::Text(_)) => {
                    return Err("controller sent text on binary RPC websocket".to_string());
                }
                Ok(Message::Pong(payload)) => {
                    heartbeat.pong(&payload, Instant::now());
                    if remote_frame_received
                        && let Some(rtt) = heartbeat.last_rtt()
                    {
                        let rtt_ms = rtt.as_millis().min(u64::MAX as u128) as u64;
                        let _ = super::state::update_rtt_for_generation(
                            &self.paths,
                            generation,
                            rtt_ms,
                        );
                    }
                }
                Ok(Message::Frame(_)) => {}
                Err(WebSocketError::Io(error))
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) => {}
                Err(error) => return Err(error.to_string()),
            }
        }

        let _ = socket.close(None);
        Ok(None)
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_direct_upgrade(
        &self,
        mut announcement: DirectEndpointsAnnouncement,
        relay_rtt: Option<Duration>,
        is_sse: bool,
        session_started: Instant,
        relay_bridge: Arc<ReverseBridge>,
        upgrade_tx: mpsc::Sender<PromotedDirectWss>,
        upgrade_in_flight: Arc<AtomicBool>,
        rtt_reeval_needed: Option<Arc<AtomicBool>>,
        bypass_cooldown: bool,
        diag_tx: Option<mpsc::Sender<DirectProbeSummary>>,
        probe_cancel: Arc<AtomicBool>,
    ) -> UpgradeStart {
        let now = Instant::now();
        let relay_rtt_ms =
            relay_rtt.map(|duration| duration.as_millis().min(u64::MAX as u128) as u64);
        let emit_diag = |tx: &Option<mpsc::Sender<DirectProbeSummary>>, summary: DirectProbeSummary| {
            if let Some(sender) = tx {
                let _ = sender.send(summary);
            }
        };
        {
            let Ok(mut policy) = self.direct_policy.lock() else {
                return UpgradeStart::Skipped;
            };
            if !bypass_cooldown && policy.in_cooldown(now) {
                emit_diag(
                    &diag_tx,
                    DirectProbeSummary {
                        outcome: "skipped".to_string(),
                        reason: Some("direct probe in cooldown".to_string()),
                        relay_rtt_ms,
                        winner_endpoint: None,
                        winner_rtt_ms: None,
                        candidates: Vec::new(),
                        updated_at_ms: super::state::now_ms(),
                    },
                );
                return UpgradeStart::InCooldown;
            }
            announcement
                .candidates
                .retain(|candidate| !policy.is_blacklisted(&candidate.url, now));
            if announcement.candidates.is_empty() {
                emit_diag(
                    &diag_tx,
                    DirectProbeSummary {
                        outcome: "skipped".to_string(),
                        reason: Some("no non-blacklisted direct candidates".to_string()),
                        relay_rtt_ms,
                        winner_endpoint: None,
                        winner_rtt_ms: None,
                        candidates: Vec::new(),
                        updated_at_ms: super::state::now_ms(),
                    },
                );
                return UpgradeStart::Skipped;
            }
            if upgrade_in_flight.swap(true, Ordering::SeqCst) {
                return UpgradeStart::InFlight;
            }
            policy.mark_attempt(now);
        }

        let connector = self.clone();
        let accepts_diag = announcement.accepts_diag;
        thread::spawn(move || {
            let _reset = ResetAtomicBoolOnDrop(Arc::clone(&upgrade_in_flight));
            let stop_bridge = Arc::clone(&connector.bridge);
            let stopping: Arc<dyn Fn() -> bool + Send + Sync> =
                Arc::new(move || stop_bridge.is_stopping());
            let report = probe_candidates(&announcement, stopping, Arc::clone(&probe_cancel));
            if probe_cancel.load(Ordering::SeqCst) {
                return;
            }
            let Some(winner) = report.winner else {
                let reason = report.setup_error.unwrap_or_else(|| {
                    format!(
                        "all {} direct candidate probe(s) failed",
                        report.results.len()
                    )
                });
                let detail = report
                    .results
                    .iter()
                    .map(|item| {
                        format!(
                            "{}({})={}:{}",
                            item.endpoint,
                            item.scope,
                            item.stage.as_deref().unwrap_or(item.outcome.as_str()),
                            item.error.as_deref().unwrap_or("unknown")
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("; ");
                let _ = append_log(
                    &connector.paths,
                    &format!("reverse direct probe no winner: {reason}; {detail}"),
                );
                if let Some(ref sender) = diag_tx {
                    let _ = sender.send(DirectProbeSummary {
                        outcome: "no_winner".to_string(),
                        reason: Some(reason),
                        relay_rtt_ms,
                        winner_endpoint: None,
                        winner_rtt_ms: None,
                        candidates: report.results,
                        updated_at_ms: super::state::now_ms(),
                    });
                }
                return;
            };
            let winner_endpoint = super::state::sanitize_endpoint(&winner.candidate.url);
            let winner_rtt_ms = winner.rtt.as_millis().min(u64::MAX as u128) as u64;
            if !DirectUpgradePolicy::should_upgrade(relay_rtt, winner.rtt, is_sse) {
                let reason = match relay_rtt_ms {
                    Some(relay_ms) => format!(
                        "direct RTT {winner_rtt_ms}ms did not beat relay RTT {relay_ms}ms by hysteresis threshold"
                    ),
                    None => format!(
                        "initial direct RTT {winner_rtt_ms}ms exceeded threshold before relay RTT sample"
                    ),
                };
                let _ = append_log(
                    &connector.paths,
                    &format!("reverse direct upgrade skipped url={winner_endpoint}: {reason}"),
                );
                if let Some(ref sender) = diag_tx {
                    let _ = sender.send(DirectProbeSummary {
                        outcome: "policy_rejected".to_string(),
                        reason: Some(reason),
                        relay_rtt_ms,
                        winner_endpoint: Some(winner_endpoint),
                        winner_rtt_ms: Some(winner_rtt_ms),
                        candidates: report.results,
                        updated_at_ms: super::state::now_ms(),
                    });
                }
                if relay_rtt.is_none()
                    && !is_sse
                    && let Some(flag) = rtt_reeval_needed
                {
                    flag.store(true, Ordering::SeqCst);
                }
                return;
            }
            if connector.bridge.is_stopping() || probe_cancel.load(Ordering::SeqCst) {
                return;
            }
            // Runtime re-probes wait for a brief quiet window so active
            // streaming or large artifact transfers are not interrupted mid-flight.
            if session_started.elapsed() > INITIAL_IMMEDIATE_UPGRADE_WINDOW {
                let wait_deadline = Instant::now() + IDLE_WAIT_MAX;
                while !relay_bridge.quiet_for(IDLE_QUIET_WINDOW) {
                    if connector.bridge.is_stopping()
                        || probe_cancel.load(Ordering::SeqCst)
                        || Instant::now() >= wait_deadline
                    {
                        if !connector.bridge.is_stopping() && !probe_cancel.load(Ordering::SeqCst) {
                            let reason = "relay traffic did not reach quiet window before upgrade timeout".to_string();
                            let _ = append_log(
                                &connector.paths,
                                &format!("reverse direct upgrade deferred url={winner_endpoint}: {reason}"),
                            );
                            if let Some(ref sender) = diag_tx {
                                let _ = sender.send(DirectProbeSummary {
                                    outcome: "idle_timeout".to_string(),
                                    reason: Some(reason),
                                    relay_rtt_ms,
                                    winner_endpoint: Some(winner_endpoint),
                                    winner_rtt_ms: Some(winner_rtt_ms),
                                    candidates: report.results,
                                    updated_at_ms: super::state::now_ms(),
                                });
                            }
                        }
                        return;
                    }
                    thread::sleep(Duration::from_millis(100));
                }
            }
            // Activation commit boundary: cancellation is only permitted before
            // initiating the Direct WSS handshake with Control. Once we start
            // connecting, Control may activate this candidate and close Relay;
            // aborting after this point would drop both connections.
            if connector.bridge.is_stopping() || probe_cancel.load(Ordering::SeqCst) {
                return;
            }
            let Ok(candidate_gen) = connector.allocate_generation() else {
                return;
            };
            let candidate_bridge = connector.new_bridge();
            let connect_result = connector.connect_wss_with_bridge(
                &candidate_bridge,
                candidate_gen,
                WssTarget::Direct {
                    scope: &winner.candidate.scope,
                    spki_sha256: &winner.spki_sha256,
                    url: &winner.candidate.url,
                },
            );
            let (mut socket, protocol) = match connect_result {
                Ok(pair) => pair,
                Err(error) => {
                    let _ = append_log(
                        &connector.paths,
                        &format!(
                            "reverse direct upgrade connect failed url={}: {error}",
                            winner.candidate.url
                        ),
                    );
                    if let Some(ref sender) = diag_tx {
                        let _ = sender.send(DirectProbeSummary {
                            outcome: "connect_failed".to_string(),
                            reason: Some(error),
                            relay_rtt_ms,
                            winner_endpoint: Some(winner_endpoint),
                            winner_rtt_ms: Some(winner_rtt_ms),
                            candidates: report.results,
                            updated_at_ms: super::state::now_ms(),
                        });
                    }
                    candidate_bridge.close();
                    return;
                }
            };
            let acknowledged = protocol.acknowledged();
            let mut sent_through = 0_u64;
            let deadline = Instant::now() + DIRECT_CANDIDATE_READY_TIMEOUT;
            while !candidate_bridge.is_stopping() && Instant::now() < deadline {
                if connector
                    .flush_wss_responses_with_bridge(
                        &candidate_bridge,
                        &mut socket,
                        acknowledged,
                        &mut sent_through,
                    )
                    .is_err()
                {
                    candidate_bridge.close();
                    let _ = socket.close(None);
                    return;
                }
                match socket.read() {
                    Ok(Message::Binary(frame)) => {
                        if let Ok(Some(response)) = candidate_bridge.accept_inbound(&frame) {
                            let _ = candidate_bridge.requeue_front(response);
                        }
                    }
                    Ok(Message::Ping(payload)) => {
                        let _ = connector.send_wss_with_bridge(
                            &candidate_bridge,
                            &mut socket,
                            Message::Pong(payload),
                        );
                    }
                    Ok(Message::Text(text)) if acknowledged => {
                        if text.as_str() == "DSR2:ready" {
                            // Hand off immediately before disk I/O so the main loop
                            // receives PromotedDirectWss without racing Control's close
                            // of the superseded Relay connection.
                            let probe_summary = DirectProbeSummary {
                                outcome: "upgraded".to_string(),
                                reason: None,
                                relay_rtt_ms,
                                winner_endpoint: Some(winner_endpoint),
                                winner_rtt_ms: Some(winner_rtt_ms),
                                candidates: report.results,
                                updated_at_ms: super::state::now_ms(),
                            };
                            let _ = upgrade_tx.send(PromotedDirectWss {
                                accepts_diag,
                                bridge: candidate_bridge,
                                connected_at: Instant::now(),
                                generation: candidate_gen,
                                probe_summary,
                                protocol,
                                rtt: winner.rtt,
                                scope: winner.candidate.scope,
                                sent_through,
                                socket,
                                url: winner.candidate.url,
                            });
                            return;
                        } else if text.starts_with("DSR2:state:") || text.starts_with("DSR2:ctrl:")
                        {
                            // Ignore non-terminal state/ctrl during direct candidate promotion.
                        } else if connector
                            .accept_wss_ack_with_bridge(
                                &candidate_bridge,
                                text.as_str(),
                                sent_through,
                            )
                            .is_err()
                        {
                            candidate_bridge.close();
                            let _ = socket.close(None);
                            return;
                        }
                    }
                    Ok(Message::Close(_)) | Err(WebSocketError::ConnectionClosed) => {
                        candidate_bridge.close();
                        return;
                    }
                    Err(WebSocketError::Io(error))
                        if matches!(
                            error.kind(),
                            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                        ) => {}
                    Ok(_) => {}
                    Err(_) => {
                        candidate_bridge.close();
                        return;
                    }
                }
            }
            if !candidate_bridge.is_stopping() {
                let reason = "direct candidate timed out waiting for DSR2:ready".to_string();
                let _ = append_log(
                    &connector.paths,
                    &format!("reverse direct upgrade ready timeout url={winner_endpoint}"),
                );
                if let Some(ref sender) = diag_tx {
                    let _ = sender.send(DirectProbeSummary {
                        outcome: "ready_timeout".to_string(),
                        reason: Some(reason),
                        relay_rtt_ms,
                        winner_endpoint: Some(winner_endpoint),
                        winner_rtt_ms: Some(winner_rtt_ms),
                        candidates: report.results,
                        updated_at_ms: super::state::now_ms(),
                    });
                }
            }
            candidate_bridge.close();
            let _ = socket.close(None);
        });
        UpgradeStart::Started
    }

    fn spawn_endpoint_migration(
        &self,
        directive: MigrateDirective,
        migration_tx: mpsc::Sender<PromotedMigratedWss>,
        migration_in_flight: Arc<AtomicBool>,
        cancel_flag: Arc<AtomicBool>,
    ) {
        let target_url = directive.controller_url.trim().trim_end_matches('/').to_string();
        let current_url = self
            .config
            .controller_url
            .trim()
            .trim_end_matches('/')
            .to_string();
        if target_url == current_url && directive.spki_sha256 == self.config.spki_sha256 {
            self.post_migration_ack(&directive.migration_id, true, None);
            return;
        }
        if let Err(error) = validate_migration_url(&target_url) {
            let _ = append_log(
                &self.paths,
                &format!(
                    "reverse endpoint migration rejected id={}: {error}",
                    directive.migration_id
                ),
            );
            self.post_migration_ack(&directive.migration_id, false, Some(&error));
            return;
        }
        if migration_in_flight.swap(true, Ordering::SeqCst) {
            return;
        }
        let connector = self.clone();
        thread::spawn(move || {
            let _reset = ResetAtomicBoolOnDrop(Arc::clone(&migration_in_flight));
            if cancel_flag.load(Ordering::SeqCst) {
                return;
            }
            let Ok(candidate_gen) = connector.allocate_generation() else {
                connector.post_migration_ack(
                    &directive.migration_id,
                    false,
                    Some("failed to allocate generation"),
                );
                return;
            };
            let candidate_bridge = connector.new_bridge();
            let connect_result = connector.connect_wss_with_bridge(
                &candidate_bridge,
                candidate_gen,
                WssTarget::Controller {
                    controller_url: &target_url,
                    spki_sha256: directive.spki_sha256.as_deref(),
                },
            );
            let (mut socket, protocol) = match connect_result {
                Ok(pair) => pair,
                Err(error) => {
                    let _ = append_log(
                        &connector.paths,
                        &format!(
                            "reverse endpoint migration connect failed id={} url={}: {error}",
                            directive.migration_id,
                            super::state::sanitize_endpoint(&target_url),
                        ),
                    );
                    connector.post_migration_ack(&directive.migration_id, false, Some(&error));
                    candidate_bridge.close();
                    return;
                }
            };
            let acknowledged = protocol.acknowledged();
            let mut sent_through = 0_u64;
            let deadline = Instant::now() + DIRECT_CANDIDATE_READY_TIMEOUT;
            while !candidate_bridge.is_stopping()
                && !cancel_flag.load(Ordering::SeqCst)
                && Instant::now() < deadline
            {
                if connector
                    .flush_wss_responses_with_bridge(
                        &candidate_bridge,
                        &mut socket,
                        acknowledged,
                        &mut sent_through,
                    )
                    .is_err()
                {
                    break;
                }
                match socket.read() {
                    Ok(Message::Binary(frame)) => {
                        if let Ok(Some(response)) = candidate_bridge.accept_inbound(&frame) {
                            let _ = candidate_bridge.requeue_front(response);
                        }
                    }
                    Ok(Message::Ping(payload)) => {
                        let _ = connector.send_wss_with_bridge(
                            &candidate_bridge,
                            &mut socket,
                            Message::Pong(payload),
                        );
                    }
                    Ok(Message::Text(text)) if acknowledged => {
                        if text.as_str() == "DSR2:ready" {
                            if cancel_flag.load(Ordering::SeqCst) {
                                candidate_bridge.close();
                                let _ = socket.close(None);
                                return;
                            }
                            // Defer config persistence and ACK commit to the main loop
                            // (owner of ReverseConnector) so disk, memory, and Control ACK
                            // can never diverge if handoff is cancelled or rejected.
                            let send_result = migration_tx.send(PromotedMigratedWss {
                                bridge: candidate_bridge,
                                controller_url: target_url,
                                generation: candidate_gen,
                                migration_id: directive.migration_id,
                                spki_sha256: directive.spki_sha256,
                                protocol,
                                sent_through,
                                socket,
                            });
                            if let Err(mpsc::SendError(mut orphaned)) = send_result {
                                orphaned.bridge.close();
                                let _ = orphaned.socket.close(None);
                            }
                            return;
                        } else if text.starts_with("DSR2:state:") || text.starts_with("DSR2:ctrl:")
                        {
                        } else if connector
                            .accept_wss_ack_with_bridge(
                                &candidate_bridge,
                                text.as_str(),
                                sent_through,
                            )
                            .is_err()
                        {
                            break;
                        }
                    }
                    Ok(Message::Close(_)) | Err(WebSocketError::ConnectionClosed) => break,
                    Err(WebSocketError::Io(error))
                        if matches!(
                            error.kind(),
                            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                        ) => {}
                    Ok(_) => {}
                    Err(_) => break,
                }
            }
            let reason = "migrated Control endpoint did not reach DSR2:ready in time";
            if cancel_flag.load(Ordering::SeqCst) {
                candidate_bridge.close();
                let _ = socket.close(None);
                return;
            }
            let _ = append_log(
                &connector.paths,
                &format!(
                    "reverse endpoint migration failed id={}: {reason}",
                    directive.migration_id
                ),
            );
            connector.post_migration_ack(&directive.migration_id, false, Some(reason));
            candidate_bridge.close();
            let _ = socket.close(None);
        });
    }

    pub(in crate::transport::reverse) fn persist_migrated_controller(
        &self,
        new_controller_url: &str,
        new_spki_sha256: Option<&str>,
        migration_id: &str,
    ) -> Result<(), String> {
        let _lock = crate::instance::InstanceLock::acquire(&self.paths)?;
        let mut config = crate::instance::read_config(&self.paths, &self.instance)?;
        let Some(ref mut reverse) = config.reverse else {
            return Err("instance has no reverse configuration".to_string());
        };
        if reverse.device_token != self.config.device_token
            || reverse.controller_url != self.config.controller_url
            || reverse.spki_sha256 != self.config.spki_sha256
        {
            return Err(
                "local Reverse identity or controller trust settings changed during migration".to_string(),
            );
        }
        let receipt = crate::instance::config::MigrationReceipt {
            controller_url: reverse.controller_url.clone(),
            spki_sha256: reverse.spki_sha256.clone(),
            migration_id: migration_id.to_string(),
        };
        if !reverse.pending_migration_receipts.contains(&receipt) {
            reverse.pending_migration_receipts.push(receipt);
        }
        reverse.controller_url = new_controller_url.to_string();
        reverse.spki_sha256 = new_spki_sha256.map(str::to_owned);
        crate::instance::write_config(&self.paths, &config)
    }

    /// Retry durable success receipts even if the migrated connection remains
    /// healthy indefinitely. This thread is scoped to the existing daemon.
    pub(in crate::transport::reverse) fn spawn_migration_receipt_delivery(&self) {
        let connector = self.clone();
        thread::spawn(move || {
            while !connector.bridge.is_stopping() {
                connector.deliver_persisted_migration_receipts();
                for _ in 0..50 {
                    if connector.bridge.is_stopping() {
                        return;
                    }
                    thread::sleep(Duration::from_millis(100));
                }
            }
        });
    }

    fn deliver_persisted_migration_receipts(&self) {
        let Ok(config) = crate::instance::read_config(&self.paths, &self.instance) else {
            return;
        };
        let Some(reverse) = config.reverse else {
            return;
        };
        if reverse.device_token != self.config.device_token {
            return;
        }
        for receipt in reverse.pending_migration_receipts {
            if self.bridge.is_stopping() {
                return;
            }
            // The persisted current address is another entrance of the same
            // Control. Prefer it so retiring the old entrance cannot strand
            // successful receipts. The old address is only a fallback.
            let mut ack = PendingMigrationAck {
                controller_url: reverse.controller_url.clone(),
                spki_sha256: reverse.spki_sha256.clone(),
                migration_id: receipt.migration_id.clone(),
                ok: true,
                error: None,
            };
            if !self.deliver_migration_ack_with_retry(&ack) {
                if ack.controller_url == receipt.controller_url {
                    continue;
                }
                ack.controller_url = receipt.controller_url.clone();
                ack.spki_sha256 = receipt.spki_sha256.clone();
                if !self.deliver_migration_ack_with_retry(&ack) {
                    continue;
                }
            }
            let Ok(_lock) = crate::instance::InstanceLock::acquire(&self.paths) else {
                continue;
            };
            let Ok(mut config) = crate::instance::read_config(&self.paths, &self.instance) else {
                continue;
            };
            let Some(ref mut current) = config.reverse else {
                continue;
            };
            if current.device_token != self.config.device_token {
                return;
            }
            current
                .pending_migration_receipts
                .retain(|entry| entry != &receipt);
            let _ = crate::instance::write_config(&self.paths, &config);
        }
    }

    pub(in crate::transport::reverse) fn post_migration_ack(
        &self,
        migration_id: &str,
        ok: bool,
        error: Option<&str>,
    ) {
        let connector = self.clone();
        let ack = PendingMigrationAck {
            controller_url: self.config.controller_url.clone(),
            spki_sha256: self.config.spki_sha256.clone(),
            migration_id: migration_id.to_string(),
            ok,
            error: error.map(ToString::to_string),
        };
        // Persist atomically to the multi-entry ACK queue BEFORE attempting
        // delivery so a crash or concurrent migration never loses an ACK.
        let entry_path = persist_pending_migration_ack_entry(&self.paths.state_dir, &ack);
        thread::spawn(move || {
            if connector.deliver_migration_ack_with_retry(&ack)
                && let Some(path) = entry_path
            {
                let _ = std::fs::remove_file(path);
            }
        });
    }

    pub(in crate::transport::reverse) fn commit_migration_on_control(
        &self,
        migration_id: &str,
    ) -> MigrationCommitOutcome {
        let Ok(client) = self.build_controller_http_client() else {
            return MigrationCommitOutcome::Unreachable;
        };
        let Ok(endpoint) = reverse_endpoint(
            &self.config.controller_url,
            "/reverse/v1/migration-commit",
            false,
        ) else {
            return MigrationCommitOutcome::Unreachable;
        };
        let body = serde_json::json!({ "migrationId": migration_id });
        for delay_ms in [0_u64, 250] {
            if delay_ms > 0 {
                thread::sleep(Duration::from_millis(delay_ms));
            }
            match client
                .post(endpoint.as_str())
                .config()
                .timeout_global(Some(Duration::from_secs(5)))
                .build()
                .header(
                    "authorization",
                    format!("Bearer {}", self.config.device_token),
                )
                .header("x-devshell-instance", self.instance.as_str())
                .header(
                    "x-devshell-generation",
                    super::state::generation(&self.paths).to_string(),
                )
                .send_json(&body)
            {
                Ok(resp) if resp.status().is_success() => {
                    return MigrationCommitOutcome::Committed;
                }
                Ok(resp) if resp.status().as_u16() == 409 => {
                    return MigrationCommitOutcome::Rejected;
                }
                Ok(resp) if resp.status().as_u16() == 404 => {
                    // Older Control without /migration-commit; fall back to ACK queue.
                    return MigrationCommitOutcome::Unreachable;
                }
                _ => {}
            }
        }
        MigrationCommitOutcome::Unreachable
    }

    pub(in crate::transport::reverse) fn flush_pending_migration_ack(&self) {
        let dir = self.paths.state_dir.join("migration-acks");
        let Ok(entries) = std::fs::read_dir(&dir) else {
            return;
        };
        let mut pending: Vec<(std::path::PathBuf, PendingMigrationAck)> = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            match std::fs::read_to_string(&path)
                .ok()
                .and_then(|raw| serde_json::from_str::<PendingMigrationAck>(&raw).ok())
            {
                Some(ack) => pending.push((path, ack)),
                None => {
                    let _ = std::fs::remove_file(&path);
                }
            }
        }
        if pending.is_empty() {
            return;
        }
        let connector = self.clone();
        thread::spawn(move || {
            for (path, ack) in pending {
                if connector.deliver_migration_ack_with_retry(&ack) {
                    let _ = std::fs::remove_file(&path);
                }
            }
        });
    }

    fn deliver_migration_ack_with_retry(&self, ack: &PendingMigrationAck) -> bool {
        let Ok(client) = super::build_http_client(
            self.config.proxy_url.as_deref(),
            ack.spki_sha256.as_deref(),
        ) else {
            return false;
        };
        let Ok(endpoint) =
            reverse_endpoint(&ack.controller_url, "/reverse/v1/migration-ack", false)
        else {
            return true;
        };
        let body = serde_json::json!({
            "migrationId": ack.migration_id,
            "ok": ack.ok,
            "error": ack.error,
        });
        for delay_ms in [0_u64, 500, 2_000] {
            if delay_ms > 0 {
                thread::sleep(Duration::from_millis(delay_ms));
            }
            match client
                .post(endpoint.as_str())
                .config()
                .timeout_global(Some(Duration::from_secs(5)))
                .build()
                .header(
                    "authorization",
                    format!("Bearer {}", self.config.device_token),
                )
                .header("x-devshell-instance", self.instance.as_str())
                .header(
                    "x-devshell-generation",
                    super::state::generation(&self.paths).to_string(),
                )
                .send_json(&body)
            {
                Ok(resp) if resp.status().is_success() => return true,
                Ok(resp) if resp.status().as_u16() == 404 || resp.status().as_u16() == 409 => {
                    // Terminal rejection (old Control no longer tracks this migration).
                    return true;
                }
                _ => {}
            }
        }
        let _ = append_log(
            &self.paths,
            &format!(
                "reverse migration ack delivery failed after retries id={}; saved for retry",
                ack.migration_id
            ),
        );
        false
    }


    fn flush_wss_responses_with_bridge(
        &self,
        bridge: &Arc<ReverseBridge>,
        socket: &mut WebSocket<MaybeTlsStream<TcpStream>>,
        acknowledged: bool,
        sent_through: &mut u64,
    ) -> Result<(), String> {
        if !acknowledged {
            while let Some(response) = bridge.try_pop_outbound()? {
                if let Err(error) = self.send_wss_with_bridge(
                    bridge,
                    socket,
                    Message::Binary(response.clone().into()),
                ) {
                    bridge.requeue_front(response)?;
                    return Err(error.to_string());
                }
            }
            return Ok(());
        }
        while let Some((seq, response)) = bridge.next_wss_frame(*sent_through)? {
            let mut packet = Vec::with_capacity(28 + response.len());
            packet.extend_from_slice(b"DSR2");
            packet.extend_from_slice(&bridge.wss_session()?);
            packet.extend_from_slice(&seq.to_be_bytes());
            packet.extend_from_slice(&response);
            // The frame stays in the bounded inflight queue even after send Ok;
            // only an application ACK can retire it. Never replay the ToolCall.
            self.send_wss_with_bridge(bridge, socket, Message::Binary(packet.into()))
                .map_err(|error| error.to_string())?;
            *sent_through = seq;
        }
        Ok(())
    }

    pub(in crate::transport::reverse) fn send_wss_with_bridge(
        &self,
        bridge: &Arc<ReverseBridge>,
        socket: &mut WebSocket<MaybeTlsStream<TcpStream>>,
        message: Message,
    ) -> Result<(), String> {
        let stop_bridge = Arc::clone(bridge);
        send_with_deadline(socket, message, WSS_WRITE_TIMEOUT, move || {
            stop_bridge.is_stopping()
        })
    }

    fn accept_wss_ack_with_bridge(
        &self,
        bridge: &Arc<ReverseBridge>,
        ack: &str,
        sent_through: u64,
    ) -> Result<(), String> {
        let (session, seq) = ack
            .strip_prefix("DSR2:")
            .and_then(|value| value.split_once(':'))
            .ok_or_else(|| "invalid reverse WSS acknowledgement".to_string())?;
        let expected = uuid::Uuid::from_bytes(bridge.wss_session()?)
            .simple()
            .to_string();
        let seq = seq
            .parse::<u64>()
            .map_err(|_| "invalid reverse WSS acknowledgement sequence".to_string())?;
        if session != expected || seq == 0 || seq > sent_through {
            return Err("reverse WSS acknowledgement does not match a sent frame".to_string());
        }
        bridge.acknowledge_wss_frame(seq)
    }
}

fn parse_endpoints_control(data: &str) -> Option<DirectEndpointsAnnouncement> {
    let value = serde_json::from_str::<serde_json::Value>(data).ok()?;
    if value.get("type").and_then(|v| v.as_str()) != Some("endpoints") {
        // Forward-compatibility: ignore unknown control message types.
        return None;
    }
    serde_json::from_value::<DirectEndpointsAnnouncement>(value).ok()
}

fn parse_migrate_control(data: &str) -> Option<MigrateDirective> {
    let value = serde_json::from_str::<serde_json::Value>(data).ok()?;
    if value.get("type").and_then(|v| v.as_str()) != Some("migrate") {
        return None;
    }
    serde_json::from_value::<MigrateDirective>(value).ok()
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct PendingMigrationAck {
    controller_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    spki_sha256: Option<String>,
    migration_id: String,
    ok: bool,
    error: Option<String>,
}

static ACK_TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn persist_pending_migration_ack_entry(
    state_dir: &std::path::Path,
    ack: &PendingMigrationAck,
) -> Option<std::path::PathBuf> {
    let dir = state_dir.join("migration-acks");
    std::fs::create_dir_all(&dir).ok()?;
    let safe_id: String = ack
        .migration_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' })
        .collect();
    let target = dir.join(format!("{safe_id}.json"));
    let seq = ACK_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let temp = dir.join(format!("{safe_id}.{}.{seq}.tmp", std::process::id()));
    let data = serde_json::to_vec(ack).ok()?;
    std::fs::write(&temp, data).ok()?;
    #[cfg(windows)]
    let _ = std::fs::remove_file(&target);
    std::fs::rename(&temp, &target).ok()?;
    Some(target)
}

fn parse_migrate_cancel_control(data: &str) -> Option<MigrateCancelDirective> {
    let value = serde_json::from_str::<serde_json::Value>(data).ok()?;
    if value.get("type").and_then(|v| v.as_str()) != Some("migrateCancel") {
        return None;
    }
    serde_json::from_value::<MigrateCancelDirective>(value).ok()
}

fn validate_migration_url(raw: &str) -> Result<(), String> {
    let parsed = Url::parse(raw).map_err(|error| format!("invalid migration URL: {error}"))?;
    let loopback = matches!(
        parsed.host_str(),
        Some("127.0.0.1" | "localhost" | "::1" | "[::1]")
    );
    if parsed.scheme() == "https" || (parsed.scheme() == "http" && loopback) {
        Ok(())
    } else {
        Err("migration URL must use https:// (or http:// for loopback)".to_string())
    }
}

#[cfg(test)]
mod migration_tests {
    use super::*;

    #[test]
    fn migration_controller_supersedes_and_cancels_cleanly() {
        let mut ctrl = MigrationController::new();
        // Simulate migration A currently in-flight.
        let cancel_a = Arc::new(AtomicBool::new(false));
        ctrl.in_flight.store(true, Ordering::SeqCst);
        ctrl.running_id = Some("mig-a".to_string());
        ctrl.active_target_id = Some("mig-a".to_string());
        ctrl.active_cancel = Some(Arc::clone(&cancel_a));
        assert!(ctrl.is_authorized("mig-a"));

        // Migration B arrives while A is in-flight: A is immediately superseded and cancelled.
        let mig_b = MigrateDirective {
            controller_url: "https://ctrl-b.example.test".to_string(),
            migration_id: "mig-b".to_string(),
            spki_sha256: None,
            version: 1,
        };
        // Simulate receiving migrate B through state transition logic.
        let prev_target = ctrl.active_target_id.take();
        assert_eq!(prev_target.as_deref(), Some("mig-a"));
        ctrl.cancelled_ids.insert("mig-a".to_string());
        cancel_a.store(true, Ordering::SeqCst);
        ctrl.active_target_id = Some(mig_b.migration_id.clone());
        ctrl.pending = Some(mig_b);

        assert!(cancel_a.load(Ordering::SeqCst));
        assert!(!ctrl.is_authorized("mig-a"));
        assert!(ctrl.is_authorized("mig-b"));

        // Cancelling B must NOT resurrect A.
        ctrl.cancelled_ids.insert("mig-b".to_string());
        if ctrl.active_target_id.as_deref() == Some("mig-b") {
            ctrl.active_target_id = None;
        }
        ctrl.pending = None;
        assert!(!ctrl.is_authorized("mig-a"));
        assert!(!ctrl.is_authorized("mig-b"));
    }

    #[test]
    fn validate_migration_url_accepts_https_and_loopback_only() {
        assert!(validate_migration_url("https://ctrl.example.test/devshell").is_ok());
        assert!(validate_migration_url("http://127.0.0.1:17890").is_ok());
        assert!(validate_migration_url("http://localhost:17890").is_ok());
        assert!(validate_migration_url("http://192.168.1.10:17890").is_err());
        assert!(validate_migration_url("ws://ctrl.example.test").is_err());
    }

    #[test]
    fn parse_migrate_and_cancel_control_frames() {
        let m = parse_migrate_control(
            r#"{"type":"migrate","version":1,"migrationId":"m1","controllerUrl":"https://new.example"}"#,
        )
        .unwrap();
        assert_eq!(m.migration_id, "m1");
        assert_eq!(m.controller_url, "https://new.example");
        assert!(parse_migrate_control(r#"{"type":"endpoints","version":1}"#).is_none());

        let c = parse_migrate_cancel_control(
            r#"{"type":"migrateCancel","version":1,"migrationId":"m1"}"#,
        )
        .unwrap();
        assert_eq!(c.migration_id, "m1");
    }

    #[test]
    fn pending_migration_ack_queue_persists_multiple_entries_atomically() {
        let temp = tempfile::tempdir().unwrap();
        let ack1 = PendingMigrationAck {
            controller_url: "https://old1.example.test".to_string(),
            spki_sha256: None,
            migration_id: "mig-1".to_string(),
            ok: true,
            error: None,
        };
        let ack2 = PendingMigrationAck {
            controller_url: "https://old2.example.test".to_string(),
            spki_sha256: Some("old-entrance-pin".to_string()),
            migration_id: "mig-2".to_string(),
            ok: false,
            error: Some("timeout".to_string()),
        };
        let path1 = persist_pending_migration_ack_entry(temp.path(), &ack1).unwrap();
        let path2 = persist_pending_migration_ack_entry(temp.path(), &ack2).unwrap();
        assert_ne!(path1, path2);
        assert!(path1.exists());
        assert!(path2.exists());

        // Removing ack1 leaves ack2 completely intact.
        std::fs::remove_file(&path1).unwrap();
        assert!(!path1.exists());
        let raw2 = std::fs::read_to_string(&path2).unwrap();
        let parsed2: PendingMigrationAck = serde_json::from_str(&raw2).unwrap();
        assert_eq!(parsed2.migration_id, "mig-2");
        assert_eq!(parsed2.spki_sha256, ack2.spki_sha256);
        assert!(!parsed2.ok);
    }
}

type CandidateSignature = (String, Vec<(String, String, String, u32)>);

fn candidate_signature(announcement: &DirectEndpointsAnnouncement) -> CandidateSignature {
    // Exclude rotating probe_token and ttl_sec so periodic refreshes do not
    // look like candidate configuration changes.
    (
        announcement.spki_sha256.clone(),
        announcement
            .candidates
            .iter()
            .map(|candidate| {
                (
                    candidate.url.clone(),
                    candidate.probe_url.clone(),
                    candidate.scope.clone(),
                    candidate.priority,
                )
            })
            .collect(),
    )
}

struct ResetAtomicBoolOnDrop(Arc<AtomicBool>);
impl Drop for ResetAtomicBoolOnDrop {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

fn set_websocket_read_timeout(
    socket: &mut WebSocket<MaybeTlsStream<TcpStream>>,
    timeout: Option<Duration>,
) -> Result<(), String> {
    let stream = websocket_tcp(socket)?;
    stream
        .set_read_timeout(timeout)
        .map_err(|error| error.to_string())?;
    stream
        .set_write_timeout(Some(WSS_WRITE_TIMEOUT))
        .map_err(|error| error.to_string())
}

fn send_with_deadline(
    socket: &mut WebSocket<MaybeTlsStream<TcpStream>>,
    message: Message,
    timeout: Duration,
    stopping: impl Fn() -> bool + Send + 'static,
) -> Result<(), String> {
    let guard = proxy::deadline::SocketDeadline::new(
        websocket_tcp(socket)?,
        Instant::now() + timeout,
        stopping,
    )?;
    let result = socket.send(message).map_err(|error| error.to_string());
    drop(guard);
    result
}

fn websocket_tcp(
    socket: &mut WebSocket<MaybeTlsStream<TcpStream>>,
) -> Result<&mut TcpStream, String> {
    match socket.get_mut() {
        MaybeTlsStream::Plain(stream) => Ok(stream),
        MaybeTlsStream::Rustls(stream) => Ok(&mut stream.sock),
        _ => Err("unsupported reverse websocket TLS backend".into()),
    }
}

#[cfg(test)]
mod heartbeat_tests {
    use super::{HEARTBEAT_INTERVAL, HEARTBEAT_TIMEOUT, WssHeartbeat};
    use std::time::{Duration, Instant};

    #[test]
    fn established_blocking_write_is_interrupted_by_deadline() {
        use std::net::{TcpListener, TcpStream};
        use tungstenite::{Message, WebSocket, protocol::Role, stream::MaybeTlsStream};
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (_unread_peer, _) = listener.accept().unwrap();
        let mut socket =
            WebSocket::from_raw_socket(MaybeTlsStream::Plain(client), Role::Client, None);
        let started = Instant::now();
        let result = super::send_with_deadline(
            &mut socket,
            Message::Binary(vec![0; 32 * 1024 * 1024].into()),
            Duration::from_millis(200),
            || false,
        );
        assert!(result.is_err());
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn stop_interrupts_blocked_handshake_without_waiting_for_deadline() {
        use std::io::Read;
        use std::net::{TcpListener, TcpStream};
        use std::sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        };
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (_unread_peer, _) = listener.accept().unwrap();
        let stopped = Arc::new(AtomicBool::new(false));
        let signal = stopped.clone();
        let guard = super::proxy::deadline::SocketDeadline::new(
            &client,
            Instant::now() + Duration::from_secs(30),
            move || signal.load(Ordering::SeqCst),
        )
        .unwrap();
        stopped.store(true, Ordering::SeqCst);
        let started = Instant::now();
        let mut byte = [0];
        assert_eq!(client.read(&mut byte).unwrap(), 0);
        assert!(started.elapsed() < Duration::from_secs(2));
        drop(guard);
    }

    #[test]
    fn silent_half_open_socket_times_out_after_unanswered_ping() {
        let start = Instant::now();
        let mut liveness = WssHeartbeat::new(start);
        assert_eq!(liveness.tick(start).unwrap(), None);
        let token = liveness.tick(start + HEARTBEAT_INTERVAL).unwrap().unwrap();
        assert_eq!(token.len(), 8);
        assert_eq!(
            liveness
                .tick(start + HEARTBEAT_INTERVAL + HEARTBEAT_TIMEOUT - Duration::from_millis(1))
                .unwrap(),
            None,
        );
        assert!(
            liveness
                .tick(start + HEARTBEAT_INTERVAL + HEARTBEAT_TIMEOUT)
                .unwrap_err()
                .contains("heartbeat timed out")
        );
    }

    #[test]
    fn matching_pong_resets_deadline_but_stale_pong_does_not() {
        let start = Instant::now();
        let mut liveness = WssHeartbeat::new(start);
        let _token = liveness.tick(start + HEARTBEAT_INTERVAL).unwrap().unwrap();
        liveness.pong(b"stale", start + HEARTBEAT_INTERVAL);
        assert!(
            liveness
                .tick(start + HEARTBEAT_INTERVAL + HEARTBEAT_TIMEOUT)
                .is_err()
        );
        let mut liveness = WssHeartbeat::new(start);
        let token = liveness.tick(start + HEARTBEAT_INTERVAL).unwrap().unwrap();
        liveness.pong(&token, start + HEARTBEAT_INTERVAL + Duration::from_secs(2));
        assert_eq!(
            liveness
                .tick(start + HEARTBEAT_INTERVAL + HEARTBEAT_TIMEOUT)
                .unwrap(),
            None
        );
        assert!(
            liveness
                .tick(start + HEARTBEAT_INTERVAL + HEARTBEAT_TIMEOUT + Duration::from_secs(2))
                .unwrap()
                .is_some()
        );
    }
}
