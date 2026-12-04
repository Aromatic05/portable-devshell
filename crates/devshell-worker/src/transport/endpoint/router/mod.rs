mod handshake;
mod link;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

const PENDING_DIAL_TTL: Duration = Duration::from_secs(30);
const MAX_PENDING_DIALS: usize = 16;

use serde_json::Value;
use uuid::Uuid;

use crate::transport::envelope::{Address, Envelope};
use crate::transport::packet::{Packet, RpcPacket, StreamPacket};
use crate::transport::webrtc_bridge::DirectChannelHandle;

use super::peer::{PeerScope, is_peer_liveness_ping, now_epoch_ms};

pub use link::serve_direct_peer_channel;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RouteTarget {
    Local,
    Peer { grant_id: String },
    Gateway,
}

impl RouteTarget {
    pub fn as_label(&self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Peer { .. } => "direct",
            Self::Gateway => "gateway",
        }
    }
}

struct LinkSlot {
    id: u64,
    outbound: mpsc::Sender<Envelope>,
    close: Arc<dyn Fn() + Send + Sync>,
}

struct PeerSlot {
    link: LinkSlot,
    scope: PeerScope,
}

struct RouterState {
    gateway: Option<LinkSlot>,
    peers: HashMap<String, PeerSlot>,
    pending_grants: HashMap<String, Arc<dyn Fn() + Send + Sync>>,
    revoked_grants: HashSet<String>,
}

/// Process-level shared application-layer Endpoint router for the Rust Worker.
///
/// Mirrors TypeScript `Route`'s `ports / peers / gateway` hierarchy:
/// 1. Local host delivery
/// 2. Active, verified direct Peer Route (`peers[dest.host]`) when port is within `PeerScope`
/// 3. Default Control Gateway fallback (`gateway`)
pub struct EndpointRouter {
    local_host: String,
    next_link_id: AtomicU64,
    state: Mutex<RouterState>,
    pending_dials: Mutex<HashMap<String, (Instant, DirectChannelHandle)>>,
    pending_rpc: Mutex<HashMap<String, mpsc::Sender<Result<Value, String>>>>,
    pending_streams: Mutex<HashMap<String, (String, mpsc::Sender<StreamPacket>)>>,
}

/// Outbound full-duplex Stream handle routed through `EndpointRouter`
/// (`Direct Peer > Control Gateway`).
pub struct PeerStreamHandle {
    router: Arc<EndpointRouter>,
    id: String,
    dest_host: String,
    dest_port: String,
    send_seq: u64,
    rx: mpsc::Receiver<StreamPacket>,
    closed: bool,
}

#[allow(dead_code)]
impl PeerStreamHandle {
    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn send_bytes(&mut self, bytes: Vec<u8>) -> Result<RouteTarget, String> {
        self.send_seq += 1;
        self.router.route_outbound(Envelope {
            source: Address {
                host: self.router.local_host.clone(),
                port: self.dest_port.clone(),
            },
            dest: Address {
                host: self.dest_host.clone(),
                port: self.dest_port.clone(),
            },
            packet: Packet::Stream(StreamPacket::Data {
                id: self.id.clone(),
                seq: self.send_seq,
                message: None,
                bytes: Some(bytes),
            }),
        })
    }

    pub fn send_message(&mut self, message: Value) -> Result<RouteTarget, String> {
        self.send_seq += 1;
        self.router.route_outbound(Envelope {
            source: Address {
                host: self.router.local_host.clone(),
                port: self.dest_port.clone(),
            },
            dest: Address {
                host: self.dest_host.clone(),
                port: self.dest_port.clone(),
            },
            packet: Packet::Stream(StreamPacket::Data {
                id: self.id.clone(),
                seq: self.send_seq,
                message: Some(message),
                bytes: None,
            }),
        })
    }

    pub fn finish(&self) -> Result<RouteTarget, String> {
        self.router.route_outbound(Envelope {
            source: Address {
                host: self.router.local_host.clone(),
                port: self.dest_port.clone(),
            },
            dest: Address {
                host: self.dest_host.clone(),
                port: self.dest_port.clone(),
            },
            packet: Packet::Stream(StreamPacket::Fin {
                id: self.id.clone(),
            }),
        })
    }

    pub fn recv(&self, timeout: Duration) -> Result<StreamPacket, String> {
        self.rx.recv_timeout(timeout).map_err(|err| match err {
            mpsc::RecvTimeoutError::Timeout => {
                format!("Stream {} to {}:{} timed out.", self.id, self.dest_host, self.dest_port)
            }
            mpsc::RecvTimeoutError::Disconnected => {
                format!("Stream {} to {}:{} closed.", self.id, self.dest_host, self.dest_port)
            }
        })
    }

    pub fn close(mut self) {
        self.close_internal();
    }

    fn close_internal(&mut self) {
        if self.closed {
            return;
        }
        self.closed = true;
        {
            let mut guard = self
                .router
                .pending_streams
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            guard.remove(&self.id);
        }
        let _ = self.router.route_outbound(Envelope {
            source: Address {
                host: self.router.local_host.clone(),
                port: self.dest_port.clone(),
            },
            dest: Address {
                host: self.dest_host.clone(),
                port: self.dest_port.clone(),
            },
            packet: Packet::Stream(StreamPacket::Close {
                id: self.id.clone(),
                message: None,
            }),
        });
    }
}

impl Drop for PeerStreamHandle {
    fn drop(&mut self) {
        self.close_internal();
    }
}
impl EndpointRouter {
    pub fn new(local_host: impl Into<String>) -> Self {
        Self {
            local_host: local_host.into(),
            next_link_id: AtomicU64::new(1),
            state: Mutex::new(RouterState {
                gateway: None,
                peers: HashMap::new(),
                pending_grants: HashMap::new(),
                revoked_grants: HashSet::new(),
            }),
            pending_dials: Mutex::new(HashMap::new()),
            pending_rpc: Mutex::new(HashMap::new()),
            pending_streams: Mutex::new(HashMap::new()),
        }
    }

    pub fn local_host(&self) -> &str {
        &self.local_host
    }

    pub fn store_pending_dial(&self, handle: DirectChannelHandle) -> Result<String, String> {
        let now = Instant::now();
        let dial_id = Uuid::new_v4().to_string();
        let mut guard = self
            .pending_dials
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        prune_expired_dials(&mut guard, now);
        if guard.len() >= MAX_PENDING_DIALS {
            handle.close();
            return Err("Maximum concurrent pending peer dials reached.".to_string());
        }
        guard.insert(dial_id.clone(), (now, handle));
        Ok(dial_id)
    }

    pub fn take_pending_dial(&self, dial_id: &str) -> Option<DirectChannelHandle> {
        let now = Instant::now();
        let mut guard = self
            .pending_dials
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        prune_expired_dials(&mut guard, now);
        guard.remove(dial_id).map(|(_, handle)| handle)
    }

    pub fn cancel_pending_dial(&self, dial_id: &str) -> bool {
        let now = Instant::now();
        let removed = {
            let mut guard = self
                .pending_dials
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            prune_expired_dials(&mut guard, now);
            guard.remove(dial_id)
        };
        if let Some((_, handle)) = removed {
            handle.close();
            true
        } else {
            false
        }
    }

    pub fn set_gateway(
        &self,
        outbound: mpsc::Sender<Envelope>,
        close: Arc<dyn Fn() + Send + Sync>,
    ) -> u64 {
        let id = self.next_link_id.fetch_add(1, Ordering::AcqRel);
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.gateway = Some(LinkSlot { id, outbound, close });
        id
    }

    pub fn clear_gateway(&self, link_id: u64) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.gateway.as_ref().is_some_and(|slot| slot.id == link_id) {
            state.gateway = None;
        }
    }

    pub fn has_gateway(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .gateway
            .is_some()
    }

    pub fn begin_pending_grant(
        &self,
        grant_id: &str,
        close: Arc<dyn Fn() + Send + Sync>,
    ) -> Result<(), String> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.revoked_grants.contains(grant_id) {
            return Err(format!("Peer grant {grant_id} was already revoked."));
        }
        state.pending_grants.insert(grant_id.to_string(), close);
        Ok(())
    }

    pub fn clear_pending_grant(&self, grant_id: &str) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.pending_grants.remove(grant_id);
    }

    pub fn register_peer(
        &self,
        scope: PeerScope,
        outbound: mpsc::Sender<Envelope>,
        close: Arc<dyn Fn() + Send + Sync>,
    ) -> Result<u64, String> {
        let id = self.next_link_id.fetch_add(1, Ordering::AcqRel);
        let peer_host = scope.peer_host.clone();
        let grant_id = scope.grant_id.clone();
        let replaced = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if state.revoked_grants.contains(&grant_id) {
                return Err(format!(
                    "Peer grant {grant_id} was revoked during handshake."
                ));
            }
            state.pending_grants.remove(&grant_id);
            state.peers.insert(
                peer_host,
                PeerSlot {
                    link: LinkSlot { id, outbound, close },
                    scope,
                },
            )
        };
        if let Some(old) = replaced {
            (old.link.close)();
        }
        Ok(id)
    }

    pub fn unregister_peer(&self, peer_host: &str, link_id: u64) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state
            .peers
            .get(peer_host)
            .is_some_and(|slot| slot.link.id == link_id)
        {
            state.peers.remove(peer_host);
        }
    }

    pub fn has_peer(&self, peer_host: &str) -> bool {
        let now = now_epoch_ms();
        let expired = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            match state.peers.get(peer_host) {
                Some(slot) if !slot.scope.is_expired(now) => return true,
                Some(_) => state.peers.remove(peer_host),
                None => None,
            }
        };
        if let Some(expired) = expired {
            (expired.link.close)();
        }
        false
    }

    pub fn peer_scope(&self, peer_host: &str) -> Option<PeerScope> {
        let now = now_epoch_ms();
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state
            .peers
            .get(peer_host)
            .filter(|slot| !slot.scope.is_expired(now))
            .map(|slot| slot.scope.clone())
    }

    pub fn revoke_peer(&self, peer_host: &str, grant_id: Option<&str>) -> bool {
        let removed = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let matches = state.peers.get(peer_host).is_some_and(|slot| {
                grant_id.is_none_or(|expected| slot.scope.grant_id == expected)
            });
            if matches {
                state.peers.remove(peer_host)
            } else {
                None
            }
        };
        if let Some(slot) = removed {
            (slot.link.close)();
            true
        } else {
            false
        }
    }

    pub fn revoke_by_grant_id(&self, grant_id: &str) -> bool {
        let (pending_close, removed) = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if state.revoked_grants.len() > 1000 {
                state.revoked_grants.clear();
            }
            state.revoked_grants.insert(grant_id.to_string());
            let pending_close = state.pending_grants.remove(grant_id);
            let host = state
                .peers
                .iter()
                .find(|(_, slot)| slot.scope.grant_id == grant_id)
                .map(|(host, _)| host.clone());
            let removed = host.and_then(|h| state.peers.remove(&h));
            (pending_close, removed)
        };
        if let Some(close) = &pending_close {
            close();
        }
        if let Some(slot) = removed {
            (slot.link.close)();
            true
        } else {
            pending_close.is_some()
        }
    }

    /// Routes an outbound envelope according to `local > active scoped peer > gateway`.
    pub fn route_outbound(&self, envelope: Envelope) -> Result<RouteTarget, String> {
        if envelope.dest.host == self.local_host {
            return Ok(RouteTarget::Local);
        }

        let now = now_epoch_ms();
        let (expired, peer_candidate, gw_tx) = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let mut expired = None;
            let peer_candidate = match state.peers.get(&envelope.dest.host) {
                Some(slot) if slot.scope.is_expired(now) => {
                    expired = state.peers.remove(&envelope.dest.host);
                    None
                }
                Some(slot)
                    if slot.scope.allows_port(&envelope.dest.port)
                        || is_peer_liveness_ping(&envelope) =>
                {
                    Some((
                        slot.link.id,
                        slot.scope.grant_id.clone(),
                        slot.link.outbound.clone(),
                    ))
                }
                Some(_) => None,
                None => None,
            };
            let gw_tx = state.gateway.as_ref().map(|slot| slot.outbound.clone());
            (expired, peer_candidate, gw_tx)
        };
        if let Some(expired) = expired {
            (expired.link.close)();
        }
        if let Some((link_id, grant_id, tx)) = peer_candidate {
            if tx.send(envelope.clone()).is_ok() {
                return Ok(RouteTarget::Peer { grant_id });
            }
            self.unregister_peer(&envelope.dest.host, link_id);
        }
        if let Some(tx) = gw_tx {
            if tx.send(envelope.clone()).is_ok() {
                return Ok(RouteTarget::Gateway);
            }
        }

        Err(format!(
            "No route for {}:{}.",
            envelope.dest.host, envelope.dest.port
        ))
    }

    /// Sends an RPC request to `dest_host:dest_port` using `route_outbound`
    /// (direct Peer Route when available, otherwise Control Gateway).
    pub fn call_rpc(
        &self,
        dest_host: &str,
        dest_port: &str,
        method: &str,
        message: Option<Value>,
        timeout: Duration,
    ) -> Result<(RouteTarget, Value), String> {
        let id = Uuid::new_v4().to_string();
        let (reply_tx, reply_rx) = mpsc::channel();
        {
            let mut guard = self.pending_rpc.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(id.clone(), reply_tx);
        }

        let target = match self.route_outbound(Envelope {
            source: Address {
                host: self.local_host.clone(),
                port: dest_port.to_string(),
            },
            dest: Address {
                host: dest_host.to_string(),
                port: dest_port.to_string(),
            },
            packet: Packet::Rpc(RpcPacket::Request {
                id: id.clone(),
                method: method.to_string(),
                message,
            }),
        }) {
            Ok(target) => target,
            Err(err) => {
                let mut guard = self.pending_rpc.lock().unwrap_or_else(|e| e.into_inner());
                guard.remove(&id);
                return Err(err);
            }
        };

        let result = match reply_rx.recv_timeout(timeout) {
            Ok(reply) => reply,
            Err(mpsc::RecvTimeoutError::Timeout) => Err(format!(
                "RPC {method} to {dest_host}:{dest_port} timed out."
            )),
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(format!(
                "RPC {method} to {dest_host}:{dest_port} closed before reply."
            )),
        };
        {
            let mut guard = self.pending_rpc.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(&id);
        }
        result.map(|val| (target, val))
    }

    pub fn resolve_rpc_reply(&self, packet: &RpcPacket) -> bool {
        match packet {
            RpcPacket::Reply { id, message } => {
                let tx = self
                    .pending_rpc
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(id);
                if let Some(tx) = tx {
                    let _ = tx.send(Ok(message.clone().unwrap_or(Value::Null)));
                    return true;
                }
                false
            }
            RpcPacket::Error { id, error } => {
                let tx = self
                    .pending_rpc
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(id);
                if let Some(tx) = tx {
                    let _ = tx.send(Err(error.message.clone()));
                    return true;
                }
                false
            }
            _ => false,
        }
    }

    /// Opens a full-duplex outbound Stream to `dest_host:dest_port` using
    /// `route_outbound` (`Direct Peer > Control Gateway`).
    #[allow(dead_code)]
    pub fn open_stream(
        self: &Arc<Self>,
        dest_host: &str,
        dest_port: &str,
        name: &str,
        message: Option<Value>,
    ) -> Result<(RouteTarget, PeerStreamHandle), String> {
        let id = Uuid::new_v4().to_string();
        let (tx, rx) = mpsc::channel();
        {
            let mut guard = self
                .pending_streams
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            guard.insert(id.clone(), (dest_host.to_string(), tx));
        }
        let target = match self.route_outbound(Envelope {
            source: Address {
                host: self.local_host.clone(),
                port: dest_port.to_string(),
            },
            dest: Address {
                host: dest_host.to_string(),
                port: dest_port.to_string(),
            },
            packet: Packet::Stream(StreamPacket::Open {
                id: id.clone(),
                name: name.to_string(),
                message,
            }),
        }) {
            Ok(target) => target,
            Err(err) => {
                let mut guard = self
                    .pending_streams
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                guard.remove(&id);
                return Err(err);
            }
        };
        Ok((
            target,
            PeerStreamHandle {
                router: Arc::clone(self),
                id,
                dest_host: dest_host.to_string(),
                dest_port: dest_port.to_string(),
                send_seq: 0,
                rx,
                closed: false,
            },
        ))
    }

    /// Delivers an inbound `StreamPacket` to a matching outbound `PeerStreamHandle`.
    pub fn resolve_stream_packet(&self, source_host: &str, packet: &StreamPacket) -> bool {
        let (id, terminal) = match packet {
            StreamPacket::Open { .. } => return false,
            StreamPacket::Data { id, .. } | StreamPacket::Fin { id } => (id.as_str(), false),
            StreamPacket::Close { id, .. } | StreamPacket::Cancel { id, .. } => (id.as_str(), true),
        };
        let tx = {
            let mut guard = self
                .pending_streams
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let matches_host = guard
                .get(id)
                .is_some_and(|(expected_host, _)| expected_host == source_host);
            if !matches_host {
                return false;
            }
            if terminal {
                guard.remove(id).map(|(_, tx)| tx)
            } else {
                guard.get(id).map(|(_, tx)| tx.clone())
            }
        };
        if let Some(tx) = tx {
            let _ = tx.send(packet.clone());
            return true;
        }
        false
    }
}

fn prune_expired_dials(
    dials: &mut HashMap<String, (Instant, DirectChannelHandle)>,
    now: Instant,
) {
    let expired: Vec<String> = dials
        .iter()
        .filter_map(|(id, (created, _))| {
            (now.saturating_duration_since(*created) >= PENDING_DIAL_TTL).then_some(id.clone())
        })
        .collect();
    for id in expired {
        if let Some((_, handle)) = dials.remove(&id) {
            handle.close();
        }
    }
}
