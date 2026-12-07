mod handshake;
mod link;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

const PENDING_DIAL_TTL: Duration = Duration::from_secs(30);
const MAX_PENDING_DIALS: usize = 16;
const MAX_REVOKED_GRANTS: usize = 1000;

use serde_json::Value;
use uuid::Uuid;

use crate::transport::envelope::{Address, Envelope};
use crate::transport::packet::{Packet, RpcPacket, StreamError, StreamPacket};
use crate::transport::webrtc_bridge::DirectChannelHandle;

use super::peer::{PeerScope, is_peer_liveness_ping, now_epoch_ms};
use super::secure::{SecurePeer, VerifiedCredential};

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
    revoked_grant_order: VecDeque<String>,
}

struct PendingDialTable {
    entries: HashMap<String, (Instant, DirectChannelHandle)>,
    ttl: Duration,
    reaper_running: bool,
    shutdown: bool,
}

struct PendingRpcEntry {
    expected_host: String,
    expected_port: String,
    link_id: Option<u64>,
    tx: mpsc::Sender<Result<Value, String>>,
}

struct PendingStreamEntry {
    expected_host: String,
    expected_port: String,
    link_id: u64,
    tx: mpsc::Sender<StreamPacket>,
}

/// Process-level shared application-layer Endpoint router for the Rust Worker.
///
/// Mirrors TypeScript `Route`'s `ports / peers / gateway` hierarchy:
/// 1. Local host delivery
/// 2. Active, verified direct Peer Route (`peers[dest.host]`) when the link is live
/// 3. Default Control Gateway fallback (`gateway`)
type SecureWaker = Mutex<Option<(u64, Arc<dyn Fn() + Send + Sync>)>>;
type RoutedChannel = (u64, mpsc::Sender<Envelope>);

pub struct EndpointRouter {
    local_host: String,
    management_host: String,
    secure: Mutex<SecurePeer>,
    secure_waker: SecureWaker,
    next_link_id: AtomicU64,
    state: Mutex<RouterState>,
    pending_dials: Arc<(Mutex<PendingDialTable>, Condvar)>,
    pending_rpc: Mutex<HashMap<String, PendingRpcEntry>>,
    pending_streams: Mutex<HashMap<String, PendingStreamEntry>>,
}

impl Drop for EndpointRouter {
    fn drop(&mut self) {
        let handles: Vec<DirectChannelHandle> = {
            let (lock, cv) = &*self.pending_dials;
            let mut table = lock.lock().unwrap_or_else(|e| e.into_inner());
            table.shutdown = true;
            cv.notify_all();
            table.entries.drain().map(|(_, (_, h))| h).collect()
        };
        for handle in handles {
            handle.close();
        }
    }
}

/// Outbound full-duplex Stream handle pinned to the specific transport link
/// (`Direct Peer` or `Control Gateway`) selected at `open_stream` time.
/// Established streams never silently migrate across links; if the pinned link
/// closes, subsequent sends fail explicitly and `recv` receives a Cancel packet.
pub struct PeerStreamHandle {
    router: Arc<EndpointRouter>,
    id: String,
    dest_host: String,
    dest_port: String,
    link_id: u64,
    route_target: RouteTarget,
    outbound: mpsc::Sender<Envelope>,
    send_seq: u64,
    rx: mpsc::Receiver<StreamPacket>,
    closed: bool,
}

#[allow(dead_code)]
impl PeerStreamHandle {
    pub fn id(&self) -> &str {
        &self.id
    }

    fn send_pinned(&self, packet: StreamPacket) -> Result<RouteTarget, String> {
        if self.closed {
            return Err(format!(
                "Stream {} to {}:{} is already closed.",
                self.id, self.dest_host, self.dest_port
            ));
        }
        if !self.router.is_link_active(self.link_id) {
            return Err(format!(
                "Pinned {} link for stream {} to {}:{} is no longer active.",
                self.route_target.as_label(),
                self.id,
                self.dest_host,
                self.dest_port
            ));
        }
        let plain = Envelope {
            source: Address {
                host: self.router.local_host.clone(),
                port: self.dest_port.clone(),
            },
            dest: Address {
                host: self.dest_host.clone(),
                port: self.dest_port.clone(),
            },
            packet: Packet::Stream(packet),
        };
        let protected = self.router.protect(plain.clone())?;
        self.outbound
            .send(protected.clone())
            .map(|()| self.route_target.clone())
            .map_err(|_| {
                self.router.rollback_send(&protected, Some(&plain));
                format!(
                    "Pinned {} link for stream {} to {}:{} closed.",
                    self.route_target.as_label(),
                    self.id,
                    self.dest_host,
                    self.dest_port
                )
            })
    }

    pub fn send_bytes(&mut self, bytes: Vec<u8>) -> Result<RouteTarget, String> {
        self.send_seq += 1;
        self.send_pinned(StreamPacket::Data {
            id: self.id.clone(),
            seq: self.send_seq,
            message: None,
            bytes: Some(bytes),
        })
    }

    pub fn send_message(&mut self, message: Value) -> Result<RouteTarget, String> {
        self.send_seq += 1;
        self.send_pinned(StreamPacket::Data {
            id: self.id.clone(),
            seq: self.send_seq,
            message: Some(message),
            bytes: None,
        })
    }

    pub fn finish(&self) -> Result<RouteTarget, String> {
        self.send_pinned(StreamPacket::Fin {
            id: self.id.clone(),
        })
    }

    pub fn recv(&self, timeout: Duration) -> Result<StreamPacket, String> {
        self.rx.recv_timeout(timeout).map_err(|err| match err {
            mpsc::RecvTimeoutError::Timeout => {
                format!(
                    "Stream {} to {}:{} timed out.",
                    self.id, self.dest_host, self.dest_port
                )
            }
            mpsc::RecvTimeoutError::Disconnected => {
                format!(
                    "Stream {} to {}:{} closed.",
                    self.id, self.dest_host, self.dest_port
                )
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
        let envelope = Envelope {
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
        };
        if let Ok(envelope) = self.router.protect(envelope) {
            let _ = self.outbound.send(envelope);
        }
    }
}

impl Drop for PeerStreamHandle {
    fn drop(&mut self) {
        self.close_internal();
    }
}
impl EndpointRouter {
    pub fn new(local_host: impl Into<String>) -> Self {
        let local_host = local_host.into();
        let management_host = local_host
            .strip_suffix("-worker")
            .unwrap_or(&local_host)
            .to_string();
        Self {
            secure: Mutex::new(SecurePeer::new(local_host.clone())),
            secure_waker: Mutex::new(None),
            local_host,
            management_host,
            next_link_id: AtomicU64::new(1),
            state: Mutex::new(RouterState {
                gateway: None,
                peers: HashMap::new(),
                pending_grants: HashMap::new(),
                revoked_grants: HashSet::new(),
                revoked_grant_order: VecDeque::new(),
            }),
            pending_dials: Arc::new((
                Mutex::new(PendingDialTable {
                    entries: HashMap::new(),
                    ttl: PENDING_DIAL_TTL,
                    reaper_running: false,
                    shutdown: false,
                }),
                Condvar::new(),
            )),
            pending_rpc: Mutex::new(HashMap::new()),
            pending_streams: Mutex::new(HashMap::new()),
        }
    }

    pub fn local_host(&self) -> &str {
        &self.local_host
    }

    pub(super) fn set_secure_waker(&self, link_id: u64, waker: Arc<dyn Fn() + Send + Sync>) {
        let mut guard = self.secure_waker.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some((link_id, waker));
    }

    pub(super) fn clear_secure_waker(&self, link_id: u64) {
        let mut guard = self.secure_waker.lock().unwrap_or_else(|e| e.into_inner());
        if guard.as_ref().is_some_and(|(id, _)| *id == link_id) {
            *guard = None;
        }
    }

    fn wake_secure(&self) {
        let waker = self
            .secure_waker
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|(_, waker)| Arc::clone(waker));
        if let Some(waker) = waker {
            waker();
        }
    }

    pub(super) fn configure_trust(&self, key: &str) -> Result<String, String> {
        let public_key = {
            let mut secure = self
                .secure
                .lock()
                .map_err(|_| "Secure peer state poisoned.")?;
            secure.set_authority(key)?;
            secure.public_key()
        };
        self.wake_secure();
        Ok(public_key)
    }

    pub(super) fn install_credential(&self, token: &str) -> Result<(), String> {
        self.secure
            .lock()
            .map_err(|_| "Secure peer state poisoned.")?
            .install(token)?;
        self.wake_secure();
        Ok(())
    }

    pub(super) fn revoke_credential(
        &self,
        grant_id: &str,
        expires_at: Option<u64>,
    ) -> Result<(), String> {
        self.secure
            .lock()
            .map_err(|_| "Secure peer state poisoned.")?
            .revoke(grant_id, expires_at);
        self.wake_secure();
        Ok(())
    }

    pub(super) fn protect(&self, envelope: Envelope) -> Result<Envelope, String> {
        if envelope.dest.host == self.management_host
            || envelope.dest.host == self.local_host
            || matches!(envelope.packet, Packet::Secure(_))
            || is_peer_liveness_ping(&envelope)
        {
            return Ok(envelope);
        }
        self.secure
            .lock()
            .map_err(|_| "Secure peer state poisoned.")?
            .seal(envelope)
    }

    pub(super) fn rollback_send(&self, outer: &Envelope, inner: Option<&Envelope>) {
        if let Ok(mut secure) = self.secure.lock() {
            secure.rollback_send(outer, inner);
        }
    }

    pub(super) fn open_secure(
        &self,
        envelope: Envelope,
    ) -> Result<(Option<Envelope>, Option<Envelope>, VerifiedCredential), String> {
        if envelope.source.host == self.management_host || envelope.source.host == self.local_host {
            return Err("Reserved management identity cannot be a secure peer.".into());
        }
        let init_sid = match &envelope.packet {
            Packet::Secure(packet) => match &packet.body {
                crate::transport::packet::SecureBody::Init { session_id, .. } => {
                    Some(session_id.clone())
                }
                crate::transport::packet::SecureBody::Record { .. } => None,
            },
            _ => None,
        };
        let (result, expiry_changed) = {
            let mut secure = self
                .secure
                .lock()
                .map_err(|_| "Secure peer state poisoned.")?;
            let prev_expiry = secure.next_expiry();
            let (inner, credential) = secure.open(envelope)?;
            let ack = match init_sid.as_deref() {
                Some(sid) => secure.seal_ack(sid).ok().flatten(),
                None => None,
            };
            let next_expiry = secure.next_expiry();
            ((inner, ack, credential), prev_expiry != next_expiry)
        };
        if expiry_changed || init_sid.is_some() {
            self.wake_secure();
        }
        Ok(result)
    }

    pub(super) fn next_secure_poll(&self) -> Option<Duration> {
        self.secure
            .lock()
            .ok()?
            .next_expiry()
            .map(|deadline| Duration::from_millis(deadline.saturating_sub(now_epoch_ms()).max(1)))
    }

    pub(super) fn credential_active(&self, id: &str) -> bool {
        self.secure.lock().is_ok_and(|secure| secure.is_active(id))
    }

    /// Only operations bound to an invalidated signed lease are ended. Never
    /// close a physical route or fail unrelated requests on that route.
    pub(super) fn reap_secure(&self, rpc: &crate::capability::rpc::router::RpcRouter) {
        let invalidated = match self.secure.lock() {
            Ok(mut secure) => secure.take_invalidated(),
            Err(_) => return,
        };
        for (key, conversation) in invalidated {
            let (local, peer) = if key.first.host == self.local_host {
                (&key.first, &key.second)
            } else {
                (&key.second, &key.first)
            };
            if conversation.origin != self.local_host {
                if key.protocol == "rpc" {
                    let owner = (
                        peer.host.clone(),
                        peer.port.clone(),
                        local.port.clone(),
                        conversation.grant_id,
                    );
                    let _ = rpc.cancel_request(&key.id, Some(&owner));
                }
                // Inbound streams are reaped by their owning event loop.
                continue;
            }
            let reason = "Peer authorization expired or was revoked.";
            if key.protocol == "rpc" {
                let mut pending = self.pending_rpc.lock().unwrap_or_else(|e| e.into_inner());
                if pending
                    .get(&key.id)
                    .is_some_and(|e| e.expected_host == peer.host && e.expected_port == peer.port)
                    && let Some(entry) = pending.remove(&key.id)
                {
                    let _ = entry.tx.send(Err(reason.into()));
                }
            } else {
                let mut pending = self
                    .pending_streams
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if pending
                    .get(&key.id)
                    .is_some_and(|e| e.expected_host == peer.host && e.expected_port == peer.port)
                    && let Some(entry) = pending.remove(&key.id)
                {
                    let _ = entry.tx.send(StreamPacket::Cancel {
                        id: key.id,
                        error: Some(StreamError {
                            message: reason.into(),
                            code: Some("transport.credentialInvalidated".into()),
                            details: None,
                            retryable: Some(false),
                        }),
                    });
                }
            }
        }
    }

    pub(super) fn forward_secure(
        &self,
        mut envelope: Envelope,
        incoming: u64,
    ) -> Result<(), String> {
        let Packet::Secure(packet) = &mut envelope.packet else {
            return Err("Expected secure packet.".into());
        };
        if packet.hops == 0 || envelope.dest.host == "*" {
            return Err("Invalid secure route.".into());
        }
        packet.hops -= 1;
        self.route_outbound_with_link(
            envelope,
            |id, tx, envelope| id != incoming && tx.send(envelope.clone()).is_ok(),
            Some(incoming),
        )?;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn set_pending_dial_ttl_for_test(&self, ttl: Duration) {
        let (lock, cv) = &*self.pending_dials;
        let mut table = lock.lock().unwrap_or_else(|e| e.into_inner());
        table.ttl = ttl;
        cv.notify_all();
    }

    #[cfg(test)]
    pub(crate) fn pending_dial_count(&self) -> usize {
        let (lock, _) = &*self.pending_dials;
        lock.lock().unwrap_or_else(|e| e.into_inner()).entries.len()
    }

    pub fn store_pending_dial(&self, handle: DirectChannelHandle) -> Result<String, String> {
        let now = Instant::now();
        let dial_id = Uuid::new_v4().to_string();
        let (expired, spawn_reaper) = {
            let (lock, cv) = &*self.pending_dials;
            let mut table = lock.lock().unwrap_or_else(|e| e.into_inner());
            let expired = take_expired_dials(&mut table, now);
            if table.entries.len() >= MAX_PENDING_DIALS {
                drop(table);
                for h in expired {
                    h.close();
                }
                handle.close();
                return Err("Maximum concurrent pending peer dials reached.".to_string());
            }
            table.entries.insert(dial_id.clone(), (now, handle));
            let spawn = !table.reaper_running && !table.shutdown;
            if spawn {
                table.reaper_running = true;
            }
            cv.notify_all();
            (expired, spawn)
        };
        for h in expired {
            h.close();
        }
        if spawn_reaper {
            let dials = Arc::clone(&self.pending_dials);
            let _ = thread::Builder::new()
                .name("peer-dial-reaper".to_string())
                .spawn(move || run_pending_dial_reaper(dials));
        }
        Ok(dial_id)
    }

    pub fn take_pending_dial(&self, dial_id: &str) -> Option<DirectChannelHandle> {
        let now = Instant::now();
        let (expired, taken) = {
            let (lock, cv) = &*self.pending_dials;
            let mut table = lock.lock().unwrap_or_else(|e| e.into_inner());
            let expired = take_expired_dials(&mut table, now);
            let taken = table.entries.remove(dial_id).map(|(_, handle)| handle);
            cv.notify_all();
            (expired, taken)
        };
        for h in expired {
            h.close();
        }
        taken
    }

    pub fn cancel_pending_dial(&self, dial_id: &str) -> bool {
        let now = Instant::now();
        let (expired, removed) = {
            let (lock, cv) = &*self.pending_dials;
            let mut table = lock.lock().unwrap_or_else(|e| e.into_inner());
            let expired = take_expired_dials(&mut table, now);
            let removed = table.entries.remove(dial_id);
            cv.notify_all();
            (expired, removed)
        };
        for h in expired {
            h.close();
        }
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
        let replaced = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.gateway.replace(LinkSlot {
                id,
                outbound,
                close,
            })
        };
        if let Some(old) = replaced {
            self.fail_link_dependents(old.id, "Control gateway link replaced.");
        }
        id
    }

    pub fn clear_gateway(&self, link_id: u64) {
        let cleared = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if state
                .gateway
                .as_ref()
                .is_some_and(|slot| slot.id == link_id)
            {
                state.gateway = None;
                true
            } else {
                false
            }
        };
        if cleared {
            self.fail_link_dependents(link_id, "Control gateway link closed.");
        }
    }

    pub fn has_gateway(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .gateway
            .is_some()
    }

    pub fn is_grant_revoked(&self, grant_id: &str) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .revoked_grants
            .contains(grant_id)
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
                    link: LinkSlot {
                        id,
                        outbound,
                        close,
                    },
                    scope,
                },
            )
        };
        if let Some(old) = replaced {
            (old.link.close)();
            self.fail_link_dependents(old.link.id, "Direct peer link replaced.");
        }
        Ok(id)
    }

    pub fn unregister_peer(&self, peer_host: &str, link_id: u64) {
        let removed = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if state
                .peers
                .get(peer_host)
                .is_some_and(|slot| slot.link.id == link_id)
            {
                state.peers.remove(peer_host)
            } else {
                None
            }
        };
        if removed.is_some() {
            self.fail_link_dependents(link_id, "Direct peer link closed.");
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
            self.fail_link_dependents(expired.link.id, "Direct peer grant expired.");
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
            self.fail_link_dependents(slot.link.id, "Direct peer link revoked.");
            true
        } else {
            false
        }
    }

    pub fn revoke_by_grant_id(&self, grant_id: &str) -> bool {
        let (pending_close, removed) = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if state.revoked_grants.insert(grant_id.to_string()) {
                state.revoked_grant_order.push_back(grant_id.to_string());
                while state.revoked_grant_order.len() > MAX_REVOKED_GRANTS {
                    if let Some(oldest) = state.revoked_grant_order.pop_front() {
                        state.revoked_grants.remove(&oldest);
                    }
                }
            }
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
            self.fail_link_dependents(slot.link.id, "Direct peer grant revoked.");
            true
        } else {
            pending_close.is_some()
        }
    }

    fn is_link_active(&self, link_id: u64) -> bool {
        let now = now_epoch_ms();
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state
            .gateway
            .as_ref()
            .is_some_and(|slot| slot.id == link_id)
            || state
                .peers
                .values()
                .any(|slot| slot.link.id == link_id && !slot.scope.is_expired(now))
    }

    fn fail_link_dependents(&self, link_id: u64, reason: &str) {
        let failed_rpcs: Vec<mpsc::Sender<Result<Value, String>>> = {
            let mut guard = self.pending_rpc.lock().unwrap_or_else(|e| e.into_inner());
            let ids: Vec<String> = guard
                .iter()
                .filter_map(|(id, entry)| (entry.link_id == Some(link_id)).then_some(id.clone()))
                .collect();
            ids.into_iter()
                .filter_map(|id| guard.remove(&id).map(|entry| entry.tx))
                .collect()
        };
        for tx in failed_rpcs {
            let _ = tx.send(Err(reason.to_string()));
        }

        let failed_streams: Vec<(String, mpsc::Sender<StreamPacket>)> = {
            let mut guard = self
                .pending_streams
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let ids: Vec<String> = guard
                .iter()
                .filter_map(|(id, entry)| (entry.link_id == link_id).then_some(id.clone()))
                .collect();
            ids.into_iter()
                .filter_map(|id| guard.remove(&id).map(|entry| (id, entry.tx)))
                .collect()
        };
        for (id, tx) in failed_streams {
            let _ = tx.send(StreamPacket::Cancel {
                id,
                error: Some(StreamError {
                    message: reason.to_string(),
                    code: Some("transport.linkClosed".to_string()),
                    details: None,
                    retryable: Some(true),
                }),
            });
        }
    }

    fn route_outbound_with_link(
        &self,
        envelope: Envelope,
        mut send: impl FnMut(u64, &mpsc::Sender<Envelope>, &Envelope) -> bool,
        incoming: Option<u64>,
    ) -> Result<(RouteTarget, Option<RoutedChannel>), String> {
        if envelope.dest.host == self.local_host {
            return Ok((RouteTarget::Local, None));
        }

        let plain = envelope;
        let already_secure = matches!(plain.packet, Packet::Secure(_));
        let now = now_epoch_ms();
        let (expired, peer_candidate, gw_candidate) = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let mut expired = None;
            let will_be_secure = already_secure
                || (plain.dest.host != self.management_host
                    && plain.dest.host != self.local_host
                    && !is_peer_liveness_ping(&plain));
            let peer_candidate = match state.peers.get(&plain.dest.host) {
                Some(slot) if slot.scope.is_expired(now) => {
                    expired = state.peers.remove(&plain.dest.host);
                    None
                }
                Some(slot)
                    if Some(slot.link.id) != incoming
                        && (will_be_secure || is_peer_liveness_ping(&plain)) =>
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
            let gw_candidate = state
                .gateway
                .as_ref()
                .filter(|slot| Some(slot.id) != incoming)
                .map(|slot| (slot.id, slot.outbound.clone()));
            (expired, peer_candidate, gw_candidate)
        };
        if let Some(expired) = expired {
            (expired.link.close)();
            self.fail_link_dependents(expired.link.id, "Direct peer grant expired.");
        }
        if peer_candidate.is_none() && gw_candidate.is_none() {
            return Err(format!(
                "No route for {}:{}.",
                plain.dest.host, plain.dest.port
            ));
        }
        let envelope = self.protect(plain.clone())?;
        if let Some((link_id, grant_id, tx)) = peer_candidate {
            if send(link_id, &tx, &envelope) {
                return Ok((RouteTarget::Peer { grant_id }, Some((link_id, tx))));
            }
            self.unregister_peer(&envelope.dest.host, link_id);
        }
        if let Some((link_id, tx)) = gw_candidate
            && send(link_id, &tx, &envelope)
        {
            return Ok((RouteTarget::Gateway, Some((link_id, tx))));
        }
        if !already_secure && matches!(envelope.packet, Packet::Secure(_)) {
            self.rollback_send(&envelope, Some(&plain));
        }

        Err(format!(
            "No route for {}:{}.",
            plain.dest.host, plain.dest.port
        ))
    }

    /// Routes an outbound envelope according to `local > active scoped peer > gateway`.
    #[allow(dead_code)]
    pub fn route_outbound(&self, envelope: Envelope) -> Result<RouteTarget, String> {
        self.route_outbound_with_link(
            envelope,
            |_, tx, envelope| tx.send(envelope.clone()).is_ok(),
            None,
        )
        .map(|(target, _)| target)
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
            guard.insert(
                id.clone(),
                PendingRpcEntry {
                    expected_host: dest_host.to_string(),
                    expected_port: dest_port.to_string(),
                    link_id: None,
                    tx: reply_tx,
                },
            );
        }

        let (target, sent_link) = match self.route_outbound_with_link(
            Envelope {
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
            },
            |link_id, tx, envelope| {
                let mut pending = self.pending_rpc.lock().unwrap_or_else(|e| e.into_inner());
                let Some(entry) = pending.get_mut(&id) else {
                    return false;
                };
                entry.link_id = Some(link_id);
                if tx.send(envelope.clone()).is_ok() {
                    true
                } else {
                    entry.link_id = None;
                    false
                }
            },
            None,
        ) {
            Ok((target, Some(link))) => (target, link),
            Ok((RouteTarget::Local, None)) => {
                let mut guard = self.pending_rpc.lock().unwrap_or_else(|e| e.into_inner());
                guard.remove(&id);
                return Err(format!(
                    "Cannot send outbound peer RPC to local host {dest_host}."
                ));
            }
            Ok((_, None)) => {
                let mut guard = self.pending_rpc.lock().unwrap_or_else(|e| e.into_inner());
                guard.remove(&id);
                return Err(format!("No route for {dest_host}:{dest_port}."));
            }
            Err(err) => {
                let mut guard = self.pending_rpc.lock().unwrap_or_else(|e| e.into_inner());
                guard.remove(&id);
                return Err(err);
            }
        };
        let (link_id, _) = sent_link;
        // A link can retire between route selection and registration.
        // Recheck after enqueue so teardown cannot strand a pending call.
        if !self.is_link_active(link_id) {
            self.fail_link_dependents(link_id, "Transport link closed.");
        }

        let result = match reply_rx.recv_timeout(timeout) {
            Ok(reply) => reply,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if let Ok(mut secure) = self.secure.lock() {
                    secure.forget_rpc(&id, dest_host, dest_port);
                }
                Err(format!(
                    "RPC {method} to {dest_host}:{dest_port} timed out."
                ))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                if let Ok(mut secure) = self.secure.lock() {
                    secure.forget_rpc(&id, dest_host, dest_port);
                }
                Err(format!(
                    "RPC {method} to {dest_host}:{dest_port} closed before reply."
                ))
            }
        };
        {
            let mut guard = self.pending_rpc.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(&id);
        }
        result.map(|val| (target, val))
    }

    pub fn resolve_rpc_reply(&self, link_id: u64, source: &Address, packet: &RpcPacket) -> bool {
        let (id, outcome) = match packet {
            RpcPacket::Reply { id, message } => {
                (id.as_str(), Ok(message.clone().unwrap_or(Value::Null)))
            }
            RpcPacket::Error { id, error } => (id.as_str(), Err(error.message.clone())),
            _ => return false,
        };
        let tx = {
            let mut guard = self.pending_rpc.lock().unwrap_or_else(|e| e.into_inner());
            let matches_source = guard.get(id).is_some_and(|entry| {
                entry.expected_host == source.host
                    && entry.expected_port == source.port
                    && entry.link_id == Some(link_id)
            });
            if !matches_source {
                return false;
            }
            guard.remove(id).map(|entry| entry.tx)
        };
        if let Some(tx) = tx {
            let _ = tx.send(outcome);
            return true;
        }
        false
    }

    /// Opens a full-duplex outbound Stream to `dest_host:dest_port` pinned to the
    /// transport link chosen by `route_outbound` (`Direct Peer > Control Gateway`).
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
            guard.insert(
                id.clone(),
                PendingStreamEntry {
                    expected_host: dest_host.to_string(),
                    expected_port: dest_port.to_string(),
                    link_id: 0,
                    tx,
                },
            );
        }
        let (target, link) = match self.route_outbound_with_link(
            Envelope {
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
            },
            |link_id, tx, envelope| {
                let mut pending = self
                    .pending_streams
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let Some(entry) = pending.get_mut(&id) else {
                    return false;
                };
                entry.link_id = link_id;
                if tx.send(envelope.clone()).is_ok() {
                    true
                } else {
                    entry.link_id = 0;
                    false
                }
            },
            None,
        ) {
            Ok((target, Some(link))) => (target, link),
            Ok((RouteTarget::Local, None)) => {
                let mut guard = self
                    .pending_streams
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                guard.remove(&id);
                return Err(format!(
                    "Cannot open outbound PeerStreamHandle to local host {dest_host}."
                ));
            }
            Ok((_, None)) => {
                let mut guard = self
                    .pending_streams
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                guard.remove(&id);
                return Err(format!("No route for {dest_host}:{dest_port}."));
            }
            Err(err) => {
                let mut guard = self
                    .pending_streams
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                guard.remove(&id);
                return Err(err);
            }
        };
        let (link_id, outbound) = link;
        // Recheck after enqueue to cover retirement before registration.
        if !self.is_link_active(link_id) {
            self.fail_link_dependents(link_id, "Transport link closed.");
        }
        Ok((
            target.clone(),
            PeerStreamHandle {
                router: Arc::clone(self),
                id,
                dest_host: dest_host.to_string(),
                dest_port: dest_port.to_string(),
                link_id,
                route_target: target,
                outbound,
                send_seq: 0,
                rx,
                closed: false,
            },
        ))
    }

    /// Delivers an inbound `StreamPacket` to a matching outbound `PeerStreamHandle`.
    pub fn resolve_stream_packet(
        &self,
        link_id: u64,
        source: &Address,
        packet: &StreamPacket,
    ) -> bool {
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
            let matches_source = guard.get(id).is_some_and(|entry| {
                entry.expected_host == source.host
                    && entry.expected_port == source.port
                    && entry.link_id == link_id
            });
            if !matches_source {
                return false;
            }
            if terminal {
                guard.remove(id).map(|entry| entry.tx)
            } else {
                guard.get(id).map(|entry| entry.tx.clone())
            }
        };
        if let Some(tx) = tx {
            let _ = tx.send(packet.clone());
            return true;
        }
        false
    }
}

fn take_expired_dials(table: &mut PendingDialTable, now: Instant) -> Vec<DirectChannelHandle> {
    let ttl = table.ttl;
    let expired_ids: Vec<String> = table
        .entries
        .iter()
        .filter_map(|(id, (created, _))| {
            (now.saturating_duration_since(*created) >= ttl).then_some(id.clone())
        })
        .collect();
    expired_ids
        .into_iter()
        .filter_map(|id| table.entries.remove(&id).map(|(_, handle)| handle))
        .collect()
}

fn run_pending_dial_reaper(dials: Arc<(Mutex<PendingDialTable>, Condvar)>) {
    let (lock, cv) = &*dials;
    loop {
        let expired: Vec<DirectChannelHandle> = {
            let mut table = lock.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                if table.shutdown || table.entries.is_empty() {
                    table.reaper_running = false;
                    return;
                }
                let now = Instant::now();
                let expired = take_expired_dials(&mut table, now);
                if !expired.is_empty() {
                    break expired;
                }
                let ttl = table.ttl;
                let next_wait = table
                    .entries
                    .values()
                    .map(|(created, _)| ttl.saturating_sub(now.saturating_duration_since(*created)))
                    .min()
                    .unwrap_or(ttl);
                let (guard, _) = cv
                    .wait_timeout(table, next_wait)
                    .unwrap_or_else(|e| e.into_inner());
                table = guard;
            }
        };
        for handle in expired {
            handle.close();
        }
    }
}
