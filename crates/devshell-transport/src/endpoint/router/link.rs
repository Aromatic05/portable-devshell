use std::collections::HashMap;
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

use serde_json::json;

use crate::envelope::Envelope;
use crate::frame::FrameRole;
use crate::packet::{Packet, RpcPacket};
use crate::webrtc_bridge::{DirectChannelEvent, DirectChannelHandle};

use super::super::peer::{PeerGrant, PeerScope, is_peer_liveness_ping, now_epoch_ms};
use super::super::stream::{ActiveStreams, WindowCredit};
use super::super::{
    EndpointContext, EndpointEvent, dispatch_inbound, handle_endpoint_event, poll_ready_streams,
};
use super::EndpointRouter;
use super::handshake::{DirectFrameLink, run_acceptor_handshake, run_opener_handshake};

const DIRECT_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const LINK_POLL_INTERVAL: Duration = Duration::from_millis(15);

/// Runs a direct peer WebRTC DataChannel end-to-end:
/// 1. Waits for DataChannel `Open`
/// 2. Opens or accepts Frame `envelope` stream
/// 3. Performs mutual HMAC-SHA256 `transport.peer.auth` authentication
/// 4. Registers the verified channel in `EndpointRouter.peers` with `PeerScope`
/// 5. Carries opaque secure envelopes and link-local liveness, unregistering
///    on close/revoke.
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
            router.clear_pending_grant(&grant.grant_id);
            handle.sender().close();
            if let Some(tx) = ready_signal {
                let _ = tx.send(Err(err.clone()));
            }
            return Err(err);
        }
    };
    let sender = handle.sender();
    if scope.is_expired(now_epoch_ms()) {
        router.clear_pending_grant(&scope.grant_id);
        sender.close();
        let err = format!("Peer grant {} has expired.", scope.grant_id);
        if let Some(tx) = ready_signal {
            let _ = tx.send(Err(err.clone()));
        }
        return Err(err);
    }
    let pending_close = sender.clone();
    if let Err(err) =
        router.begin_pending_grant(&scope.grant_id, Arc::new(move || pending_close.close()))
    {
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
                let err = reason
                    .unwrap_or_else(|| "Direct peer DataChannel closed before open.".to_string());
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
            if scope.is_expired(now_epoch_ms()) {
                return Ok(());
            }
            handle_inbound_peer_envelope(
                &router,
                &context,
                &scope,
                &mut link,
                &mut streams,
                &events_tx,
                link_id,
                envelope,
                None,
            )?;
        }
        loop {
            if scope.is_expired(now_epoch_ms()) {
                break;
            }
            while let Ok(env) = outbound_rx.try_recv() {
                link.queue_envelope(&env)?;
            }
            while let Ok(ev) = events_rx.try_recv() {
                match ev {
                    EndpointEvent::FrameWindowConsume { stream_id, bytes } => {
                        link.consume_window(stream_id, bytes)?;
                    }
                    ev => handle_endpoint_event(
                        ev,
                        &mut streams,
                        &mut link.pending_out,
                        &events_tx,
                        &context,
                    )?,
                }
            }
            poll_ready_streams(&mut streams, &mut link.pending_out, &context)?;
            link.flush_outbound()?;

            if scope.is_expired(now_epoch_ms()) {
                break;
            }

            match handle.rx.recv_timeout(LINK_POLL_INTERVAL) {
                Ok(DirectChannelEvent::Data(bytes)) => {
                    if scope.is_expired(now_epoch_ms()) {
                        break;
                    }
                    for (stream_id, byte_len, envelopes) in link.feed_bytes_chunks(&bytes)? {
                        let credit =
                            Arc::new(WindowCredit::new(stream_id, byte_len, events_tx.clone()));
                        let dispatch_result = (|| -> Result<(), String> {
                            for envelope in envelopes {
                                if scope.is_expired(now_epoch_ms()) {
                                    return Ok(());
                                }
                                handle_inbound_peer_envelope(
                                    &router,
                                    &context,
                                    &scope,
                                    &mut link,
                                    &mut streams,
                                    &events_tx,
                                    link_id,
                                    envelope,
                                    Some(&credit),
                                )?;
                            }
                            Ok(())
                        })();
                        match Arc::try_unwrap(credit) {
                            Ok(mut unused) => {
                                unused.disarm();
                                dispatch_result?;
                                link.consume_window(stream_id, byte_len)?;
                            }
                            Err(_shared) => {
                                dispatch_result?;
                            }
                        }
                        if scope.is_expired(now_epoch_ms()) {
                            return Ok(());
                        }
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

#[allow(clippy::too_many_arguments)]
fn handle_inbound_peer_envelope(
    router: &Arc<EndpointRouter>,
    context: &EndpointContext,
    scope: &PeerScope,
    link: &mut DirectFrameLink,
    streams: &mut ActiveStreams,
    events_tx: &mpsc::Sender<EndpointEvent>,
    link_id: u64,
    envelope: Envelope,
    window_credit: Option<&Arc<WindowCredit>>,
) -> Result<(), String> {
    if scope.is_expired(now_epoch_ms()) {
        return Ok(());
    }
    if matches!(envelope.packet, Packet::Secure(_)) {
        return dispatch_inbound(
            envelope,
            context,
            link_id,
            streams,
            events_tx,
            window_credit,
        );
    }
    if envelope.source.host != scope.peer_host
        || envelope.dest.host != router.local_host()
        || !is_peer_liveness_ping(&envelope)
    {
        return Ok(());
    }
    // Liveness is link-local, not a business operation. It must not enter
    // the end-to-end permission or application dispatch path.
    match &envelope.packet {
        Packet::Rpc(RpcPacket::Request { id, .. }) => link.queue_envelope(&Envelope {
            source: envelope.dest,
            dest: envelope.source,
            packet: Packet::Rpc(RpcPacket::Reply {
                id: id.clone(),
                message: Some(json!({ "pong": true, "ts": now_epoch_ms() })),
            }),
        }),
        Packet::Rpc(packet) => {
            router.resolve_rpc_reply(link_id, &envelope.source, packet);
            Ok(())
        }
        _ => Ok(()),
    }
}
