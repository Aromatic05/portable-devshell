use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use reqwest::header::AUTHORIZATION;
use tungstenite::client::IntoClientRequest;
use tungstenite::http::HeaderValue;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Connector, Error as WebSocketError, Message, WebSocket, client_tls, client_tls_with_config};
use url::Url;

use crate::daemon::log::append_log;

use super::bridge::ReverseBridge;
use super::direct::{
    DirectEndpointsAnnouncement, DirectUpgradePolicy, build_pinned_tls_config, probe_candidates,
};
use super::{ReverseConnector, proxy, reverse_endpoint};

const WSS_ATTEMPT_TIMEOUT: Duration = Duration::from_secs(15);
const WSS_WRITE_TIMEOUT: Duration = Duration::from_secs(15);
const DIRECT_CANDIDATE_READY_TIMEOUT: Duration = Duration::from_secs(20);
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
    Relay,
    Direct {
        scope: &'a str,
        spki_sha256: &'a str,
        url: &'a str,
    },
}

pub(super) struct PromotedDirectWss {
    pub(super) bridge: Arc<ReverseBridge>,
    pub(super) connected_at: Instant,
    pub(super) generation: u64,
    pub(super) protocol: WssProtocol,
    pub(super) sent_through: u64,
    pub(super) socket: WebSocket<MaybeTlsStream<TcpStream>>,
    pub(super) url: String,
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
        let (endpoint, direct_info) = match target {
            WssTarget::Relay => (
                reverse_endpoint(&self.config.controller_url, "/reverse/v1/connect", true)?,
                None,
            ),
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
                (parsed, Some((scope, spki_sha256)))
            }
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
        if let Some((scope, _)) = direct_info {
            headers.insert("x-devshell-link-mode", HeaderValue::from_static("direct"));
            headers.insert(
                "x-devshell-endpoint-scope",
                HeaderValue::from_str(scope).map_err(|error| error.to_string())?,
            );
        }

        let stop_bridge = Arc::clone(bridge);
        let proxy_url = if direct_info.is_some() {
            None
        } else {
            self.config.proxy_url.as_deref()
        };
        let (stream, attempt) = proxy::connect_tcp(
            proxy_url,
            &endpoint,
            Instant::now() + WSS_ATTEMPT_TIMEOUT,
            move || stop_bridge.is_stopping(),
        )?;
        let result = if let Some((_, spki_sha256)) = direct_info {
            let tls_config = build_pinned_tls_config(spki_sha256)?;
            client_tls_with_config(request, stream, None, Some(Connector::Rustls(tls_config)))
                .map_err(|error| format!("failed to connect direct reverse websocket: {error}"))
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
        let mode = if direct_info.is_some() { "direct" } else { "relay" };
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
        upgrade_tx: Option<mpsc::Sender<PromotedDirectWss>>,
    ) -> Result<(), String> {
        let acknowledged = protocol.acknowledged();
        let mut remote_frame_received = already_ready;
        // Progress is sent after staging so older Workers can finish the
        // transfer first. Allow Control's 120s transfer budget before staging.
        let mut ready_deadline = Instant::now() + Duration::from_secs(180);
        let mut upgrading = false;
        // Each connection starts a fresh Frame/Envelope stream and sequence;
        // never replay raw DATA from the previous physical transport.
        let mut sent_through = initial_sent_through;
        let mut heartbeat = WssHeartbeat::new(Instant::now());
        let upgrade_in_flight = Arc::new(AtomicBool::new(false));
        while !bridge.is_stopping() {
            if !remote_frame_received && Instant::now() >= ready_deadline {
                return Err("reverse Ready timed out".to_string());
            }
            if self.reconnect_requested.swap(false, Ordering::SeqCst) {
                return Err("reverse reconnect requested".to_string());
            }
            if let Some(token) = heartbeat.tick(Instant::now())? {
                self.send_wss_with_bridge(&bridge, &mut socket, Message::Ping(token.into()))
                    .map_err(|error| error.to_string())?;
            }
            self.flush_wss_responses_with_bridge(&bridge, &mut socket, acknowledged, &mut sent_through)?;
            match socket.read() {
                Ok(Message::Binary(frame)) => {
                    if let Some(response) = bridge.accept_inbound(&frame)? {
                        if acknowledged {
                            bridge.requeue_front(response)?;
                        } else if let Err(error) =
                            self.send_wss_with_bridge(
                                &bridge,
                                &mut socket,
                                Message::Binary(response.clone().into()),
                            )
                        {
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
                        super::state::write_connection(
                            &self.paths,
                            generation,
                            "connected",
                            Some("wss"),
                            None,
                        )?;
                    } else if let Some(data) = text.as_str().strip_prefix("DSR2:state:") {
                        if !protocol.supports_state() {
                            return Err("controller sent state without reverse WSS v3".to_string());
                        }
                        if self.accept_control_state(generation, "wss", data)? {
                            return Ok(());
                        }
                        if !upgrading {
                            upgrading = true;
                            ready_deadline = Instant::now() + super::UPGRADE_READY_TIMEOUT;
                        }
                    } else if let Some(data) = text.as_str().strip_prefix("DSR2:ctrl:") {
                        if !protocol.supports_control() {
                            return Err("controller sent ctrl without reverse WSS v4".to_string());
                        }
                        if !is_direct
                            && let Some(tx) = upgrade_tx.as_ref()
                        {
                            self.handle_control_frame(
                                data,
                                heartbeat.last_rtt(),
                                tx.clone(),
                                Arc::clone(&upgrade_in_flight),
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
        Ok(())
    }

    fn handle_control_frame(
        &self,
        data: &str,
        relay_rtt: Option<Duration>,
        upgrade_tx: mpsc::Sender<PromotedDirectWss>,
        upgrade_in_flight: Arc<AtomicBool>,
    ) {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(data) else {
            return;
        };
        if value.get("type").and_then(|v| v.as_str()) != Some("endpoints") {
            // Forward-compatibility: ignore unknown control message types.
            return;
        }
        let Ok(mut announcement) = serde_json::from_value::<DirectEndpointsAnnouncement>(value) else {
            return;
        };
        let now = Instant::now();
        {
            let Ok(mut policy) = self.direct_policy.lock() else {
                return;
            };
            if policy.in_cooldown(now) {
                return;
            }
            announcement
                .candidates
                .retain(|candidate| !policy.is_blacklisted(&candidate.url, now));
            if announcement.candidates.is_empty() {
                return;
            }
            if upgrade_in_flight.swap(true, Ordering::SeqCst) {
                return;
            }
            policy.mark_attempt(now);
        }

        let connector = self.clone();
        thread::spawn(move || {
            let _reset = ResetAtomicBoolOnDrop(Arc::clone(&upgrade_in_flight));
            let stop = Arc::new(AtomicBool::new(false));
            let Some(winner) = probe_candidates(&announcement, stop) else {
                return;
            };
            if !DirectUpgradePolicy::should_upgrade(relay_rtt, winner.rtt, false) {
                return;
            }
            if connector.bridge.is_stopping() {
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
            let Ok((mut socket, protocol)) = connect_result else {
                candidate_bridge.close();
                return;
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
                            let _ = super::state::write_connection(
                                &connector.paths,
                                candidate_gen,
                                "connected",
                                Some("wss"),
                                None,
                            );
                            let _ = append_log(
                                &connector.paths,
                                &format!(
                                    "reverse direct upgrade ready url={} scope={} rtt={}ms generation={candidate_gen}",
                                    winner.candidate.url,
                                    winner.candidate.scope,
                                    winner.rtt.as_millis()
                                ),
                            );
                            let _ = upgrade_tx.send(PromotedDirectWss {
                                bridge: candidate_bridge,
                                connected_at: Instant::now(),
                                generation: candidate_gen,
                                protocol,
                                sent_through,
                                socket,
                                url: winner.candidate.url,
                            });
                            return;
                        } else if text.starts_with("DSR2:state:") || text.starts_with("DSR2:ctrl:") {
                            // Ignore non-terminal state/ctrl during direct candidate promotion.
                        } else if connector
                            .accept_wss_ack_with_bridge(&candidate_bridge, text.as_str(), sent_through)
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
            candidate_bridge.close();
            let _ = socket.close(None);
        });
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
                if let Err(error) =
                    self.send_wss_with_bridge(bridge, socket, Message::Binary(response.clone().into()))
                {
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

    fn send_wss_with_bridge(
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
        let token = liveness.tick(start + HEARTBEAT_INTERVAL).unwrap().unwrap();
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
