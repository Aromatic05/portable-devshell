use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use uuid::Uuid;

use crate::transport::envelope::{Address, Envelope, EnvelopeDecoder, encode as encode_envelope};
use crate::transport::frame::{
    Frame, FrameDecoder, FrameEvent, FrameProtocol, FrameRole, RESET_UNSUPPORTED_SERVICE,
    encode_frame,
};
use crate::transport::packet::{Packet, RpcError, RpcPacket};
use crate::transport::webrtc_bridge::{DirectChannelEvent, DirectChannelHandle, DirectChannelSender};

use super::peer::{
    PEER_AUTH_METHOD, PEER_AUTH_PORT, PEER_PING_METHOD, PeerGrant, PeerScope,
    build_peer_scope_denied_reply, check_peer_inbound_scope, compute_peer_auth_proof,
    generate_peer_nonce, is_peer_liveness_ping, now_epoch_ms, verify_peer_auth_proof,
};
use super::rpc::dispatch_rpc;
use super::stream::{
    ActiveStream, complete_stream_open, dispatch_stream, fail_stream, finish_stream_if_ready,
    stream_envelope,
};
use super::{ENVELOPE_SERVICE, EndpointContext, EndpointEvent, RECEIVE_WINDOW};

const DIRECT_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const LINK_POLL_INTERVAL: Duration = Duration::from_millis(15);

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RouteTarget {
    Local,
    Peer { grant_id: String },
    Gateway,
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
/// 2. Active, verified direct Peer Route (`peers[dest.host]`)
/// 3. Default Control Gateway fallback (`gateway`)
pub struct EndpointRouter {
    local_host: String,
    next_link_id: AtomicU64,
    gateway: Mutex<Option<LinkSlot>>,
    peers: Mutex<HashMap<String, PeerSlot>>,
    pending_grants: Mutex<HashMap<String, Arc<dyn Fn() + Send + Sync>>>,
    revoked_grants: Mutex<HashSet<String>>,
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
            pending_rpc: Mutex::new(HashMap::new()),
        }
    }

    pub fn local_host(&self) -> &str {
        &self.local_host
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

    /// Routes an outbound envelope according to `local > active verified peer > gateway`.
    pub fn route_outbound(&self, envelope: Envelope) -> Result<RouteTarget, String> {
        if envelope.dest.host == self.local_host {
            return Ok(RouteTarget::Local);
        }

        // 1. Prefer an active, non-expired direct Peer Route when the destination
        //    port is permitted by the peer's scope (or is a liveness ping).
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
            // Peer link died concurrently; remove it and fall back to gateway.
            self.unregister_peer(&envelope.dest.host, link_id);
        }

        // 2. Fallback to default Control Gateway.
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

struct DirectFrameLink {
    frame: FrameProtocol,
    frame_decoder: FrameDecoder,
    envelope_decoder: EnvelopeDecoder,
    envelope_stream: Option<u32>,
    sender: DirectChannelSender,
    pending_out: VecDeque<(Vec<u8>, usize)>,
}

impl DirectFrameLink {
    fn new(role: FrameRole, sender: DirectChannelSender) -> Self {
        Self {
            frame: FrameProtocol::new(role),
            frame_decoder: FrameDecoder::new(),
            envelope_decoder: EnvelopeDecoder::default(),
            envelope_stream: None,
            sender,
            pending_out: VecDeque::new(),
        }
    }

    fn open_envelope_stream(&mut self) -> Result<(), String> {
        let (stream_id, open_frame) = self
            .frame
            .open(ENVELOPE_SERVICE.to_string(), Vec::new(), RECEIVE_WINDOW)?;
        self.envelope_stream = Some(stream_id);
        self.send_raw_frame(&open_frame)
    }

    fn send_raw_frame(&self, frame: &Frame) -> Result<(), String> {
        let bytes = encode_frame(frame)?;
        self.sender.send(bytes)
    }

    fn queue_envelope(&mut self, envelope: &Envelope) -> Result<(), String> {
        let encoded = encode_envelope(envelope)?;
        self.pending_out.push_back((encoded, 0));
        self.flush_outbound()
    }

    fn flush_outbound(&mut self) -> Result<(), String> {
        let Some(stream_id) = self.envelope_stream else {
            return Ok(());
        };
        if !self.frame.is_accepted(stream_id) {
            return Ok(());
        }
        while let Some((data, offset)) = self.pending_out.front_mut() {
            let remaining = data.len() - *offset;
            if remaining == 0 {
                self.pending_out.pop_front();
                continue;
            }
            let Some((written, frame)) = self
                .frame
                .next_data_frame(stream_id, &data[*offset..])?
            else {
                break;
            };
            *offset += written;
            let done = *offset >= data.len();
            if done {
                self.pending_out.pop_front();
            }
            self.send_raw_frame(&frame)?;
        }
        Ok(())
    }

    fn feed_bytes(&mut self, data: &[u8]) -> Result<Vec<Envelope>, String> {
        let frames = self.frame_decoder.push(data)?;
        let mut envelopes = Vec::new();
        for frame in frames {
            match self.frame.accept_frame(frame)? {
                Some(FrameEvent::Open {
                    stream_id, service, ..
                }) => {
                    if service != ENVELOPE_SERVICE || self.envelope_stream.is_some() {
                        let reset = self.frame.reject_open(
                            stream_id,
                            RESET_UNSUPPORTED_SERVICE,
                            format!("Unsupported Endpoint service {service}."),
                        )?;
                        self.send_raw_frame(&reset)?;
                        return Err(format!("Unsupported Endpoint service {service}."));
                    }
                    self.envelope_stream = Some(stream_id);
                    let window = self.frame.accept_open(stream_id, RECEIVE_WINDOW)?;
                    self.send_raw_frame(&window)?;
                }
                Some(FrameEvent::Data { stream_id }) => {
                    if Some(stream_id) != self.envelope_stream {
                        return Err("DATA received outside the Envelope stream.".to_string());
                    }
                    while let Some(chunk) = self.frame.read_data(stream_id)? {
                        let byte_len =
                            u32::try_from(chunk.len()).map_err(|err| err.to_string())?;
                        envelopes.extend(self.envelope_decoder.push(&chunk)?);
                        if let Some(window) = self.frame.consume(stream_id, byte_len)? {
                            self.send_raw_frame(&window)?;
                        }
                    }
                }
                Some(FrameEvent::Fin { stream_id }) if Some(stream_id) == self.envelope_stream => {
                    return Err("Envelope stream closed.".to_string());
                }
                Some(FrameEvent::Reset {
                    stream_id, message, ..
                }) if Some(stream_id) == self.envelope_stream => {
                    return Err(message);
                }
                Some(_) | None => {}
            }
        }
        self.flush_outbound()?;
        Ok(envelopes)
    }
}

/// Runs a direct peer WebRTC DataChannel end-to-end:
/// 1. Waits for DataChannel `Open`
/// 2. Opens or accepts Frame `envelope` stream
/// 3. Performs mutual HMAC-SHA256 `transport.peer.auth` authentication
/// 4. Registers the verified channel in `EndpointRouter.peers` with `PeerScope`
/// 5. Dispatches inbound/outbound envelopes while enforcing `PeerScope`, and
///    cleanly unregisters on close/revoke so subsequent traffic falls back to Gateway.
pub fn serve_direct_peer_channel(
    router: Arc<EndpointRouter>,
    context: EndpointContext,
    grant: PeerGrant,
    role: FrameRole,
    handle: DirectChannelHandle,
    ready_signal: Option<mpsc::Sender<Result<(), String>>>,
) -> Result<(), String> {
    let scope = grant.scope_for(router.local_host())?;
    let sender = handle.sender();
    if scope.is_expired(now_epoch_ms()) {
        sender.close();
        let err = format!("Peer grant {} has expired.", scope.grant_id);
        if let Some(tx) = ready_signal {
            let _ = tx.send(Err(err.clone()));
        }
        return Err(err);
    }
    let pending_close = sender.clone();
    if let Err(err) = router.begin_pending_grant(
        &scope.grant_id,
        Arc::new(move || pending_close.close()),
    ) {
        sender.close();
        if let Some(tx) = ready_signal {
            let _ = tx.send(Err(err.clone()));
        }
        return Err(err);
    }
    let deadline = Instant::now() + DIRECT_HANDSHAKE_TIMEOUT;

    // 1. Wait for DataChannel Open.
    loop {
        let now = Instant::now();
        if now >= deadline {
            sender.close();
            let err = "Direct peer DataChannel open timed out.".to_string();
            if let Some(tx) = ready_signal {
                let _ = tx.send(Err(err.clone()));
            }
            return Err(err);
        }
        match handle.rx.recv_timeout(deadline - now) {
            Ok(DirectChannelEvent::Open) => break,
            Ok(DirectChannelEvent::Closed(reason)) => {
                let err = reason.unwrap_or_else(|| "Direct peer DataChannel closed before open.".to_string());
                if let Some(tx) = ready_signal {
                    let _ = tx.send(Err(err.clone()));
                }
                return Err(err);
            }
            Ok(DirectChannelEvent::Data(_)) => {}
            Err(_) => {
                sender.close();
                let err = "Direct peer DataChannel open timed out.".to_string();
                if let Some(tx) = ready_signal {
                    let _ = tx.send(Err(err.clone()));
                }
                return Err(err);
            }
        }
    }

    // 2. Initialize FrameProtocol & run mutual HMAC-SHA256 authentication.
    let mut link = DirectFrameLink::new(role, sender.clone());
    let auth_result = match role {
        FrameRole::Opener => run_opener_handshake(&mut link, &handle.rx, &grant, deadline),
        FrameRole::Acceptor => run_acceptor_handshake(&mut link, &handle.rx, &grant, deadline),
    };
    let trailing_envelopes = match auth_result {
        Ok(trailing) => trailing,
        Err(err) => {
            router.clear_pending_grant(&scope.grant_id);
            sender.close();
            if let Some(tx) = ready_signal {
                let _ = tx.send(Err(err.clone()));
            }
            return Err(err);
        }
    };

    // 3. Register verified peer into EndpointRouter.
    let (outbound_tx, outbound_rx) = mpsc::channel::<Envelope>();
    let close_sender = sender.clone();
    let link_id = match router.register_peer(
        scope.clone(),
        outbound_tx,
        Arc::new(move || close_sender.close()),
    ) {
        Ok(id) => id,
        Err(err) => {
            sender.close();
            if let Some(tx) = ready_signal {
                let _ = tx.send(Err(err.clone()));
            }
            return Err(err);
        }
    };
    if let Some(tx) = ready_signal {
        let _ = tx.send(Ok(()));
    }

    // 4. Pump inbound/outbound envelopes until close or revoke.
    let (events_tx, events_rx) = mpsc::channel::<EndpointEvent>();
    let mut streams: HashMap<String, ActiveStream> = HashMap::new();
    let run_result = (|| -> Result<(), String> {
        // Dispatch any pipelined envelopes that arrived in the same chunk as
        // the final authentication frame.
        for envelope in trailing_envelopes {
            handle_inbound_peer_envelope(
                &router,
                &context,
                &scope,
                &mut link,
                &mut streams,
                &events_tx,
                envelope,
            )?;
        }
        loop {
            while let Ok(env) = outbound_rx.try_recv() {
                link.queue_envelope(&env)?;
            }
            while let Ok(ev) = events_rx.try_recv() {
                handle_local_event(&mut link, &mut streams, &events_tx, ev)?;
            }
            poll_ready_streams(&mut streams, &mut link)?;
            link.flush_outbound()?;

            match handle.rx.recv_timeout(LINK_POLL_INTERVAL) {
                Ok(DirectChannelEvent::Data(bytes)) => {
                    let envelopes = link.feed_bytes(&bytes)?;
                    for envelope in envelopes {
                        handle_inbound_peer_envelope(
                            &router,
                            &context,
                            &scope,
                            &mut link,
                            &mut streams,
                            &events_tx,
                            envelope,
                        )?;
                    }
                }
                Ok(DirectChannelEvent::Closed(_)) => break,
                Ok(DirectChannelEvent::Open) => {}
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if scope.is_expired(now_epoch_ms()) {
                        break;
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
        Ok(())
    })();

    router.unregister_peer(&scope.peer_host, link_id);
    sender.close();
    run_result
}

fn handle_local_event(
    link: &mut DirectFrameLink,
    streams: &mut HashMap<String, ActiveStream>,
    events_tx: &mpsc::Sender<EndpointEvent>,
    event: EndpointEvent,
) -> Result<(), String> {
    match event {
        EndpointEvent::Outbound(envelope) => link.queue_envelope(&envelope),
        EndpointEvent::StreamOpened {
            id,
            generation,
            result,
            input,
        } => {
            complete_stream_open(&id, &generation, result, input, streams, events_tx)
        }
        EndpointEvent::StreamData { id, data, .. } => {
            if let Some(active) = streams.get_mut(&id) {
                active.send_seq += 1;
                let env = stream_envelope(
                    active,
                    crate::transport::packet::StreamPacket::Data {
                        id,
                        seq: active.send_seq,
                        message: None,
                        bytes: Some(data),
                    },
                );
                link.queue_envelope(&env)?;
            }
            Ok(())
        }
        EndpointEvent::StreamInputFinished { id } => {
            if let Some(active) = streams.get_mut(&id) {
                active.service.input_finished();
            }
            let mut pending = VecDeque::new();
            finish_stream_if_ready(&id, streams, &mut pending)?;
            for item in pending {
                link.pending_out.push_back((item.data, item.offset));
            }
            link.flush_outbound()
        }
        EndpointEvent::StreamOutputFinished { id } => {
            if let Some(active) = streams.get_mut(&id) {
                active.output_eof = true;
            }
            let mut pending = VecDeque::new();
            finish_stream_if_ready(&id, streams, &mut pending)?;
            for item in pending {
                link.pending_out.push_back((item.data, item.offset));
            }
            link.flush_outbound()
        }
        EndpointEvent::StreamFailed { id, error } => {
            let mut pending = VecDeque::new();
            fail_stream(id, error, streams, &mut pending)?;
            for item in pending {
                link.pending_out.push_back((item.data, item.offset));
            }
            link.flush_outbound()
        }
        _ => Ok(()),
    }
}

fn poll_ready_streams(
    streams: &mut HashMap<String, ActiveStream>,
    link: &mut DirectFrameLink,
) -> Result<(), String> {
    let ready_ids = streams
        .iter()
        .filter_map(|(id, active)| active.output_eof.then_some(id.clone()))
        .collect::<Vec<_>>();
    if ready_ids.is_empty() {
        return Ok(());
    }
    let mut pending = VecDeque::new();
    for id in ready_ids {
        finish_stream_if_ready(&id, streams, &mut pending)?;
    }
    for item in pending {
        link.pending_out.push_back((item.data, item.offset));
    }
    Ok(())
}

fn handle_inbound_peer_envelope(
    router: &Arc<EndpointRouter>,
    context: &EndpointContext,
    scope: &PeerScope,
    link: &mut DirectFrameLink,
    streams: &mut HashMap<String, ActiveStream>,
    events_tx: &mpsc::Sender<EndpointEvent>,
    envelope: Envelope,
) -> Result<(), String> {
    if let Err(reason) = check_peer_inbound_scope(&envelope, scope, now_epoch_ms()) {
        if let Some(reply) = build_peer_scope_denied_reply(&envelope, reason) {
            link.queue_envelope(&reply)?;
        }
        return Ok(());
    }

    if envelope.dest.host != router.local_host() {
        // Direct peer links never act as multi-hop relays.
        if let Some(reply) = build_peer_scope_denied_reply(
            &envelope,
            format!(
                "Direct peer link cannot forward envelope to non-local host {}.",
                envelope.dest.host
            ),
        ) {
            link.queue_envelope(&reply)?;
        }
        return Ok(());
    }

    match envelope.packet {
        Packet::Rpc(ref rpc)
            if matches!(rpc, RpcPacket::Reply { .. } | RpcPacket::Error { .. }) =>
        {
            router.resolve_rpc_reply(rpc);
            Ok(())
        }
        Packet::Rpc(RpcPacket::Request {
            id,
            method,
            message: _,
        }) if envelope.dest.port == PEER_AUTH_PORT && method == PEER_PING_METHOD => {
            link.queue_envelope(&Envelope {
                source: envelope.dest,
                dest: envelope.source,
                packet: Packet::Rpc(RpcPacket::Reply {
                    id,
                    message: Some(json!({ "pong": true, "ts": now_epoch_ms() })),
                }),
            })
        }
        Packet::Rpc(packet) => {
            dispatch_rpc(envelope.source, envelope.dest, packet, events_tx, context)
        }
        Packet::Event(_) => Ok(()),
        Packet::Stream(packet) => dispatch_stream(
            envelope.source,
            envelope.dest,
            packet,
            streams,
            events_tx,
            context,
        ),
    }
}

fn recv_next_envelope(
    link: &mut DirectFrameLink,
    rx: &mpsc::Receiver<DirectChannelEvent>,
    buffer: &mut VecDeque<Envelope>,
    deadline: Instant,
) -> Result<Envelope, String> {
    loop {
        if let Some(env) = buffer.pop_front() {
            return Ok(env);
        }
        let now = Instant::now();
        if now >= deadline {
            return Err("Peer authentication handshake timed out.".to_string());
        }
        match rx.recv_timeout(deadline - now) {
            Ok(DirectChannelEvent::Data(bytes)) => {
                for env in link.feed_bytes(&bytes)? {
                    buffer.push_back(env);
                }
            }
            Ok(DirectChannelEvent::Closed(reason)) => {
                return Err(reason
                    .unwrap_or_else(|| "Peer channel closed during authentication.".to_string()));
            }
            Ok(DirectChannelEvent::Open) => {}
            Err(_) => return Err("Peer authentication handshake timed out.".to_string()),
        }
    }
}

fn run_opener_handshake(
    link: &mut DirectFrameLink,
    rx: &mpsc::Receiver<DirectChannelEvent>,
    grant: &PeerGrant,
    deadline: Instant,
) -> Result<VecDeque<Envelope>, String> {
    link.open_envelope_stream()?;
    // Wait for acceptor's initial WINDOW credit before sending data.
    let mut env_buf = VecDeque::new();
    while link
        .envelope_stream
        .is_none_or(|id| !link.frame.is_accepted(id))
    {
        let now = Instant::now();
        if now >= deadline {
            return Err("Timed out waiting for Frame WINDOW during peer handshake.".to_string());
        }
        match rx.recv_timeout(deadline - now) {
            Ok(DirectChannelEvent::Data(bytes)) => {
                for env in link.feed_bytes(&bytes)? {
                    env_buf.push_back(env);
                }
            }
            Ok(DirectChannelEvent::Closed(reason)) => {
                return Err(reason.unwrap_or_else(|| "Peer channel closed before WINDOW.".to_string()));
            }
            Ok(DirectChannelEvent::Open) => {}
            Err(_) => {
                return Err("Timed out waiting for Frame WINDOW during peer handshake.".to_string());
            }
        }
    }

    let initiator_nonce = generate_peer_nonce()?;
    let challenge_id = Uuid::new_v4().to_string();
    link.queue_envelope(&Envelope {
        source: Address {
            host: grant.initiator_host.clone(),
            port: PEER_AUTH_PORT.to_string(),
        },
        dest: Address {
            host: grant.target_host.clone(),
            port: PEER_AUTH_PORT.to_string(),
        },
        packet: Packet::Rpc(RpcPacket::Request {
            id: challenge_id.clone(),
            method: PEER_AUTH_METHOD.to_string(),
            message: Some(json!({
                "phase": "challenge",
                "grantId": grant.grant_id,
                "initiatorHost": grant.initiator_host,
                "targetHost": grant.target_host,
                "initiatorNonce": initiator_nonce,
            })),
        }),
    })?;

    let challenge_reply = recv_next_envelope(link, rx, &mut env_buf, deadline)?;
    let reply_obj = expect_rpc_reply(&challenge_reply, &challenge_id)?;
    let target_nonce = reply_obj
        .get("targetNonce")
        .and_then(Value::as_str)
        .ok_or_else(|| "Peer auth reply missing targetNonce.".to_string())?
        .to_string();
    let target_proof = reply_obj
        .get("targetProof")
        .and_then(Value::as_str)
        .ok_or_else(|| "Peer auth reply missing targetProof.".to_string())?;

    if !verify_peer_auth_proof(
        target_proof,
        &grant.session_secret,
        &grant.grant_id,
        "target",
        &grant.initiator_host,
        &grant.target_host,
        &initiator_nonce,
        &target_nonce,
    )? {
        return Err("Peer target authentication proof is invalid.".to_string());
    }

    let initiator_proof = compute_peer_auth_proof(
        &grant.session_secret,
        &grant.grant_id,
        "initiator",
        &grant.initiator_host,
        &grant.target_host,
        &initiator_nonce,
        &target_nonce,
    )?;
    let confirm_id = Uuid::new_v4().to_string();
    link.queue_envelope(&Envelope {
        source: Address {
            host: grant.initiator_host.clone(),
            port: PEER_AUTH_PORT.to_string(),
        },
        dest: Address {
            host: grant.target_host.clone(),
            port: PEER_AUTH_PORT.to_string(),
        },
        packet: Packet::Rpc(RpcPacket::Request {
            id: confirm_id.clone(),
            method: PEER_AUTH_METHOD.to_string(),
            message: Some(json!({
                "phase": "confirm",
                "grantId": grant.grant_id,
                "initiatorNonce": initiator_nonce,
                "targetNonce": target_nonce,
                "initiatorProof": initiator_proof,
            })),
        }),
    })?;

    let confirm_reply = recv_next_envelope(link, rx, &mut env_buf, deadline)?;
    let confirm_obj = expect_rpc_reply(&confirm_reply, &confirm_id)?;
    if confirm_obj.get("authenticated").and_then(Value::as_bool) != Some(true) {
        return Err("Peer target rejected initiator authentication.".to_string());
    }
    Ok(env_buf)
}

fn run_acceptor_handshake(
    link: &mut DirectFrameLink,
    rx: &mpsc::Receiver<DirectChannelEvent>,
    grant: &PeerGrant,
    deadline: Instant,
) -> Result<VecDeque<Envelope>, String> {
    let mut env_buf = VecDeque::new();
    let challenge_env = recv_next_envelope(link, rx, &mut env_buf, deadline)?;
    let (challenge_id, challenge_msg) = expect_auth_request(&challenge_env, "challenge", grant)?;
    let initiator_nonce = challenge_msg
        .get("initiatorNonce")
        .and_then(Value::as_str)
        .ok_or_else(|| "Peer auth challenge missing initiatorNonce.".to_string())?
        .to_string();
    let target_nonce = generate_peer_nonce()?;
    let target_proof = compute_peer_auth_proof(
        &grant.session_secret,
        &grant.grant_id,
        "target",
        &grant.initiator_host,
        &grant.target_host,
        &initiator_nonce,
        &target_nonce,
    )?;
    link.queue_envelope(&Envelope {
        source: Address {
            host: grant.target_host.clone(),
            port: PEER_AUTH_PORT.to_string(),
        },
        dest: challenge_env.source,
        packet: Packet::Rpc(RpcPacket::Reply {
            id: challenge_id,
            message: Some(json!({
                "targetNonce": target_nonce,
                "targetProof": target_proof,
            })),
        }),
    })?;

    let confirm_env = recv_next_envelope(link, rx, &mut env_buf, deadline)?;
    let (confirm_id, confirm_msg) = expect_auth_request(&confirm_env, "confirm", grant)?;
    let c_init_nonce = confirm_msg
        .get("initiatorNonce")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let c_target_nonce = confirm_msg
        .get("targetNonce")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let initiator_proof = confirm_msg
        .get("initiatorProof")
        .and_then(Value::as_str)
        .unwrap_or_default();

    if c_init_nonce != initiator_nonce || c_target_nonce != target_nonce {
        let _ = send_auth_error(link, &confirm_env, confirm_id, "Nonce mismatch.");
        return Err("Peer initiator nonce mismatch.".to_string());
    }
    if !verify_peer_auth_proof(
        initiator_proof,
        &grant.session_secret,
        &grant.grant_id,
        "initiator",
        &grant.initiator_host,
        &grant.target_host,
        &initiator_nonce,
        &target_nonce,
    )? {
        let _ = send_auth_error(
            link,
            &confirm_env,
            confirm_id,
            "Initiator authentication proof is invalid.",
        );
        return Err("Peer initiator authentication proof is invalid.".to_string());
    }

    link.queue_envelope(&Envelope {
        source: Address {
            host: grant.target_host.clone(),
            port: PEER_AUTH_PORT.to_string(),
        },
        dest: confirm_env.source,
        packet: Packet::Rpc(RpcPacket::Reply {
            id: confirm_id,
            message: Some(json!({ "authenticated": true })),
        }),
    })?;
    Ok(env_buf)
}

fn expect_rpc_reply(envelope: &Envelope, expected_id: &str) -> Result<Value, String> {
    match &envelope.packet {
        Packet::Rpc(RpcPacket::Reply { id, message }) if id == expected_id => {
            Ok(message.clone().unwrap_or(Value::Null))
        }
        Packet::Rpc(RpcPacket::Error { id, error }) if id == expected_id => {
            Err(error.message.clone())
        }
        _ => Err("Unexpected packet during peer authentication.".to_string()),
    }
}

fn expect_auth_request(
    envelope: &Envelope,
    expected_phase: &str,
    grant: &PeerGrant,
) -> Result<(String, Value), String> {
    if envelope.source.host != grant.initiator_host
        || envelope.dest.host != grant.target_host
        || envelope.dest.port != PEER_AUTH_PORT
    {
        return Err("Unexpected peer auth envelope addressing.".to_string());
    }
    match &envelope.packet {
        Packet::Rpc(RpcPacket::Request {
            id,
            method,
            message: Some(msg),
        }) if method == PEER_AUTH_METHOD => {
            if msg.get("phase").and_then(Value::as_str) != Some(expected_phase)
                || msg.get("grantId").and_then(Value::as_str) != Some(grant.grant_id.as_str())
            {
                return Err(format!(
                    "Expected peer auth phase {expected_phase} for grant {}.",
                    grant.grant_id
                ));
            }
            Ok((id.clone(), msg.clone()))
        }
        _ => Err("Expected transport.peer.auth RPC request.".to_string()),
    }
}

fn send_auth_error(
    link: &mut DirectFrameLink,
    envelope: &Envelope,
    id: String,
    message: &str,
) -> Result<(), String> {
    link.queue_envelope(&Envelope {
        source: envelope.dest.clone(),
        dest: envelope.source.clone(),
        packet: Packet::Rpc(RpcPacket::Error {
            id,
            error: RpcError {
                message: message.to_string(),
                code: Some("permission_denied".to_string()),
                details: None,
                retryable: Some(false),
            },
        }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;
    use crate::capability::artifact::payload::ArtifactPayloadStore;
    use crate::capability::artifact::receive::ArtifactReceiveStore;
    use crate::capability::artifact::store::ArtifactStore;
    use crate::capability::rpc::router::RpcRouter;
    use crate::instance::runtime::{PlatformInfo, WorkerRuntimeContext};
    use crate::instance::sandbox::SecurityMode;
    use crate::instance::storage::ExtensionResourceStore;
    use crate::instance::{InstanceName, build_config};
    use crate::tool::ToolRegistry;
    use crate::transport::webrtc_bridge;
    use tempfile::tempdir;

    fn test_context(instance: &str) -> (tempfile::TempDir, EndpointContext) {
        let dir = tempdir().expect("tempdir");
        let parsed = InstanceName::parse(instance).unwrap();
        let artifacts = ArtifactStore::new(dir.path().join("artifacts")).unwrap();
        let payloads = ArtifactPayloadStore::new(dir.path().join("payloads"), artifacts).unwrap();
        let receives = ArtifactReceiveStore::new(dir.path().join("receives")).unwrap();
        let runtime = WorkerRuntimeContext {
            instance: parsed.clone(),
            platform: PlatformInfo {
                os: std::env::consts::OS,
                arch: std::env::consts::ARCH,
            },
            security_mode: SecurityMode::Disabled,
            worker_sha256: None,
        };
        let rpc_router = Arc::new(RpcRouter::new(
            build_config(&parsed).unwrap(),
            runtime,
            Arc::new(ToolRegistry::new()),
            payloads,
            receives,
            Arc::new(ExtensionResourceStore::new(dir.path().join("ext"))),
        ));
        (dir, EndpointContext::new(instance, rpc_router))
    }

    #[test]
    fn route_outbound_prefers_peer_over_gateway_and_falls_back_on_revoke() {
        let router = EndpointRouter::new("alpha-worker");
        let (gw_tx, gw_rx) = mpsc::channel();
        let (peer_tx, peer_rx) = mpsc::channel();

        router.set_gateway(gw_tx, Arc::new(|| {}));

        let env = Envelope {
            source: Address {
                host: "alpha-worker".to_string(),
                port: "artifact".to_string(),
            },
            dest: Address {
                host: "beta-worker".to_string(),
                port: "artifact".to_string(),
            },
            packet: Packet::Rpc(RpcPacket::Request {
                id: "req-1".to_string(),
                method: "artifact.list".to_string(),
                message: Some(json!({})),
            }),
        };

        // 1. Before peer registration -> gateway.
        assert_eq!(router.route_outbound(env.clone()).unwrap(), RouteTarget::Gateway);
        assert!(gw_rx.try_recv().is_ok());

        // 2. Register verified peer -> peer preferred.
        let closed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let closed_flag = Arc::clone(&closed);
        let _ = router
            .register_peer(
            PeerScope {
                grant_id: "g-1".to_string(),
                peer_host: "beta-worker".to_string(),
                allowed_ports: vec!["artifact".to_string()],
                expires_at: now_epoch_ms() + 60_000,
                metadata: None,
            },
            peer_tx,
            Arc::new(move || closed_flag.store(true, Ordering::SeqCst)),
        )
            .unwrap();
        assert_eq!(
            router.route_outbound(env.clone()).unwrap(),
            RouteTarget::Peer {
                grant_id: "g-1".to_string()
            }
        );
        assert!(peer_rx.try_recv().is_ok());

        // 3. Revoke peer -> closes peer channel and falls back to gateway.
        assert!(router.revoke_by_grant_id("g-1"));
        assert!(closed.load(Ordering::SeqCst));
        assert!(!router.has_peer("beta-worker"));
        assert_eq!(router.route_outbound(env).unwrap(), RouteTarget::Gateway);
        assert!(gw_rx.try_recv().is_ok());
    }

    #[test]
    fn worker_to_worker_real_udp_dtls_peer_route_auth_scope_and_revoke() {
        let (_dir_a, ctx_a) = test_context("alpha-box");
        let (_dir_b, ctx_b) = test_context("beta-box");

        let router_a = Arc::new(EndpointRouter::new("alpha-box-worker"));
        let router_b = Arc::new(EndpointRouter::new("beta-box-worker"));

        // Attach a mock Control Gateway on alpha so fallback after revoke can be observed.
        let (gw_tx, gw_rx) = mpsc::channel();
        router_a.set_gateway(gw_tx, Arc::new(|| {}));

        // Establish a real in-process str0m UDP/DTLS WebRTC DataChannel between alpha and beta.
        let (offer_sdp, dial_handle) =
            webrtc_bridge::dial_in_process(&[], &[], &[]).expect("dial_in_process");
        let (answer_sdp, accept_handle) =
            webrtc_bridge::accept_offer_in_process(&offer_sdp, &[], &[], &[])
                .expect("accept_offer_in_process");
        dial_handle
            .sender()
            .accept_answer(answer_sdp)
            .expect("accept_answer");

        let secret = format!(
            "{}{}",
            generate_peer_nonce().unwrap(),
            generate_peer_nonce().unwrap()
        );
        let grant = PeerGrant {
            grant_id: "grant-w2w-1".to_string(),
            initiator_host: "alpha-box-worker".to_string(),
            target_host: "beta-box-worker".to_string(),
            allowed_ports: vec!["artifact".to_string()],
            expires_at: now_epoch_ms() + 60_000,
            session_secret: secret,
            metadata: None,
        };

        let (ready_a_tx, ready_a_rx) = mpsc::channel();
        let (ready_b_tx, ready_b_rx) = mpsc::channel();

        let ra = Arc::clone(&router_a);
        // Simulate a compromised initiator widening its own local scope to try
        // sending `core` over the direct peer link; beta's inbound PeerScope MUST deny it.
        let mut ga = grant.clone();
        ga.allowed_ports.push("core".to_string());
        let th_a = thread::spawn(move || {
            let _ = serve_direct_peer_channel(
                ra,
                ctx_a,
                ga,
                FrameRole::Opener,
                dial_handle,
                Some(ready_a_tx),
            );
        });

        let rb = Arc::clone(&router_b);
        let gb = grant.clone();
        let th_b = thread::spawn(move || {
            let _ = serve_direct_peer_channel(
                rb,
                ctx_b,
                gb,
                FrameRole::Acceptor,
                accept_handle,
                Some(ready_b_tx),
            );
        });

        ready_a_rx
            .recv_timeout(Duration::from_secs(10))
            .expect("alpha ready recv")
            .expect("alpha peer auth ok");
        ready_b_rx
            .recv_timeout(Duration::from_secs(10))
            .expect("beta ready recv")
            .expect("beta peer auth ok");

        assert!(router_a.has_peer("beta-box-worker"));
        assert!(router_b.has_peer("alpha-box-worker"));

        // 1. Liveness ping over direct Peer Route succeeds.
        let (target, pong) = router_a
            .call_rpc(
                "beta-box-worker",
                PEER_AUTH_PORT,
                PEER_PING_METHOD,
                Some(json!({})),
                Duration::from_secs(5),
            )
            .expect("direct ping");
        assert_eq!(
            target,
            RouteTarget::Peer {
                grant_id: "grant-w2w-1".to_string()
            }
        );
        assert_eq!(pong.get("pong").and_then(Value::as_bool), Some(true));

        // 2. Unauthorized port (`core`) is strictly denied by beta's PeerScope.
        let denied = router_a
            .call_rpc(
                "beta-box-worker",
                "core",
                "worker.ping",
                Some(json!({})),
                Duration::from_secs(5),
            )
            .expect_err("unauthorized port must fail");
        assert!(
            denied.contains("does not permit port core"),
            "unexpected error: {denied}"
        );

        // 3. Revoking the grant tears down the direct peer link and falls back to gateway.
        assert!(router_a.revoke_by_grant_id("grant-w2w-1"));
        assert!(!router_a.has_peer("beta-box-worker"));

        let fallback_target = router_a
            .route_outbound(Envelope {
                source: Address {
                    host: "alpha-box-worker".to_string(),
                    port: "artifact".to_string(),
                },
                dest: Address {
                    host: "beta-box-worker".to_string(),
                    port: "artifact".to_string(),
                },
                packet: Packet::Rpc(RpcPacket::Request {
                    id: "after-revoke".to_string(),
                    method: "artifact.list".to_string(),
                    message: Some(json!({})),
                }),
            })
            .expect("gateway fallback");
        assert_eq!(fallback_target, RouteTarget::Gateway);
        assert!(gw_rx.try_recv().is_ok());

        let _ = router_b.revoke_by_grant_id("grant-w2w-1");
        let _ = th_a.join();
        let _ = th_b.join();
    }

    #[test]
    fn revoke_during_handshake_prevents_zombie_peer_registration() {
        let router = EndpointRouter::new("beta-box-worker");
        let closed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let closed_flag = Arc::clone(&closed);

        router
            .begin_pending_grant(
                "grant-toctou-rust",
                Arc::new(move || closed_flag.store(true, Ordering::SeqCst)),
            )
            .expect("begin_pending_grant");

        // Revoke while handshake is still pending.
        assert!(router.revoke_by_grant_id("grant-toctou-rust"));
        assert!(closed.load(Ordering::SeqCst));

        // Subsequent register_peer for that revoked grant MUST fail-closed.
        let (tx, _rx) = mpsc::channel();
        let err = router
            .register_peer(
                PeerScope {
                    grant_id: "grant-toctou-rust".to_string(),
                    peer_host: "alpha-box-worker".to_string(),
                    allowed_ports: vec!["artifact".to_string()],
                    expires_at: now_epoch_ms() + 60_000,
                    metadata: None,
                },
                tx,
                Arc::new(|| {}),
            )
            .expect_err("revoked grant must never register");
        assert!(err.contains("revoked"));
        assert!(!router.has_peer("alpha-box-worker"));
    }
}
