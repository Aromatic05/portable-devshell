//! Direct terminal session loop, Process Host output pump, and control lease management.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde_json::{Value, json};

use crate::capability::rpc::codec as rpc_codec;
use crate::transport::endpoint::channel::LocalIpcStream;
use crate::transport::envelope::{self, Address, Envelope, EnvelopeDecoder};
use crate::transport::frame::FrameDecoder;
use crate::transport::packet::{Packet, StreamError, StreamPacket};
use crate::transport::webrtc_bridge::{DirectChannelEvent, DirectChannelHandle};

use super::super::adapter::TerminalManager;
use super::super::model::{
    TerminalAttachInput, TerminalCommandInput, TerminalControlInput, TerminalDescriptor,
    TerminalResizeInput, TerminalWriteInput,
};
use super::codec::{DirectFlowControl, FramedDirectLink, Utf8StreamDecoder};
use super::{AuthorizedDirectScope, register_direct_sender, unregister_direct_sender};

const DIRECT_OPEN_TIMEOUT: Duration = Duration::from_secs(15);
const CONTROL_RENEW_INTERVAL: Duration = Duration::from_secs(10);
const CONTROL_ACQUIRE_RETRY_WINDOW: Duration = Duration::from_secs(2);
const CONTROL_ACQUIRE_RETRY_STEP: Duration = Duration::from_millis(50);

struct DirectStreamOut {
    framed: Arc<FramedDirectLink>,
    local: Address,
    remote: Address,
    stream_id: String,
    next_seq: Mutex<u64>,
}


impl DirectStreamOut {
    fn send_data(&self, message: Value, stop: &AtomicBool) -> Result<(), String> {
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
        self.framed.send_envelope_bytes(&bytes, stop)
    }

    fn send_close(&self, message: Option<Value>, stop: &AtomicBool) {
        if let Ok(bytes) = envelope::encode(&Envelope {
            source: self.local.clone(),
            dest: self.remote.clone(),
            packet: Packet::Stream(StreamPacket::Close {
                id: self.stream_id.clone(),
                message,
            }),
        }) {
            let _ = self.framed.send_envelope_bytes(&bytes, stop);
        }
    }

    fn send_cancel(&self, code: &str, message: impl Into<String>, stop: &AtomicBool) {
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
            let _ = self.framed.send_envelope_bytes(&bytes, stop);
        }
    }

    fn close_channel(&self) {
        self.framed.close();
    }
}


pub(super) fn serve_direct_channel(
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
    let reg_id = register_direct_sender(&scope.terminal_id, sender.clone());
    let framed = Arc::new(FramedDirectLink::new(sender));
    let mut frame_decoder = FrameDecoder::new();
    let mut decoder = EnvelopeDecoder::default();
    let stop = Arc::new(AtomicBool::new(false));
    let sub_closer: Arc<Mutex<Option<LocalIpcStream>>> = Arc::new(Mutex::new(None));
    let active_controller: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let flow = Arc::new(DirectFlowControl::new());
    let mut active_stream: Option<Arc<DirectStreamOut>> = None;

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
                    match framed.accept_frame(frame, &mut decoder) {
                        Ok(decoded) => envelopes.extend(decoded),
                        Err(_) => break 'recv,
                    }
                }
                for env in envelopes {
                    match env.packet {
                        Packet::Stream(StreamPacket::Open { id, name, message }) => {
                            if active_stream.is_some() {
                                continue;
                            }
                            let out = Arc::new(DirectStreamOut {
                                framed: Arc::clone(&framed),
                                local: env.dest.clone(),
                                remote: env.source.clone(),
                                stream_id: id,
                                next_seq: Mutex::new(1),
                            });
                            if env.dest.port != "terminal" || name != "attach" {
                                out.send_cancel(
                                    "target.invalid",
                                    "Direct channel only allows terminal.attach.",
                                    &stop,
                                );
                                handle.close();
                                return;
                            }
                            let msg = message.unwrap_or(Value::Null);
                            let req_tid = msg["terminalId"].as_str().unwrap_or("");
                            let req_gen = msg["generation"].as_u64().unwrap_or(0);
                            let req_from_seq = msg["fromSeq"].as_u64().unwrap_or(0);
                            let req_takeover = msg["takeover"].as_bool().unwrap_or(false);

                            if req_tid != scope.terminal_id
                                || req_gen != scope.generation
                                || (req_takeover && !scope.allow_takeover)
                            {
                                out.send_cancel(
                                    "auth.forbidden",
                                    "Direct terminal attach does not match authorized scope.",
                                    &stop,
                                );
                                handle.close();
                                return;
                            }

                            let worker_from_seq = scope.to_worker_seq(req_from_seq);
                            // When resuming mid-session (req_from_seq > 0), request a VT100
                            // snapshot so cross-link cutover starts on a guaranteed UTF-8
                            // character boundary and resyncs terminal state.
                            let want_restore = req_from_seq > 0;
                            let attached = match manager.attach(TerminalAttachInput {
                                terminal_id: scope.terminal_id.clone(),
                                generation: scope.generation,
                                from_seq: worker_from_seq,
                                restore: want_restore,
                            }) {
                                Ok(res) => res,
                                Err(err) => {
                                    out.send_cancel(&err.code, err.message, &stop);
                                    handle.close();
                                    return;
                                }
                            };

                            let mut seed_payload = json!({
                                "session": descriptor_to_session_json(&attached.session, &scope),
                            });
                            if let Some(snapshot) = &attached.snapshot {
                                seed_payload["snapshot"] = json!({
                                    "seq": scope.to_client_seq(snapshot.seq),
                                    "data": snapshot.data,
                                });
                            }
                            if out
                                .send_data(
                                    json!({ "name": "seed", "payload": seed_payload }),
                                    &stop,
                                )
                                .is_err()
                            {
                                handle.close();
                                return;
                            }

                            let mut utf8 = Utf8StreamDecoder::default();
                            let mut highest_worker_seq = attached
                                .snapshot
                                .as_ref()
                                .map_or(worker_from_seq, |s| s.seq);
                            for frame in &attached.replay {
                                if frame.seq <= highest_worker_seq {
                                    continue;
                                }
                                if !flow.wait_for_budget(&stop) {
                                    handle.close();
                                    return;
                                }
                                highest_worker_seq = frame.seq;
                                let raw = BASE64.decode(&frame.data_base64).unwrap_or_default();
                                let decoded = utf8.write(&raw);
                                let client_seq = scope.to_client_seq(frame.seq);
                                flow.record_sent(client_seq, decoded.len());
                                if out
                                    .send_data(
                                        json!({
                                            "name": "output",
                                            "payload": {
                                                "seq": client_seq,
                                                "data": decoded,
                                            }
                                        }),
                                        &stop,
                                    )
                                    .is_err()
                                {
                                    handle.close();
                                    return;
                                }
                            }

                            if let Some(exit) = attached.exit {
                                let trailing = utf8.finish();
                                if !trailing.is_empty() {
                                    let _ = out.send_data(
                                        json!({
                                            "name": "output",
                                            "payload": {
                                                "seq": scope.to_client_seq(highest_worker_seq.saturating_add(1)),
                                                "data": trailing,
                                            }
                                        }),
                                        &stop,
                                    );
                                }
                                let _ = out.send_data(
                                    json!({
                                        "name": "exit",
                                        "payload": {
                                            "exitCode": exit.exit_code,
                                            "signal": exit.signal,
                                        }
                                    }),
                                    &stop,
                                );
                                out.send_close(
                                    Some(descriptor_to_session_json(&attached.session, &scope)),
                                    &stop,
                                );
                                handle.close();
                                return;
                            }

                            // Migrate & renew humanControl lease when takeover=true.
                            // Spawn live Process Host output forwarder directly over DataChannel.
                            let sub_manager = manager.clone();
                            let sub_out = Arc::clone(&out);
                            let sub_stop = Arc::clone(&stop);
                            let sub_closer_ref = Arc::clone(&sub_closer);
                            let sub_flow = Arc::clone(&flow);
                            let sub_scope = scope.clone();
                            let start_worker_seq =
                                highest_worker_seq.max(attached.session.latest_seq);
                            std::thread::spawn(move || {
                                pump_process_host_output(
                                    sub_manager,
                                    sub_scope,
                                    start_worker_seq,
                                    utf8,
                                    sub_out,
                                    sub_stop,
                                    sub_closer_ref,
                                    sub_flow,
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
                                &active_controller,
                                &flow,
                                &stop,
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
    unregister_direct_sender(&scope.terminal_id, reg_id);
    flow.close();
    framed.close();
    if let Ok(mut guard) = sub_closer.lock() {
        if let Some(stream) = guard.take() {
            let _ = stream.shutdown_both();
        }
    }
    if let Some(ctrl) = active_controller.lock().ok().and_then(|mut g| g.take()) {
        let _ = manager.control(TerminalControlInput {
            terminal_id: scope.terminal_id.clone(),
            generation: scope.generation,
            controller: Some(ctrl),
            renew: false,
        });
    }
    handle.close();
}

fn renew_control_lease_loop(
    manager: TerminalManager,
    scope: AuthorizedDirectScope,
    holder: Arc<Mutex<Option<String>>>,
    stop: Arc<AtomicBool>,
    out: Arc<DirectStreamOut>,
) {
    let mut last_renew = Instant::now();
    while !stop.load(Ordering::Acquire) {
        std::thread::sleep(Duration::from_millis(250));
        if stop.load(Ordering::Acquire) {
            return;
        }
        let current = holder.lock().ok().and_then(|g| g.clone());
        let Some(ctrl) = current else {
            return;
        };
        if last_renew.elapsed() < CONTROL_RENEW_INTERVAL {
            continue;
        }
        last_renew = Instant::now();
        if manager
            .control(TerminalControlInput {
                terminal_id: scope.terminal_id.clone(),
                generation: scope.generation,
                controller: Some(ctrl),
                renew: true,
            })
            .is_err()
        {
            if let Ok(mut guard) = holder.lock() {
                *guard = None;
            }
            out.send_cancel(
                "terminal.controlLost",
                "Direct terminal control lease renewal failed.",
                &stop,
            );
            out.close_channel();
            return;
        }
    }
}

fn handle_client_stream_command(
    manager: &TerminalManager,
    scope: &AuthorizedDirectScope,
    out: &Arc<DirectStreamOut>,
    msg: &Value,
    active_controller: &Arc<Mutex<Option<String>>>,
    flow: &DirectFlowControl,
    stop: &Arc<AtomicBool>,
) {
    let name = msg["name"].as_str().unwrap_or("");
    let payload = &msg["payload"];
    match name {
        "ack" => {
            if let Some(through_seq) = payload["throughSeq"].as_u64() {
                flow.ack_through(through_seq);
            }
        }
        "input" => {
            let tid = payload["terminalId"].as_str().unwrap_or("");
            let generation = payload["generation"].as_u64().unwrap_or(0);
            let version = payload["version"].as_u64().unwrap_or(1);
            let client_seq = payload["clientSeq"].as_u64().unwrap_or(0);
            let data = payload["data"].as_str().unwrap_or("");
            if tid != scope.terminal_id || generation != scope.generation {
                return;
            }
            let controller = active_controller.lock().ok().and_then(|g| g.clone());
            let write_input = TerminalWriteInput {
                identity: TerminalCommandInput {
                    terminal_id: scope.terminal_id.clone(),
                    generation: scope.generation,
                    version,
                    client_seq,
                    controller,
                },
                data: BASE64.encode(data.as_bytes()),
            };
            match manager.write(write_input) {
                Ok(val) => {
                    let next_version = val["version"].as_u64().unwrap_or(version);
                    let _ = out.send_data(
                        json!({
                            "name": "inputAccepted",
                            "payload": {
                                "clientSeq": client_seq,
                                "terminalId": scope.terminal_id,
                                "generation": scope.generation,
                                "version": next_version,
                            }
                        }),
                        stop,
                    );
                }
                Err(err) => {
                    out.send_cancel(&err.code, err.message, stop);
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
            let controller = active_controller.lock().ok().and_then(|g| g.clone());
            let resize_input = TerminalResizeInput {
                identity: TerminalCommandInput {
                    terminal_id: scope.terminal_id.clone(),
                    generation: scope.generation,
                    version,
                    client_seq,
                    controller,
                },
                cols,
                rows,
            };
            match manager.resize(resize_input) {
                Ok(val) => {
                    let next_version = val["version"].as_u64().unwrap_or(version);
                    let _ = out.send_data(
                        json!({
                            "name": "resized",
                            "payload": {
                                "clientSeq": client_seq,
                                "terminalId": scope.terminal_id,
                                "generation": scope.generation,
                                "version": next_version,
                            }
                        }),
                        stop,
                    );
                }
                Err(err) => {
                    out.send_cancel(&err.code, err.message, stop);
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
                if let Ok(attached) = manager.attach(TerminalAttachInput {
                    terminal_id: scope.terminal_id.clone(),
                    generation: scope.generation,
                    from_seq: 0,
                    restore: false,
                }) {
                    let _ = out.send_data(
                        json!({
                            "name": "controlChanged",
                            "payload": {
                                "clientSeq": client_seq,
                                "error": "Takeover is not authorized for this direct terminal session.",
                                "humanControl": attached.session.human_control,
                                "session": descriptor_to_session_json(&attached.session, scope),
                            }
                        }),
                        stop,
                    );
                }
                return;
            }
            let result = if takeover {
                let acquire_deadline = Instant::now() + CONTROL_ACQUIRE_RETRY_WINDOW;
                loop {
                    match manager.control(TerminalControlInput {
                        terminal_id: scope.terminal_id.clone(),
                        generation: scope.generation,
                        controller: None,
                        renew: false,
                    }) {
                        Ok(val) => break Ok(val),
                        Err(err)
                            if !stop.load(Ordering::Acquire)
                                && Instant::now() < acquire_deadline =>
                        {
                            let _ = err;
                            std::thread::sleep(CONTROL_ACQUIRE_RETRY_STEP);
                        }
                        Err(err) => break Err(err),
                    }
                }
            } else if let Some(ctrl) = active_controller.lock().ok().and_then(|mut g| g.take()) {
                manager.control(TerminalControlInput {
                    terminal_id: scope.terminal_id.clone(),
                    generation: scope.generation,
                    controller: Some(ctrl),
                    renew: false,
                })
            } else {
                if let Ok(attached) = manager.attach(TerminalAttachInput {
                    terminal_id: scope.terminal_id.clone(),
                    generation: scope.generation,
                    from_seq: 0,
                    restore: false,
                }) {
                    let _ = out.send_data(
                        json!({
                            "name": "controlChanged",
                            "payload": {
                                "clientSeq": client_seq,
                                "humanControl": attached.session.human_control,
                                "session": descriptor_to_session_json(&attached.session, scope),
                            }
                        }),
                        stop,
                    );
                }
                return;
            };
            match result {
                Ok(val) => {
                    if takeover {
                        if let Some(ctrl) = val["controller"].as_str() {
                            if let Ok(mut guard) = active_controller.lock() {
                                *guard = Some(ctrl.to_string());
                            }
                            let renew_manager = manager.clone();
                            let renew_scope = scope.clone();
                            let renew_holder = Arc::clone(active_controller);
                            let renew_stop = Arc::clone(stop);
                            let renew_out = Arc::clone(out);
                            std::thread::spawn(move || {
                                renew_control_lease_loop(
                                    renew_manager,
                                    renew_scope,
                                    renew_holder,
                                    renew_stop,
                                    renew_out,
                                );
                            });
                        }
                    }
                    if let Ok(desc) =
                        serde_json::from_value::<TerminalDescriptor>(val["session"].clone())
                    {
                        let mut reply = json!({
                            "clientSeq": client_seq,
                            "humanControl": takeover,
                            "session": descriptor_to_session_json(&desc, scope),
                        });
                        if let Some(snap) = val.get("snapshot").filter(|s| s.is_object()) {
                            let snap_seq = snap["seq"].as_u64().unwrap_or(0);
                            let snap_data = snap["data"].as_str().unwrap_or("");
                            reply["snapshot"] = json!({
                                "seq": scope.to_client_seq(snap_seq),
                                "data": snap_data,
                            });
                        }
                        let _ = out.send_data(
                            json!({
                                "name": "controlChanged",
                                "payload": reply,
                            }),
                            stop,
                        );
                    }
                }
                Err(err) => {
                    if let Ok(attached) = manager.attach(TerminalAttachInput {
                        terminal_id: scope.terminal_id.clone(),
                        generation: scope.generation,
                        from_seq: 0,
                        restore: false,
                    }) {
                        let _ = out.send_data(
                            json!({
                                "name": "controlChanged",
                                "payload": {
                                    "clientSeq": client_seq,
                                    "error": err.message,
                                    "humanControl": attached.session.human_control,
                                    "session": descriptor_to_session_json(&attached.session, scope),
                                }
                            }),
                            stop,
                        );
                    }
                }
            }
        }
        _ => {}
    }
}

#[allow(clippy::too_many_arguments)]
fn pump_process_host_output(
    manager: TerminalManager,
    scope: AuthorizedDirectScope,
    mut forwarded_worker_seq: u64,
    mut utf8: Utf8StreamDecoder,
    out: Arc<DirectStreamOut>,
    stop: Arc<AtomicBool>,
    closer: Arc<Mutex<Option<LocalIpcStream>>>,
    flow: Arc<DirectFlowControl>,
) {
    let fail_direct = |reason: &str| {
        if !stop.load(Ordering::Acquire) {
            out.send_cancel("terminal.directBroken", reason, &stop);
            out.close_channel();
        }
    };

    let Ok(client) = manager.require_client() else {
        fail_direct("Process Host is unavailable.");
        return;
    };
    let Ok(mut channel) =
        client.subscribe_from(&scope.terminal_id, false, Some(forwarded_worker_seq))
    else {
        fail_direct("Failed to subscribe to Process Host terminal output.");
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
    let Ok(Some(first)) = rpc_codec::read_response(&mut channel) else {
        fail_direct("Process Host terminal stream closed before handshake.");
        return;
    };
    if !first.ok {
        fail_direct("Process Host rejected terminal stream.");
        return;
    }
    let mut last_human_control = first
        .result
        .as_ref()
        .and_then(|result| result["process"]["humanControl"].as_bool());

    while !stop.load(Ordering::Acquire) {
        let Ok(Some(response)) = rpc_codec::read_response(&mut channel) else {
            fail_direct("Process Host terminal stream disconnected.");
            return;
        };
        if !response.ok {
            fail_direct("Process Host terminal stream error.");
            return;
        }
        let Some(page) = response.result else {
            fail_direct("Process Host terminal stream returned empty page.");
            return;
        };
        if let Some(frames) = page["frames"].as_array() {
            for frame in frames {
                let Some(worker_seq) = frame["seq"].as_u64() else {
                    continue;
                };
                if worker_seq <= forwarded_worker_seq {
                    continue;
                }
                if !flow.wait_for_budget(&stop) {
                    return;
                }
                forwarded_worker_seq = worker_seq;
                let raw = frame["dataBase64"]
                    .as_str()
                    .and_then(|b64| BASE64.decode(b64).ok())
                    .unwrap_or_default();
                let data = utf8.write(&raw);
                let client_seq = scope.to_client_seq(worker_seq);
                flow.record_sent(client_seq, data.len());
                if out
                    .send_data(
                        json!({
                            "name": "output",
                            "payload": {
                                "seq": client_seq,
                                "data": data,
                            }
                        }),
                        &stop,
                    )
                    .is_err()
                {
                    return;
                }
            }
        }
        let process = &page["process"];
        let human_control = process["humanControl"].as_bool().unwrap_or(false);
        if last_human_control != Some(human_control) {
            let changed_from = last_human_control;
            last_human_control = Some(human_control);
            if changed_from.is_some() {
                if let Ok(latest) =
                    serde_json::from_value::<TerminalDescriptor>(process["terminal"].clone())
                {
                    let _ = out.send_data(
                        json!({
                            "name": "controlChanged",
                            "payload": {
                                "clientSeq": 0,
                                "humanControl": human_control,
                                "session": descriptor_to_session_json(&latest, &scope),
                            }
                        }),
                        &stop,
                    );
                }
            }
        }
        if process["state"] != "running" {
            let latest = page["latestSeq"].as_u64().unwrap_or(forwarded_worker_seq);
            if forwarded_worker_seq < latest {
                continue;
            }
            let trailing = utf8.finish();
            if !trailing.is_empty() {
                let _ = out.send_data(
                    json!({
                        "name": "output",
                        "payload": {
                            "seq": scope.to_client_seq(forwarded_worker_seq.saturating_add(1)),
                            "data": trailing,
                        }
                    }),
                    &stop,
                );
            }
            let exit_code = process["exit"]["exitCode"].as_i64().unwrap_or(-1);
            let signal = process["exit"]["signal"].as_i64();
            let mut exit_payload = json!({ "exitCode": exit_code });
            if let Some(sig) = signal.filter(|s| *s != 0) {
                exit_payload["signal"] = json!(sig);
            }
            let _ = out.send_data(
                json!({
                    "name": "exit",
                    "payload": exit_payload,
                }),
                &stop,
            );
            let close_session = serde_json::from_value::<TerminalDescriptor>(
                process["terminal"].clone(),
            )
            .ok()
            .map(|desc| descriptor_to_session_json(&desc, &scope));
            out.send_close(close_session, &stop);
            return;
        }
    }
}

fn descriptor_to_session_json(desc: &TerminalDescriptor, scope: &AuthorizedDirectScope) -> Value {
    let mut obj = json!({
        "cols": desc.cols,
        "createdAt": format_epoch_ms_iso(desc.created_at_ms),
        "generation": desc.generation,
        "humanControl": desc.human_control,
        "instance": scope.instance,
        "latestSeq": scope.to_client_seq(desc.latest_seq),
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

