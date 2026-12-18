mod direct_upgrade;
mod migration;

pub(in crate::reverse) use direct_upgrade::{
    DirectUpgradeChannel, DirectUpgradeController, PromotedDirectWss,
};
use direct_upgrade::{CandidateSignature, candidate_signature, parse_endpoints_control};
pub(in crate::reverse) use migration::{
    MigrationCommitOutcome, MigrationController, PromotedMigratedWss,
};

use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use rustls::{ClientConnection, StreamOwned};
use rustls_pki_types::ServerName;
use tungstenite::client::IntoClientRequest;
use tungstenite::http::HeaderValue;
use tungstenite::http::header::AUTHORIZATION;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Error as WebSocketError, Message, WebSocket, client, client_tls};
use url::Url;

use devshell_worker_core::log::append_log;

use super::bridge::ReverseBridge;
use super::direct::build_pinned_tls_config;
use super::{ReverseConnector, proxy, reverse_endpoint};

const WSS_ATTEMPT_TIMEOUT: Duration = Duration::from_secs(15);
const WSS_WRITE_TIMEOUT: Duration = Duration::from_secs(15);
pub(self) const DIRECT_CANDIDATE_READY_TIMEOUT: Duration = Duration::from_secs(20);
pub(self) const INITIAL_IMMEDIATE_UPGRADE_WINDOW: Duration = Duration::from_secs(15);
pub(self) const IDLE_QUIET_WINDOW: Duration = Duration::from_millis(1500);
pub(self) const IDLE_WAIT_MAX: Duration = Duration::from_secs(15);
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);
const HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(15);
pub(super) const HEARTBEAT_TIMEOUT_ERROR: &str = "reverse websocket heartbeat timed out";

#[derive(Clone, Copy)]
pub(in crate::reverse) enum WssProtocol {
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

pub(in crate::reverse) enum WssTarget<'a> {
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


pub(in crate::reverse) enum PromotedSession {
    Direct(PromotedDirectWss),
    Migrated(PromotedMigratedWss),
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
    pub(in crate::reverse) fn connect_wss_with_bridge(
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
    pub(in crate::reverse) fn run_wss_session(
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

    pub(in crate::reverse) fn send_wss_with_bridge(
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

pub(self) struct ResetAtomicBoolOnDrop(Arc<AtomicBool>);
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
