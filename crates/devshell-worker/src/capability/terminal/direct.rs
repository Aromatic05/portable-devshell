//! Direct TUI <-> Worker WebRTC DataChannel terminal offload.
//!
//! Control authorizes a single `(terminalId, generation, takeover, seqOffset)`
//! tuple via `terminal.directOffer` and relays the SDP offer/answer. Once the
//! `str0m` DataChannel opens directly between TUI and Worker, this module
//! serves the standard `Endpoint` / `FrameProtocol` / `Envelope` / `StreamPacket`
//! `terminal.attach` protocol scoped strictly to that authorized terminal.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde_json::{Value, json};

use crate::capability::rpc::{codec, error::RpcError};
use crate::transport::endpoint::channel::LocalIpcStream;
use crate::transport::envelope::{self, Address, Envelope, EnvelopeDecoder};
use crate::transport::frame::{
    Frame, FrameDecoder, FrameEvent, FrameProtocol, FrameRole, RESET_UNSUPPORTED_SERVICE,
    encode_frame,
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
const ENVELOPE_SERVICE: &str = "envelope";
const RECEIVE_WINDOW: u32 = 256 * 1024;
const CONTROL_RENEW_INTERVAL: Duration = Duration::from_secs(10);
const CONTROL_ACQUIRE_RETRY_WINDOW: Duration = Duration::from_secs(2);
const CONTROL_ACQUIRE_RETRY_STEP: Duration = Duration::from_millis(50);
const MAX_UNACKED_BYTES: usize = 1024 * 1024;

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
        seq_offset: input.seq_offset,
    };

    std::thread::spawn(move || {
        serve_direct_channel(manager_clone, authorized, handle);
    });

    Ok(TerminalDirectOfferResult { sdp: answer_sdp })
}

#[derive(Clone)]
struct AuthorizedDirectScope {
    terminal_id: String,
    generation: u64,
    allow_takeover: bool,
    instance: String,
    seq_offset: i64,
}

impl AuthorizedDirectScope {
    fn to_client_seq(&self, worker_seq: u64) -> u64 {
        (worker_seq as i64).saturating_add(self.seq_offset).max(0) as u64
    }

    fn to_worker_seq(&self, client_seq: u64) -> u64 {
        (client_seq as i64).saturating_sub(self.seq_offset).max(0) as u64
    }
}

struct FlowControlState {
    pending: VecDeque<(u64, usize)>,
    unacked_bytes: usize,
    closed: bool,
}

struct DirectFlowControl {
    state: Mutex<FlowControlState>,
    cv: Condvar,
}

impl DirectFlowControl {
    fn new() -> Self {
        Self {
            state: Mutex::new(FlowControlState {
                pending: VecDeque::new(),
                unacked_bytes: 0,
                closed: false,
            }),
            cv: Condvar::new(),
        }
    }

    fn wait_for_budget(&self, stop: &AtomicBool) -> bool {
        let Ok(mut guard) = self.state.lock() else {
            return false;
        };
        while guard.unacked_bytes >= MAX_UNACKED_BYTES
            && !guard.closed
            && !stop.load(Ordering::Acquire)
        {
            match self.cv.wait_timeout(guard, Duration::from_millis(100)) {
                Ok((next, _)) => guard = next,
                Err(_) => return false,
            }
        }
        !guard.closed && !stop.load(Ordering::Acquire)
    }

    fn record_sent(&self, client_seq: u64, bytes: usize) {
        if let Ok(mut guard) = self.state.lock() {
            guard.pending.push_back((client_seq, bytes));
            guard.unacked_bytes = guard.unacked_bytes.saturating_add(bytes);
        }
    }

    fn ack_through(&self, through_seq: u64) {
        if let Ok(mut guard) = self.state.lock() {
            while let Some(&(seq, bytes)) = guard.pending.front() {
                if seq > through_seq {
                    break;
                }
                guard.pending.pop_front();
                guard.unacked_bytes = guard.unacked_bytes.saturating_sub(bytes);
            }
            self.cv.notify_all();
        }
    }

    fn close(&self) {
        if let Ok(mut guard) = self.state.lock() {
            guard.closed = true;
            self.cv.notify_all();
        }
    }
}

/// Stateful UTF-8 byte-stream decoder matching Node's `StringDecoder("utf8")`.
/// Buffers incomplete multi-byte sequences at chunk boundaries instead of
/// emitting U+FFFD replacement characters.
#[derive(Default)]
struct Utf8StreamDecoder {
    pending: Vec<u8>,
}

impl Utf8StreamDecoder {
    fn write(&mut self, bytes: &[u8]) -> String {
        if bytes.is_empty() {
            return String::new();
        }
        let mut combined = Vec::with_capacity(self.pending.len() + bytes.len());
        combined.extend_from_slice(&self.pending);
        combined.extend_from_slice(bytes);
        self.pending.clear();

        let mut out = String::new();
        let mut offset = 0;
        while offset < combined.len() {
            match std::str::from_utf8(&combined[offset..]) {
                Ok(valid) => {
                    out.push_str(valid);
                    break;
                }
                Err(err) => {
                    let valid_up_to = err.valid_up_to();
                    if valid_up_to > 0 {
                        if let Ok(valid) =
                            std::str::from_utf8(&combined[offset..offset + valid_up_to])
                        {
                            out.push_str(valid);
                        }
                        offset += valid_up_to;
                    }
                    match err.error_len() {
                        Some(invalid_len) => {
                            out.push('\u{FFFD}');
                            offset += invalid_len;
                        }
                        None => {
                            // Incomplete UTF-8 sequence at end of chunk: retain for next frame.
                            self.pending.extend_from_slice(&combined[offset..]);
                            break;
                        }
                    }
                }
            }
        }
        out
    }

    fn finish(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let leftover = std::mem::take(&mut self.pending);
        String::from_utf8_lossy(&leftover).into_owned()
    }
}

struct DirectStreamOut {
    framed: Arc<FramedDirectLink>,
    local: Address,
    remote: Address,
    stream_id: String,
    next_seq: Mutex<u64>,
}

struct FramedDirectState {
    protocol: FrameProtocol,
    stream_id: Option<u32>,
    closed: bool,
}

/// Thread-safe wrapper around the standard Rust `FrameProtocol` state machine.
/// Enforces peer receive-window send credits on outbound writes and blocks on
/// a condition variable until `Frame::Window` replenishes credit.
struct FramedDirectLink {
    sender: DirectChannelSender,
    state: Mutex<FramedDirectState>,
    credit_cv: Condvar,
}

impl FramedDirectLink {
    fn new(sender: DirectChannelSender) -> Self {
        Self {
            sender,
            state: Mutex::new(FramedDirectState {
                protocol: FrameProtocol::new(FrameRole::Acceptor),
                stream_id: None,
                closed: false,
            }),
            credit_cv: Condvar::new(),
        }
    }

    fn accept_frame(
        &self,
        frame: Frame,
        envelope_decoder: &mut EnvelopeDecoder,
    ) -> Result<Vec<Envelope>, String> {
        let mut envelopes = Vec::new();
        let mut outbound_ctrl: Vec<Frame> = Vec::new();
        let mut wake_credit = false;
        {
            let mut guard = self
                .state
                .lock()
                .map_err(|_| "framed direct link lock poisoned".to_string())?;
            if matches!(frame, Frame::Window { .. }) {
                wake_credit = true;
            }
            match guard.protocol.accept_frame(frame)? {
                Some(FrameEvent::Open {
                    stream_id, service, ..
                }) => {
                    if service != ENVELOPE_SERVICE || guard.stream_id.is_some() {
                        let reset = guard.protocol.reject_open(
                            stream_id,
                            RESET_UNSUPPORTED_SERVICE,
                            "Unsupported direct frame service.".to_string(),
                        )?;
                        outbound_ctrl.push(reset);
                        guard.closed = true;
                        self.credit_cv.notify_all();
                        drop(guard);
                        for f in outbound_ctrl {
                            if let Ok(encoded) = encode_frame(&f) {
                                let _ = self.sender.send(encoded);
                            }
                        }
                        return Err("Unsupported direct frame service.".to_string());
                    }
                    let win = guard.protocol.accept_open(stream_id, RECEIVE_WINDOW)?;
                    guard.stream_id = Some(stream_id);
                    outbound_ctrl.push(win);
                    wake_credit = true;
                }
                Some(FrameEvent::Data { stream_id }) => {
                    while let Some(chunk) = guard.protocol.read_data(stream_id)? {
                        let len = u32::try_from(chunk.len())
                            .map_err(|_| "frame chunk exceeds u32".to_string())?;
                        if let Some(win) = guard.protocol.consume(stream_id, len)? {
                            outbound_ctrl.push(win);
                        }
                        envelopes.extend(envelope_decoder.push(&chunk)?);
                    }
                }
                Some(FrameEvent::Fin { .. }) | Some(FrameEvent::Reset { .. }) => {
                    guard.closed = true;
                    self.credit_cv.notify_all();
                    return Err("Direct frame stream closed by peer.".to_string());
                }
                None => {}
            }
        }
        if wake_credit {
            self.credit_cv.notify_all();
        }
        for f in outbound_ctrl {
            let encoded = encode_frame(&f)?;
            self.sender.send(encoded)?;
        }
        Ok(envelopes)
    }

    fn send_envelope_bytes(&self, bytes: &[u8], stop: &AtomicBool) -> Result<(), String> {
        let mut offset = 0;
        while offset < bytes.len() {
            let frame_to_send = {
                let mut guard = self
                    .state
                    .lock()
                    .map_err(|_| "framed direct link lock poisoned".to_string())?;
                loop {
                    if guard.closed || stop.load(Ordering::Acquire) {
                        return Err("Direct frame link closed.".to_string());
                    }
                    let Some(stream_id) = guard.stream_id else {
                        return Err("Direct frame stream not open.".to_string());
                    };
                    match guard.protocol.next_data_frame(stream_id, &bytes[offset..])? {
                        Some((written, frame)) => {
                            offset += written;
                            break frame;
                        }
                        None => {
                            let (next, _) = self
                                .credit_cv
                                .wait_timeout(guard, Duration::from_millis(100))
                                .map_err(|_| "framed direct link condvar poisoned".to_string())?;
                            guard = next;
                        }
                    }
                }
            };
            let encoded = encode_frame(&frame_to_send)?;
            self.sender.send(encoded)?;
        }
        Ok(())
    }

    fn close(&self) {
        if let Ok(mut guard) = self.state.lock() {
            guard.closed = true;
            self.credit_cv.notify_all();
        }
        self.sender.close();
    }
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
    let Ok(Some(first)) = codec::read_response(&mut channel) else {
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
        let Ok(Some(response)) = codec::read_response(&mut channel) else {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf8_stream_decoder_preserves_multibyte_chars_split_across_frames() {
        let mut dec = Utf8StreamDecoder::default();
        let text = "你好🚀世界";
        let bytes = text.as_bytes();
        // Split right inside the 3-byte '好' and 4-byte '🚀'
        let mut rebuilt = String::new();
        rebuilt.push_str(&dec.write(&bytes[..4]));
        rebuilt.push_str(&dec.write(&bytes[4..8]));
        rebuilt.push_str(&dec.write(&bytes[8..]));
        rebuilt.push_str(&dec.finish());
        assert_eq!(rebuilt, text);
    }

    #[test]
    fn seq_offset_maps_control_and_worker_namespaces_consistently() {
        let scope = AuthorizedDirectScope {
            terminal_id: "t1".into(),
            generation: 1,
            allow_takeover: true,
            instance: "alpha".into(),
            seq_offset: 5,
        };
        assert_eq!(scope.to_client_seq(10), 15);
        assert_eq!(scope.to_worker_seq(15), 10);
    }

    #[test]
    fn framed_direct_link_blocks_on_exhausted_peer_credit_and_resumes_on_window() {
        let (raw_tx, raw_rx) = std::sync::mpsc::channel();
        let sender = DirectChannelSender::from_test_channel(raw_tx);
        let link = Arc::new(FramedDirectLink::new(sender));
        let mut env_dec = EnvelopeDecoder::default();

        // Peer opens envelope stream with a small 256-byte receive window.
        link.accept_frame(
            Frame::Open {
                stream_id: 1,
                receive_window: 256,
                service: ENVELOPE_SERVICE.to_string(),
                metadata: Vec::new(),
            },
            &mut env_dec,
        )
        .unwrap();
        // Drain the Window reply emitted for Open.
        let _ = raw_rx.recv_timeout(Duration::from_secs(1)).unwrap();

        let stop = Arc::new(AtomicBool::new(false));
        let send_link = Arc::clone(&link);
        let send_stop = Arc::clone(&stop);
        let payload = vec![b'x'; 600];
        let writer = std::thread::spawn(move || {
            send_link.send_envelope_bytes(&payload, &send_stop).unwrap();
        });

        // Only the first 256 bytes may be emitted before peer grants more credit.
        let first_chunk = raw_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        let mut fdec = FrameDecoder::new();
        let decoded = fdec.push(&first_chunk).unwrap();
        assert_eq!(decoded.len(), 1);
        match &decoded[0] {
            Frame::Data { data, .. } => assert_eq!(data.len(), 256),
            other => panic!("expected Frame::Data, got {other:?}"),
        }
        // No second chunk may arrive while credit is exhausted.
        assert!(raw_rx.recv_timeout(Duration::from_millis(80)).is_err());

        // Grant 512 more bytes of window credit -> remaining 344 bytes flush immediately.
        link.accept_frame(
            Frame::Window {
                stream_id: 1,
                credit_delta: 512,
            },
            &mut env_dec,
        )
        .unwrap();
        let second_chunk = raw_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        let decoded2 = fdec.push(&second_chunk).unwrap();
        assert_eq!(decoded2.len(), 1);
        match &decoded2[0] {
            Frame::Data { data, .. } => assert_eq!(data.len(), 344),
            other => panic!("expected Frame::Data, got {other:?}"),
        }
        writer.join().unwrap();
    }
}

static ACTIVE_DIRECT_SENDERS: OnceLock<Mutex<HashMap<String, Vec<(u64, DirectChannelSender)>>>> =
    OnceLock::new();
static NEXT_DIRECT_REGISTRATION_ID: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(1);

fn active_direct_registry() -> &'static Mutex<HashMap<String, Vec<(u64, DirectChannelSender)>>> {
    ACTIVE_DIRECT_SENDERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn register_direct_sender(terminal_id: &str, sender: DirectChannelSender) -> u64 {
    let id = NEXT_DIRECT_REGISTRATION_ID.fetch_add(1, Ordering::Relaxed);
    if let Ok(mut guard) = active_direct_registry().lock() {
        guard
            .entry(terminal_id.to_string())
            .or_default()
            .push((id, sender));
    }
    id
}

fn unregister_direct_sender(terminal_id: &str, id: u64) {
    if let Ok(mut guard) = active_direct_registry().lock() {
        if let Some(entries) = guard.get_mut(terminal_id) {
            entries.retain(|(entry_id, _)| *entry_id != id);
            if entries.is_empty() {
                guard.remove(terminal_id);
            }
        }
    }
}

pub fn invalidate_direct_sessions(terminal_id: &str) -> usize {
    let senders = active_direct_registry()
        .lock()
        .ok()
        .and_then(|mut guard| guard.remove(terminal_id))
        .unwrap_or_default();
    let count = senders.len();
    for (_, sender) in senders {
        sender.close();
    }
    count
}
