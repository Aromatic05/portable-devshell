//! Framed transport, ACK flow control, and stateful UTF-8 decoding for direct terminal offload.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::Duration;

use crate::transport::envelope::{Envelope, EnvelopeDecoder};
use crate::transport::frame::{
    Frame, FrameEvent, FrameProtocol, FrameRole, RESET_UNSUPPORTED_SERVICE, encode_frame,
};
use crate::transport::webrtc_bridge::DirectChannelSender;

pub(super) const ENVELOPE_SERVICE: &str = "envelope";
pub(super) const RECEIVE_WINDOW: u32 = 256 * 1024;
const MAX_UNACKED_BYTES: usize = 1024 * 1024;

struct FlowControlState {
    pending: VecDeque<(u64, usize)>,
    unacked_bytes: usize,
    closed: bool,
}

pub(super) struct DirectFlowControl {
    state: Mutex<FlowControlState>,
    cv: Condvar,
}

impl DirectFlowControl {
    pub(super) fn new() -> Self {
        Self {
            state: Mutex::new(FlowControlState {
                pending: VecDeque::new(),
                unacked_bytes: 0,
                closed: false,
            }),
            cv: Condvar::new(),
        }
    }

    pub(super) fn wait_for_budget(&self, stop: &AtomicBool) -> bool {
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

    pub(super) fn record_sent(&self, client_seq: u64, bytes: usize) {
        if let Ok(mut guard) = self.state.lock() {
            guard.pending.push_back((client_seq, bytes));
            guard.unacked_bytes = guard.unacked_bytes.saturating_add(bytes);
        }
    }

    pub(super) fn ack_through(&self, through_seq: u64) {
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

    pub(super) fn close(&self) {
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
pub(super) struct Utf8StreamDecoder {
    pending: Vec<u8>,
}

impl Utf8StreamDecoder {
    pub(super) fn write(&mut self, bytes: &[u8]) -> String {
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

    pub(super) fn finish(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let leftover = std::mem::take(&mut self.pending);
        String::from_utf8_lossy(&leftover).into_owned()
    }
}

struct FramedDirectState {
    protocol: FrameProtocol,
    stream_id: Option<u32>,
    closed: bool,
}

/// Thread-safe wrapper around the standard Rust `FrameProtocol` state machine.
/// Enforces peer receive-window send credits on outbound writes and blocks on
/// a condition variable until `Frame::Window` replenishes credit.
pub(super) struct FramedDirectLink {
    sender: DirectChannelSender,
    state: Mutex<FramedDirectState>,
    credit_cv: Condvar,
}

impl FramedDirectLink {
    pub(super) fn new(sender: DirectChannelSender) -> Self {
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

    pub(super) fn accept_frame(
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

    pub(super) fn send_envelope_bytes(
        &self,
        bytes: &[u8],
        stop: &AtomicBool,
    ) -> Result<(), String> {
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
                    match guard
                        .protocol
                        .next_data_frame(stream_id, &bytes[offset..])?
                    {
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

    pub(super) fn close(&self) {
        if let Ok(mut guard) = self.state.lock() {
            guard.closed = true;
            self.credit_cv.notify_all();
        }
        self.sender.close();
    }
}

#[cfg(test)]
mod tests {
    use super::super::AuthorizedDirectScope;
    use super::*;
    use crate::transport::frame::FrameDecoder;
    use std::sync::Arc;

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
