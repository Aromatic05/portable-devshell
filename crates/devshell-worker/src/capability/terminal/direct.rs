//! Direct TUI <-> Worker WebRTC DataChannel terminal offload.
//!
//! Control authorizes a single `(terminalId, generation, takeover)` tuple via
//! `terminal.directOffer` and relays the SDP offer/answer. Once the `str0m`
//! DataChannel opens directly between TUI and Worker, this module serves the
//! standard `Endpoint` / `Envelope` / `StreamPacket` `terminal.attach`
//! protocol scoped strictly to that authorized terminal.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde_json::{Value, json};

use crate::capability::rpc::{codec, error::RpcError};
use crate::transport::endpoint::channel::LocalIpcStream;
use crate::transport::envelope::{self, Address, Envelope, EnvelopeDecoder};
use crate::transport::frame::{
    FRAME_MAX_DATA_SIZE, Frame, FrameDecoder, RESET_UNSUPPORTED_SERVICE, encode_frame,
};
use crate::transport::packet::{Packet, StreamError, StreamPacket};
use crate::transport::webrtc_bridge::{
    self, DirectChannelEvent, DirectChannelHandle, DirectChannelSender,
};

use super::adapter::TerminalManager;
use super::model::{
    TerminalAttachInput, TerminalCommandInput, TerminalControlInput, TerminalDescriptor,
    TerminalDirectOfferInput, TerminalDirectOfferResult, TerminalResizeInput, TerminalWriteInput,
};

const DIRECT_OPEN_TIMEOUT: Duration = Duration::from_secs(15);

pub fn accept_direct_offer(
    manager: &TerminalManager,
    input: TerminalDirectOfferInput,
) -> Result<TerminalDirectOfferResult, RpcError> {
    if input.sdp.trim().is_empty() {
        return Err(RpcError::new("target.invalid", "SDP offer is required."));
    }
    let client = manager.require_client()?;
    let described = client.call_rpc(
        "process.v1.describe",
        json!({ "id": input.terminal_id }),
        Duration::from_secs(5),
    )?;
    let session: TerminalDescriptor = serde_json::from_value(described["terminal"].clone())
        .map_err(|err| RpcError::new("process.hostFailed", err.to_string()))?;
    if session.generation != input.generation {
        return Err(RpcError::new(
            "instance.conflict",
            "Terminal generation changed.",
        ));
    }
    if !session.pty && input.takeover {
        return Err(RpcError::new(
            "target.invalid",
            "Pipe tasks are read-only and do not support takeover.",
        ));
    }

    let (answer_sdp, handle) =
        webrtc_bridge::accept_offer_in_process(&input.sdp, &input.stun_servers, &[], &[])
            .map_err(|err| RpcError::new("terminal.directFailed", err))?;

    let manager_clone = manager.clone();
    let instance_name = input
        .instance
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| manager.instance_name().to_string());
    let authorized = AuthorizedDirectScope {
        terminal_id: input.terminal_id,
        generation: input.generation,
        allow_takeover: input.takeover,
        instance: instance_name,
    };

    std::thread::spawn(move || {
        serve_direct_channel(manager_clone, authorized, handle);
    });

    Ok(TerminalDirectOfferResult { sdp: answer_sdp })
}

struct AuthorizedDirectScope {
    terminal_id: String,
    generation: u64,
    allow_takeover: bool,
    instance: String,
}

struct DirectStreamOut {
    sender: DirectChannelSender,
    frame_stream_id: u32,
    local: Address,
    remote: Address,
    stream_id: String,
    next_seq: Mutex<u64>,
}

impl DirectStreamOut {
    fn send_envelope_bytes(&self, bytes: &[u8]) -> Result<(), String> {
        for chunk in bytes.chunks(FRAME_MAX_DATA_SIZE) {
            let framed = encode_frame(&Frame::Data {
                stream_id: self.frame_stream_id,
                data: chunk.to_vec(),
            })?;
            self.sender.send(framed)?;
        }
        Ok(())
    }

    fn send_data(&self, message: Value) -> Result<(), String> {
        let mut seq_guard = self
            .next_seq
            .lock()
            .map_err(|_| "direct stream lock poisoned".to_string())?;
        let seq = *seq_guard;
        *seq_guard += 1;
        let bytes = envelope::encode(&Envelope {
            source: self.local.clone(),
            dest: self.remote.clone(),
            packet: Packet::Stream(StreamPacket::Data {
                id: self.stream_id.clone(),
                seq,
                message: Some(message),
                bytes: None,
            }),
        })?;
        self.send_envelope_bytes(&bytes)
    }

    fn send_close(&self, message: Option<Value>) {
        if let Ok(bytes) = envelope::encode(&Envelope {
            source: self.local.clone(),
            dest: self.remote.clone(),
            packet: Packet::Stream(StreamPacket::Close {
                id: self.stream_id.clone(),
                message,
            }),
        }) {
            let _ = self.send_envelope_bytes(&bytes);
        }
    }

    fn send_cancel(&self, code: &str, message: impl Into<String>) {
        if let Ok(bytes) = envelope::encode(&Envelope {
            source: self.local.clone(),
            dest: self.remote.clone(),
            packet: Packet::Stream(StreamPacket::Cancel {
                id: self.stream_id.clone(),
                error: Some(StreamError {
                    message: message.into(),
                    code: Some(code.to_string()),
                    details: None,
                    retryable: Some(false),
                }),
            }),
        }) {
            let _ = self.send_envelope_bytes(&bytes);
        }
    }
}

fn serve_direct_channel(
    manager: TerminalManager,
    scope: AuthorizedDirectScope,
    handle: DirectChannelHandle,
) {
    let deadline = Instant::now() + DIRECT_OPEN_TIMEOUT;
    loop {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            handle.close();
            return;
        };
        match handle.rx.recv_timeout(remaining) {
            Ok(DirectChannelEvent::Open) => break,
            Ok(DirectChannelEvent::Closed(_)) | Err(_) => {
                handle.close();
                return;
            }
            Ok(DirectChannelEvent::Data(_)) => {}
        }
    }

    let sender = handle.sender();
    let mut frame_decoder = FrameDecoder::new();
    let mut envelope_stream_id: Option<u32> = None;
    let mut decoder = EnvelopeDecoder::default();
    let stop = Arc::new(AtomicBool::new(false));
    let sub_closer: Arc<Mutex<Option<LocalIpcStream>>> = Arc::new(Mutex::new(None));
    let mut active_stream: Option<Arc<DirectStreamOut>> = None;
    let mut active_controller: Option<String> = None;

    'recv: while let Ok(event) = handle.rx.recv() {
        match event {
            DirectChannelEvent::Open => {}
            DirectChannelEvent::Closed(_) => break 'recv,
            DirectChannelEvent::Data(bytes) => {
                let frames = match frame_decoder.push(&bytes) {
                    Ok(frames) => frames,
                    Err(_) => break 'recv,
                };
                let mut envelopes = Vec::new();
                for frame in frames {
                    match frame {
                        Frame::Open {
                            stream_id,
                            service,
                            ..
                        } => {
                            if service != ENVELOPE_SERVICE || envelope_stream_id.is_some() {
                                if let Ok(reset) = encode_frame(&Frame::Reset {
                                    stream_id,
                                    code: RESET_UNSUPPORTED_SERVICE,
                                    message: "Unsupported direct frame service.".to_string(),
                                }) {
                                    let _ = sender.send(reset);
                                }
                                break 'recv;
                            }
                            envelope_stream_id = Some(stream_id);
                            if let Ok(win) = encode_frame(&Frame::Window {
                                stream_id,
                                credit_delta: RECEIVE_WINDOW,
                            }) {
                                let _ = sender.send(win);
                            }
                        }
                        Frame::Data { stream_id, data } => {
                            if envelope_stream_id != Some(stream_id) {
                                continue;
                            }
                            if !data.is_empty() {
                                if let Ok(win) = encode_frame(&Frame::Window {
                                    stream_id,
                                    credit_delta: data.len() as u32,
                                }) {
                                    let _ = sender.send(win);
                                }
                            }
                            match decoder.push(&data) {
                                Ok(decoded) => envelopes.extend(decoded),
                                Err(_) => break 'recv,
                            }
                        }
                        Frame::Window { .. } => {}
                        Frame::Fin { .. } | Frame::Reset { .. } => break 'recv,
                    }
                }
                let Some(frame_sid) = envelope_stream_id else {
                    continue;
                };
                for env in envelopes {
                    match env.packet {
                        Packet::Stream(StreamPacket::Open { id, name, message }) => {
                            if active_stream.is_some() {
                                continue;
                            }
                            let out = Arc::new(DirectStreamOut {
                                sender: sender.clone(),
                                frame_stream_id: frame_sid,
                                local: env.dest.clone(),
                                remote: env.source.clone(),
                                stream_id: id,
                                next_seq: Mutex::new(1),
                            });
                            if env.dest.port != "terminal" || name != "attach" {
                                out.send_cancel(
                                    "target.invalid",
                                    "Direct channel only allows terminal.attach.",
                                );
                                handle.close();
                                return;
                            }
                            let msg = message.unwrap_or(Value::Null);
                            let req_tid = msg["terminalId"].as_str().unwrap_or("");
                            let req_gen = msg["generation"].as_u64().unwrap_or(0);
                            let req_from_seq = msg["fromSeq"].as_u64().unwrap_or(1);
                            let req_takeover = msg["takeover"].as_bool().unwrap_or(false);

                            if req_tid != scope.terminal_id
                                || req_gen != scope.generation
                                || (req_takeover && !scope.allow_takeover)
                            {
                                out.send_cancel(
                                    "auth.forbidden",
                                    "Direct terminal attach does not match authorized scope.",
                                );
                                handle.close();
                                return;
                            }

                            let attached = match manager.attach(TerminalAttachInput {
                                terminal_id: scope.terminal_id.clone(),
                                generation: scope.generation,
                                from_seq: req_from_seq,
                                restore: false,
                            }) {
                                Ok(res) => res,
                                Err(err) => {
                                    out.send_cancel(&err.code, err.message);
                                    handle.close();
                                    return;
                                }
                            };

                            let mut seed_payload = json!({
                                "session": descriptor_to_session_json(&attached.session, &scope.instance),
                            });
                            if let Some(snapshot) = &attached.snapshot {
                                seed_payload["snapshot"] = json!({
                                    "seq": snapshot.seq,
                                    "data": snapshot.data,
                                });
                            }
                            if out
                                .send_data(json!({ "name": "seed", "payload": seed_payload }))
                                .is_err()
                            {
                                handle.close();
                                return;
                            }

                            let mut highest_seq = attached
                                .snapshot
                                .as_ref()
                                .map_or(req_from_seq.saturating_sub(1), |s| s.seq);
                            for frame in &attached.replay {
                                if frame.seq <= highest_seq {
                                    continue;
                                }
                                highest_seq = frame.seq;
                                let decoded = decode_base64_utf8(&frame.data_base64);
                                if out
                                    .send_data(json!({
                                        "name": "output",
                                        "payload": {
                                            "seq": frame.seq,
                                            "data": decoded,
                                        }
                                    }))
                                    .is_err()
                                {
                                    handle.close();
                                    return;
                                }
                            }

                            if let Some(exit) = attached.exit {
                                let _ = out.send_data(json!({
                                    "name": "exit",
                                    "payload": {
                                        "exitCode": exit.exit_code,
                                        "signal": exit.signal,
                                    }
                                }));
                                out.send_close(Some(descriptor_to_session_json(
                                    &attached.session,
                                    &scope.instance,
                                )));
                                handle.close();
                                return;
                            }

                            // Spawn live Process Host output forwarder directly over DataChannel.
                            let sub_manager = manager.clone();
                            let sub_out = Arc::clone(&out);
                            let sub_stop = Arc::clone(&stop);
                            let sub_closer_ref = Arc::clone(&sub_closer);
                            let sub_tid = scope.terminal_id.clone();
                            let sub_instance = scope.instance.clone();
                            let start_seq = highest_seq.max(attached.session.latest_seq);
                            std::thread::spawn(move || {
                                pump_process_host_output(
                                    sub_manager,
                                    sub_tid,
                                    sub_instance,
                                    start_seq,
                                    sub_out,
                                    sub_stop,
                                    sub_closer_ref,
                                );
                            });

                            active_stream = Some(out);
                        }
                        Packet::Stream(StreamPacket::Data {
                            id,
                            message: Some(msg),
                            ..
                        }) => {
                            let Some(out) = active_stream.as_ref() else {
                                continue;
                            };
                            if out.stream_id != id {
                                continue;
                            }
                            handle_client_stream_command(
                                &manager,
                                &scope,
                                out,
                                &msg,
                                &mut active_controller,
                            );
                        }
                        Packet::Stream(StreamPacket::Close { .. })
                        | Packet::Stream(StreamPacket::Cancel { .. })
                        | Packet::Stream(StreamPacket::Fin { .. }) => {
                            break 'recv;
                        }
                        _ => {}
                    }
                }
            }
        }
    }

    stop.store(true, Ordering::Release);
    if let Ok(mut guard) = sub_closer.lock() {
        if let Some(stream) = guard.take() {
            let _ = stream.shutdown_both();
        }
    }
    if let Some(ctrl) = active_controller.take() {
        let _ = manager.control(TerminalControlInput {
            terminal_id: scope.terminal_id.clone(),
            generation: scope.generation,
            controller: Some(ctrl),
            renew: false,
        });
    }
    handle.close();
}

fn handle_client_stream_command(
    manager: &TerminalManager,
    scope: &AuthorizedDirectScope,
    out: &DirectStreamOut,
    msg: &Value,
    active_controller: &mut Option<String>,
) {
    let name = msg["name"].as_str().unwrap_or("");
    let payload = &msg["payload"];
    match name {
        "ack" => {}
        "input" => {
            let tid = payload["terminalId"].as_str().unwrap_or("");
            let generation = payload["generation"].as_u64().unwrap_or(0);
            let version = payload["version"].as_u64().unwrap_or(1);
            let client_seq = payload["clientSeq"].as_u64().unwrap_or(0);
            let data = payload["data"].as_str().unwrap_or("");
            if tid != scope.terminal_id || generation != scope.generation {
                return;
            }
            let write_input = TerminalWriteInput {
                identity: TerminalCommandInput {
                    terminal_id: scope.terminal_id.clone(),
                    generation: scope.generation,
                    version,
                    client_seq,
                    controller: active_controller.clone(),
                },
                data: BASE64.encode(data.as_bytes()),
            };
            match manager.write(write_input) {
                Ok(_) => {
                    let _ = out.send_data(json!({
                        "name": "inputAccepted",
                        "payload": {
                            "clientSeq": client_seq,
                            "terminalId": scope.terminal_id,
                            "generation": scope.generation,
                            "version": version,
                        }
                    }));
                }
                Err(err) => {
                    out.send_cancel(&err.code, err.message);
                }
            }
        }
        "resize" => {
            let tid = payload["terminalId"].as_str().unwrap_or("");
            let generation = payload["generation"].as_u64().unwrap_or(0);
            let version = payload["version"].as_u64().unwrap_or(1);
            let client_seq = payload["clientSeq"].as_u64().unwrap_or(0);
            let cols = payload["cols"].as_u64().unwrap_or(80) as u16;
            let rows = payload["rows"].as_u64().unwrap_or(24) as u16;
            if tid != scope.terminal_id || generation != scope.generation {
                return;
            }
            let resize_input = TerminalResizeInput {
                identity: TerminalCommandInput {
                    terminal_id: scope.terminal_id.clone(),
                    generation: scope.generation,
                    version,
                    client_seq,
                    controller: active_controller.clone(),
                },
                cols,
                rows,
            };
            match manager.resize(resize_input) {
                Ok(_) => {
                    let _ = out.send_data(json!({
                        "name": "resized",
                        "payload": {
                            "clientSeq": client_seq,
                            "terminalId": scope.terminal_id,
                            "generation": scope.generation,
                            "version": version,
                        }
                    }));
                }
                Err(err) => {
                    out.send_cancel(&err.code, err.message);
                }
            }
        }
        "control" => {
            let tid = payload["terminalId"].as_str().unwrap_or("");
            let generation = payload["generation"].as_u64().unwrap_or(0);
            let client_seq = payload["clientSeq"].as_u64().unwrap_or(0);
            let takeover = payload["takeover"].as_bool().unwrap_or(false);
            if tid != scope.terminal_id || generation != scope.generation {
                return;
            }
            if takeover && !scope.allow_takeover {
                return;
            }
            let result = if takeover {
                manager.control(TerminalControlInput {
                    terminal_id: scope.terminal_id.clone(),
                    generation: scope.generation,
                    controller: None,
                    renew: false,
                })
            } else if let Some(ctrl) = active_controller.take() {
                manager.control(TerminalControlInput {
                    terminal_id: scope.terminal_id.clone(),
                    generation: scope.generation,
                    controller: Some(ctrl),
                    renew: false,
                })
            } else {
                return;
            };
            if let Ok(val) = result {
                if takeover {
                    if let Some(ctrl) = val["controller"].as_str() {
                        *active_controller = Some(ctrl.to_string());
                    }
                }
                if let Ok(desc) = serde_json::from_value::<TerminalDescriptor>(val["session"].clone())
                {
                    let mut reply = json!({
                        "clientSeq": client_seq,
                        "humanControl": takeover,
                        "session": descriptor_to_session_json(&desc, &scope.instance),
                    });
                    if val.get("snapshot").is_some_and(|s| s.is_object()) {
                        reply["snapshot"] = val["snapshot"].clone();
                    }
                    let _ = out.send_data(json!({
                        "name": "controlChanged",
                        "payload": reply,
                    }));
                }
            }
        }
        _ => {}
    }
}

fn pump_process_host_output(
    manager: TerminalManager,
    terminal_id: String,
    instance: String,
    mut forwarded_seq: u64,
    out: Arc<DirectStreamOut>,
    stop: Arc<AtomicBool>,
    closer: Arc<Mutex<Option<LocalIpcStream>>>,
) {
    let Ok(client) = manager.require_client() else {
        return;
    };
    let Ok(mut channel) = client.subscribe_from(&terminal_id, false, Some(forwarded_seq)) else {
        return;
    };
    if let Ok(cloned) = channel.try_clone() {
        if let Ok(mut guard) = closer.lock() {
            *guard = Some(cloned);
        }
    }
    if stop.load(Ordering::Acquire) {
        let _ = channel.shutdown_both();
        return;
    }
    let Ok(Some(first)) = codec::read_response(&mut channel) else {
        return;
    };
    if !first.ok {
        return;
    }
    while !stop.load(Ordering::Acquire) {
        let Ok(Some(response)) = codec::read_response(&mut channel) else {
            break;
        };
        if !response.ok {
            break;
        }
        let Some(page) = response.result else {
            break;
        };
        if let Some(frames) = page["frames"].as_array() {
            for frame in frames {
                let Some(seq) = frame["seq"].as_u64() else {
                    continue;
                };
                if seq <= forwarded_seq {
                    continue;
                }
                forwarded_seq = seq;
                let data = frame["dataBase64"]
                    .as_str()
                    .map(decode_base64_utf8)
                    .unwrap_or_default();
                if out
                    .send_data(json!({
                        "name": "output",
                        "payload": {
                            "seq": seq,
                            "data": data,
                        }
                    }))
                    .is_err()
                {
                    return;
                }
            }
        }
        let process = &page["process"];
        if process["state"] != "running" {
            let latest = page["latestSeq"].as_u64().unwrap_or(forwarded_seq);
            if forwarded_seq < latest {
                continue;
            }
            let exit_code = process["exit"]["exitCode"].as_i64().unwrap_or(-1);
            let signal = process["exit"]["signal"].as_i64();
            let mut exit_payload = json!({ "exitCode": exit_code });
            if let Some(sig) = signal.filter(|s| *s != 0) {
                exit_payload["signal"] = json!(sig);
            }
            let _ = out.send_data(json!({
                "name": "exit",
                "payload": exit_payload,
            }));
            let close_session = serde_json::from_value::<TerminalDescriptor>(
                process["terminal"].clone(),
            )
            .ok()
            .map(|desc| descriptor_to_session_json(&desc, &instance));
            out.send_close(close_session);
            return;
        }
    }
}

fn decode_base64_utf8(encoded: &str) -> String {
    match BASE64.decode(encoded) {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(_) => String::new(),
    }
}

fn descriptor_to_session_json(desc: &TerminalDescriptor, instance: &str) -> Value {
    let mut obj = json!({
        "cols": desc.cols,
        "createdAt": format_epoch_ms_iso(desc.created_at_ms),
        "generation": desc.generation,
        "humanControl": desc.human_control,
        "instance": instance,
        "latestSeq": desc.latest_seq,
        "persistent": desc.persistent,
        "pty": desc.pty,
        "rows": desc.rows,
        "state": desc.state,
        "terminalId": desc.terminal_id,
        "version": desc.version,
    });
    if let Some(cmd) = &desc.command {
        obj["command"] = json!(cmd);
    }
    if let Some(cwd) = &desc.cwd {
        obj["cwd"] = json!(cwd);
    }
    if let Some(name) = &desc.name {
        obj["name"] = json!(name);
    }
    if let Some(ws) = &desc.workspace {
        obj["workspace"] = json!(ws);
    }
    obj
}

fn format_epoch_ms_iso(ms: u128) -> String {
    let secs = (ms / 1000) as i64;
    let millis = (ms % 1000) as u32;
    // Civil date from Unix days (Howard Hinnant's algorithm).
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}
const ENVELOPE_SERVICE: &str = "envelope";
const RECEIVE_WINDOW: u32 = 256 * 1024;
