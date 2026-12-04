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
use crate::transport::packet::{Packet, RpcPacket};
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

/// Process-level shared application-layer Endpoint router for the Rust Worker.
///
/// Mirrors TypeScript `Route`'s `ports / peers / gateway` hierarchy:
/// 1. Local host delivery
/// 2. Active, verified direct Peer Route (`peers[dest.host]`) when port is within `PeerScope`
/// 3. Default Control Gateway fallback (`gateway`)
pub struct EndpointRouter {
    local_host: String,
    next_link_id: AtomicU64,
    gateway: Mutex<Option<LinkSlot>>,
    peers: Mutex<HashMap<String, PeerSlot>>,
    pending_grants: Mutex<HashMap<String, Arc<dyn Fn() + Send + Sync>>>,
    revoked_grants: Mutex<HashSet<String>>,
    pending_dials: Mutex<HashMap<String, (Instant, DirectChannelHandle)>>,
    pending_rpc: Mutex<HashMap<String, mpsc::Sender<Result<Value, String>>>>,
}

impl EndpointRouter {
    pub fn new(local_host: impl Into<String>) -> Self {
        Self {
            local_host: local_host.into(),
            next_link_id: AtomicU64::new(1),
            gateway: Mutex::new(None),
            peers: Mutex::new(HashMap::new()),
            pending_grants: Mutex::new(HashMap::new()),
            revoked_grants: Mutex::new(HashSet::new()),
            pending_dials: Mutex::new(HashMap::new()),
            pending_rpc: Mutex::new(HashMap::new()),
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
        let mut guard = self.gateway.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(LinkSlot { id, outbound, close });
        id
    }

    pub fn clear_gateway(&self, link_id: u64) {
        let mut guard = self.gateway.lock().unwrap_or_else(|e| e.into_inner());
        if guard.as_ref().is_some_and(|slot| slot.id == link_id) {
            *guard = None;
        }
    }

    pub fn has_gateway(&self) -> bool {
        self.gateway
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    pub fn begin_pending_grant(
        &self,
        grant_id: &str,
        close: Arc<dyn Fn() + Send + Sync>,
    ) -> Result<(), String> {
        let revoked = self
            .revoked_grants
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if revoked.contains(grant_id) {
            return Err(format!("Peer grant {grant_id} was already revoked."));
        }
        let mut pending = self
            .pending_grants
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        pending.insert(grant_id.to_string(), close);
        Ok(())
    }

    pub fn clear_pending_grant(&self, grant_id: &str) {
        let mut pending = self
            .pending_grants
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        pending.remove(grant_id);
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
            let revoked = self
                .revoked_grants
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if revoked.contains(&grant_id) {
                return Err(format!(
                    "Peer grant {grant_id} was revoked during handshake."
                ));
            }
            let mut pending = self
                .pending_grants
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            pending.remove(&grant_id);
            let mut guard = self.peers.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(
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
        let mut guard = self.peers.lock().unwrap_or_else(|e| e.into_inner());
        if guard
            .get(peer_host)
            .is_some_and(|slot| slot.link.id == link_id)
        {
            guard.remove(peer_host);
        }
    }

    pub fn has_peer(&self, peer_host: &str) -> bool {
        let now = now_epoch_ms();
        let mut guard = self.peers.lock().unwrap_or_else(|e| e.into_inner());
        match guard.get(peer_host) {
            Some(slot) if !slot.scope.is_expired(now) => true,
            Some(_) => {
                if let Some(expired) = guard.remove(peer_host) {
                    (expired.link.close)();
                }
                false
            }
            None => false,
        }
    }

    pub fn peer_scope(&self, peer_host: &str) -> Option<PeerScope> {
        let now = now_epoch_ms();
        let guard = self.peers.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .get(peer_host)
            .filter(|slot| !slot.scope.is_expired(now))
            .map(|slot| slot.scope.clone())
    }

    pub fn revoke_peer(&self, peer_host: &str, grant_id: Option<&str>) -> bool {
        let removed = {
            let mut guard = self.peers.lock().unwrap_or_else(|e| e.into_inner());
            let matches = guard.get(peer_host).is_some_and(|slot| {
                grant_id.is_none_or(|expected| slot.scope.grant_id == expected)
            });
            if matches {
                guard.remove(peer_host)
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
        {
            let mut revoked = self
                .revoked_grants
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if revoked.len() > 1000 {
                revoked.clear();
            }
            revoked.insert(grant_id.to_string());
        }
        let pending_close = self
            .pending_grants
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(grant_id);
        if let Some(close) = &pending_close {
            close();
        }
        let removed = {
            let mut guard = self.peers.lock().unwrap_or_else(|e| e.into_inner());
            let host = guard
                .iter()
                .find(|(_, slot)| slot.scope.grant_id == grant_id)
                .map(|(host, _)| host.clone());
            host.and_then(|h| guard.remove(&h))
        };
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
        let peer_candidate = {
            let mut guard = self.peers.lock().unwrap_or_else(|e| e.into_inner());
            match guard.get(&envelope.dest.host) {
                Some(slot) if slot.scope.is_expired(now) => {
                    if let Some(expired) = guard.remove(&envelope.dest.host) {
                        (expired.link.close)();
                    }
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
            }
        };
        if let Some((link_id, grant_id, tx)) = peer_candidate {
            if tx.send(envelope.clone()).is_ok() {
                return Ok(RouteTarget::Peer { grant_id });
            }
            self.unregister_peer(&envelope.dest.host, link_id);
        }

        let gw_tx = {
            let guard = self.gateway.lock().unwrap_or_else(|e| e.into_inner());
            guard.as_ref().map(|slot| slot.outbound.clone())
        };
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
