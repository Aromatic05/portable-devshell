use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

use serde_json::json;

use crate::transport::envelope::Envelope;
use crate::transport::frame::FrameRole;
use crate::transport::packet::{Packet, RpcPacket};
use crate::transport::webrtc_bridge::{DirectChannelEvent, DirectChannelHandle};

use super::EndpointRouter;
use super::handshake::{DirectFrameLink, run_acceptor_handshake, run_opener_handshake};
use super::super::peer::{
    PEER_AUTH_PORT, PEER_PING_METHOD, PeerGrant, PeerScope, build_peer_scope_denied_reply,
    check_peer_inbound_scope, now_epoch_ms,
};
use super::super::rpc::dispatch_rpc;
use super::super::stream::{
    ActiveStreams, complete_stream_open, current_stream, dispatch_stream, fail_stream,
    finish_stream_if_ready, message_stream_envelope, stream_envelope,
};
use super::super::{EndpointContext, EndpointEvent};

const DIRECT_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const LINK_POLL_INTERVAL: Duration = Duration::from_millis(15);
const PEER_MANAGEMENT_PORT: &str = "peer";

/// Runs a direct peer WebRTC DataChannel end-to-end:
/// 1. Waits for DataChannel `Open`
/// 2. Opens or accepts Frame `envelope` stream
/// 3. Performs mutual HMAC-SHA256 `transport.peer.auth` authentication
/// 4. Registers the verified channel in `EndpointRouter.peers` with `PeerScope`
/// 5. Dispatches inbound/outbound envelopes while enforcing `PeerScope` (and
///    hard-blocking management port `"peer"`), cleanly unregistering on close/revoke.
pub fn serve_direct_peer_channel(
    router: Arc<EndpointRouter>,
    context: EndpointContext,
    grant: PeerGrant,
    role: FrameRole,
    handle: DirectChannelHandle,
    ready_signal: Option<mpsc::Sender<Result<(), String>>>,
) -> Result<(), String> {
    let scope = match grant.scope_for(router.local_host()) {
        Ok(scope) => scope,
        Err(err) => {
            handle.sender().close();
            if let Some(tx) = ready_signal {
                let _ = tx.send(Err(err.clone()));
            }
            return Err(err);
        }
    };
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
            router.clear_pending_grant(&scope.grant_id);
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
                router.clear_pending_grant(&scope.grant_id);
                let err = reason.unwrap_or_else(|| {
                    "Direct peer DataChannel closed before open.".to_string()
                });
                if let Some(tx) = ready_signal {
                    let _ = tx.send(Err(err.clone()));
                }
                return Err(err);
            }
            Ok(DirectChannelEvent::Data(_)) => {}
            Err(_) => {
                router.clear_pending_grant(&scope.grant_id);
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
    let mut streams: ActiveStreams = HashMap::new();
    let run_result = (|| -> Result<(), String> {
        for envelope in trailing_envelopes {
            handle_inbound_peer_envelope(
                &router,
                &context,
                &scope,
                &mut link,
                &mut streams,
                &events_tx,
                link_id,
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
                            link_id,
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
    streams: &mut ActiveStreams,
    events_tx: &mpsc::Sender<EndpointEvent>,
    event: EndpointEvent,
) -> Result<(), String> {
    match event {
        EndpointEvent::Outbound(envelope) => link.queue_envelope(&envelope),
        EndpointEvent::StreamOpened {
            id,
            result,
            input,
        } => complete_stream_open(&id, result, input, streams, events_tx),
        EndpointEvent::StreamData { id, data, .. } => {
            if let Some(active) = current_stream(streams, &id) {
                active.send_seq += 1;
                let env = stream_envelope(
                    active,
                    crate::transport::packet::StreamPacket::Data {
                        id: id.key.id,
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
            if let Some(active) = current_stream(streams, &id) {
                active.service.input_finished();
            } else {
                return Ok(());
            }
            let mut pending = VecDeque::new();
            finish_stream_if_ready(&id.key, streams, &mut pending)?;
            for item in pending {
                link.pending_out.push_back((item.data, item.offset));
            }
            link.flush_outbound()
        }
        EndpointEvent::StreamOutputFinished { id } => {
            if let Some(active) = current_stream(streams, &id) {
                active.output_eof = true;
            } else {
                return Ok(());
            }
            let mut pending = VecDeque::new();
            finish_stream_if_ready(&id.key, streams, &mut pending)?;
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
        EndpointEvent::MessageStreamPacket { id, packet } => {
            if let Some(envelope) = message_stream_envelope(streams, &id, packet) {
                link.queue_envelope(&envelope)?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

fn poll_ready_streams(
    streams: &mut ActiveStreams,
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
    streams: &mut ActiveStreams,
    events_tx: &mpsc::Sender<EndpointEvent>,
    link_id: u64,
    envelope: Envelope,
) -> Result<(), String> {
    // Hard-isolate the Control-only peer management plane from direct peer data channels.
    if envelope.dest.port == PEER_MANAGEMENT_PORT
        && !matches!(envelope.packet, Packet::Rpc(RpcPacket::Error { .. }))
    {
        if let Some(reply) = build_peer_scope_denied_reply(
            &envelope,
            "Peer management port 'peer' is restricted to Control Gateway.".to_string(),
        ) {
            link.queue_envelope(&reply)?;
        }
        return Ok(());
    }

    if let Err(reason) = check_peer_inbound_scope(&envelope, scope, now_epoch_ms()) {
        if let Some(reply) = build_peer_scope_denied_reply(&envelope, reason) {
            link.queue_envelope(&reply)?;
        }
        return Ok(());
    }

    if envelope.dest.host != router.local_host() {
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
            router.resolve_rpc_reply(link_id, &envelope.source, rpc);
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
            dispatch_rpc(envelope.source, envelope.dest, packet, events_tx, context, link_id)
        }
        Packet::Event(_) => Ok(()),
        Packet::Stream(packet) => {
            if router.resolve_stream_packet(link_id, &envelope.source, &packet) {
                return Ok(());
            }
            dispatch_stream(
                envelope.source,
                envelope.dest,
                packet,
                streams,
                events_tx,
                context,
                Some(scope),
            )
        }
    }
}
