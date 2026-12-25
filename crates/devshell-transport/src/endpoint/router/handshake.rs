use std::collections::VecDeque;
use std::sync::mpsc;
use std::time::Instant;

use serde_json::{Value, json};
use uuid::Uuid;

use crate::envelope::{Address, Envelope, EnvelopeDecoder};
use crate::frame::{
    Frame, FrameDecoder, FrameEvent, FrameProtocol, FrameRole, RESET_UNSUPPORTED_SERVICE,
    encode_frame,
};
use crate::packet::{Packet, RpcError, RpcPacket};
use crate::webrtc_bridge::{DirectChannelEvent, DirectChannelSender};

use super::super::peer::{
    PEER_AUTH_METHOD, PEER_AUTH_PORT, PeerGrant, compute_peer_auth_proof, generate_peer_nonce,
    verify_peer_auth_proof,
};
use super::super::{
    ENVELOPE_SERVICE, PendingOutput, RECEIVE_WINDOW, flush_pending, queue_envelope,
};

pub(super) struct DirectFrameLink {
    pub(super) frame: FrameProtocol,
    frame_decoder: FrameDecoder,
    envelope_decoder: EnvelopeDecoder,
    pub(super) envelope_stream: Option<u32>,
    sender: DirectChannelSender,
    pub(super) pending_out: VecDeque<PendingOutput>,
}

impl DirectFrameLink {
    pub(super) fn new(role: FrameRole, sender: DirectChannelSender) -> Self {
        Self {
            frame: FrameProtocol::new(role),
            frame_decoder: FrameDecoder::new(),
            envelope_decoder: EnvelopeDecoder::default(),
            envelope_stream: None,
            sender,
            pending_out: VecDeque::new(),
        }
    }

    pub(super) fn open_envelope_stream(&mut self) -> Result<(), String> {
        let (stream_id, open_frame) =
            self.frame
                .open(ENVELOPE_SERVICE.to_string(), Vec::new(), RECEIVE_WINDOW)?;
        self.envelope_stream = Some(stream_id);
        self.send_raw_frame(&open_frame)
    }

    fn send_raw_frame(&self, frame: &Frame) -> Result<(), String> {
        let bytes = encode_frame(frame)?;
        self.sender.send(bytes)
    }

    pub(super) fn queue_envelope(&mut self, envelope: &Envelope) -> Result<(), String> {
        queue_envelope(&mut self.pending_out, envelope)?;
        self.flush_outbound()
    }

    pub(super) fn flush_outbound(&mut self) -> Result<(), String> {
        let Some(stream_id) = self.envelope_stream else {
            return Ok(());
        };
        if !self.frame.is_accepted(stream_id) {
            return Ok(());
        }
        let sender = &self.sender;
        flush_pending(&mut self.frame, stream_id, &mut self.pending_out, |frame| {
            sender.send(encode_frame(frame)?)
        })?;
        Ok(())
    }

    pub(super) fn consume_window(&mut self, stream_id: u32, bytes: u32) -> Result<(), String> {
        if self.envelope_stream == Some(stream_id)
            && let Some(window) = self.frame.consume(stream_id, bytes)?
        {
            self.send_raw_frame(&window)?;
        }
        Ok(())
    }

    pub(super) fn feed_bytes(&mut self, data: &[u8]) -> Result<Vec<Envelope>, String> {
        let mut envelopes = Vec::new();
        for (stream_id, byte_len, batch) in self.feed_bytes_chunks(data)? {
            envelopes.extend(batch);
            self.consume_window(stream_id, byte_len)?;
        }
        Ok(envelopes)
    }

    pub(super) fn feed_bytes_chunks(
        &mut self,
        data: &[u8],
    ) -> Result<Vec<(u32, u32, Vec<Envelope>)>, String> {
        let frames = self.frame_decoder.push(data)?;
        let mut chunks = Vec::new();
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
                        let byte_len = u32::try_from(chunk.len()).map_err(|err| err.to_string())?;
                        let envelopes = self.envelope_decoder.push(&chunk)?;
                        chunks.push((stream_id, byte_len, envelopes));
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
        Ok(chunks)
    }
}

pub(super) fn run_opener_handshake(
    link: &mut DirectFrameLink,
    rx: &mpsc::Receiver<DirectChannelEvent>,
    grant: &PeerGrant,
    deadline: Instant,
) -> Result<VecDeque<Envelope>, String> {
    link.open_envelope_stream()?;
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
                return Err(
                    reason.unwrap_or_else(|| "Peer channel closed before WINDOW.".to_string())
                );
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
    let reply_obj = expect_rpc_reply(&challenge_reply, &challenge_id, grant)?;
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
    let confirm_obj = expect_rpc_reply(&confirm_reply, &confirm_id, grant)?;
    if confirm_obj.get("authenticated").and_then(Value::as_bool) != Some(true) {
        return Err("Peer target rejected initiator authentication.".to_string());
    }
    Ok(env_buf)
}

pub(super) fn run_acceptor_handshake(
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

fn expect_rpc_reply(
    envelope: &Envelope,
    expected_id: &str,
    grant: &PeerGrant,
) -> Result<Value, String> {
    if envelope.source.host != grant.target_host
        || envelope.dest.host != grant.initiator_host
        || envelope.source.port != PEER_AUTH_PORT
        || envelope.dest.port != PEER_AUTH_PORT
    {
        return Err("Unexpected peer auth reply envelope addressing.".to_string());
    }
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
