pub mod channel;
pub mod output_budget;
pub mod peer;
pub mod router;
pub mod rpc;
pub mod secure;
pub mod stream;

use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::io::{Read, Write};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;
use std::time::Duration;

use serde_json::Value;

use crate::envelope::{Address, Envelope, EnvelopeDecoder, encode as encode_envelope};
use crate::frame::{
    FRAME_MAX_DATA_SIZE, Frame, FrameDecoder, FrameEvent, FrameProtocol, FrameRole,
    RESET_UNSUPPORTED_SERVICE, encode_frame,
};
use crate::packet::{EventPacket, Packet, StreamError, StreamPacket};
use devshell_worker_core::rpc::error::RpcError as WorkerRpcError;

use channel::LocalIpcStream;
use output_budget::OutputCredit;
use rpc::dispatch_rpc;
use stream::{
    ActiveStreams, ByteService, StreamInputCommand, StreamKey, StreamToken, WindowCredit,
    complete_stream_open, current_stream, dispatch_stream, fail_stream, finish_stream_if_ready,
    message_stream_envelope, stream_envelope,
};

pub use stream::{
    MessageStreamSender, MessageStreamServiceFactory, MessageStreamSession, StreamReader,
    StreamService, StreamServiceFactory, StreamWriter,
};

pub const ENVELOPE_SERVICE: &str = "envelope";
pub const RECEIVE_WINDOW: u32 = 256 * 1024;
pub const NOTIFICATION_PENDING_BYTES: usize = 256 * 1024;
const POLL_INTERVAL: Duration = Duration::from_millis(20);

#[derive(Clone, Debug)]
pub enum EndpointError {
    Structured(WorkerRpcError),
    Transport(String),
}

impl EndpointError {
    pub fn into_stream_error(self) -> StreamError {
        match self {
            Self::Structured(error) => StreamError {
                message: error.message,
                code: Some(error.code),
                details: error.details,
                retryable: Some(error.retryable),
            },
            Self::Transport(message) => StreamError {
                message,
                code: None,
                details: None,
                retryable: None,
            },
        }
    }
}

impl fmt::Display for EndpointError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Structured(error) => f.write_str(&error.message),
            Self::Transport(message) => f.write_str(message),
        }
    }
}

impl From<WorkerRpcError> for EndpointError {
    fn from(error: WorkerRpcError) -> Self {
        Self::Structured(error)
    }
}

impl From<String> for EndpointError {
    fn from(message: String) -> Self {
        Self::Transport(message)
    }
}

impl From<&str> for EndpointError {
    fn from(message: &str) -> Self {
        Self::Transport(message.to_string())
    }
}

#[derive(Clone)]
pub struct EndpointContext {
    host: String,
    management_host: String,
    pub router: Arc<dyn devshell_worker_core::rpc::RpcDispatcher>,
    pub peer_router: Arc<router::EndpointRouter>,
    stream_factories: Vec<Arc<dyn StreamServiceFactory>>,
    message_stream_factories: Vec<Arc<dyn MessageStreamServiceFactory>>,
}

impl EndpointContext {
    pub fn new(instance: &str, router: Arc<dyn devshell_worker_core::rpc::RpcDispatcher>) -> Self {
        let host = format!("{instance}-worker");
        let peer_router = Arc::new(router::EndpointRouter::new(host.clone()));
        Self {
            host,
            management_host: instance.to_string(),
            router,
            peer_router,
            stream_factories: Vec::new(),
            message_stream_factories: Vec::new(),
        }
    }

    pub fn with_stream_factory(mut self, factory: Arc<dyn StreamServiceFactory>) -> Self {
        self.stream_factories.push(factory);
        self
    }

    pub fn with_message_stream_factory(
        mut self,
        factory: Arc<dyn MessageStreamServiceFactory>,
    ) -> Self {
        self.message_stream_factories.push(factory);
        self
    }
}

pub enum EndpointEvent {
    ChannelData(Vec<u8>),
    ChannelClosed,
    ChannelFailed(String),
    WakeNotifications,
    WakeSecure,
    Outbound(Envelope),
    StreamOpened {
        id: StreamToken,
        result: Result<ByteService, EndpointError>,
        input: Receiver<StreamInputCommand>,
    },
    StreamData {
        id: StreamToken,
        data: Vec<u8>,
        credit: OutputCredit,
    },
    StreamInputFinished {
        id: StreamToken,
    },
    StreamOutputFinished {
        id: StreamToken,
    },
    StreamFailed {
        id: StreamToken,
        error: EndpointError,
    },
    MessageStreamPacket {
        id: StreamToken,
        packet: StreamPacket,
    },
    FrameWindowConsume {
        stream_id: u32,
        bytes: u32,
    },
}

pub struct PendingOutput {
    pub _credit: Option<OutputCredit>,
    pub notification: bool,
    pub data: Vec<u8>,
    pub offset: usize,
}

struct EndpointState {
    link_id: u64,
    frame: FrameProtocol,
    envelope_decoder: EnvelopeDecoder,
    envelope_stream: Option<u32>,
    streams: ActiveStreams,
    pending: VecDeque<PendingOutput>,
    events_tx: Sender<EndpointEvent>,
    context: EndpointContext,
}

impl EndpointState {
    fn new(events_tx: Sender<EndpointEvent>, context: EndpointContext, link_id: u64) -> Self {
        Self {
            link_id,
            frame: FrameProtocol::new(FrameRole::Acceptor),
            envelope_decoder: EnvelopeDecoder::default(),
            envelope_stream: None,
            streams: HashMap::new(),
            pending: VecDeque::new(),
            events_tx,
            context,
        }
    }

    fn needs_completion_poll(&self) -> bool {
        self.streams
            .values()
            .any(|active| active.output_eof && active.service.needs_completion_poll())
    }

    fn accept_frame<W: Write>(&mut self, incoming: Frame, output: &mut W) -> Result<(), String> {
        let event = self.frame.accept_frame(incoming)?;
        match event {
            Some(FrameEvent::Open {
                stream_id, service, ..
            }) => {
                if service != ENVELOPE_SERVICE || self.envelope_stream.is_some() {
                    let reset = self.frame.reject_open(
                        stream_id,
                        RESET_UNSUPPORTED_SERVICE,
                        format!("Unsupported Endpoint service {service}."),
                    )?;
                    write_frame(output, &reset)?;
                    return Ok(());
                }
                self.envelope_stream = Some(stream_id);
                write_frame(output, &self.frame.accept_open(stream_id, RECEIVE_WINDOW)?)?;
            }
            Some(FrameEvent::Data { stream_id }) => {
                if Some(stream_id) != self.envelope_stream {
                    return Err("DATA received outside the Envelope stream.".to_string());
                }
                while let Some(data) = self.frame.read_data(stream_id)? {
                    let byte_len = u32::try_from(data.len()).map_err(|error| error.to_string())?;
                    let credit = Arc::new(WindowCredit::new(
                        stream_id,
                        byte_len,
                        self.events_tx.clone(),
                    ));
                    let dispatch_result = (|| -> Result<(), String> {
                        for envelope in self.envelope_decoder.push(&data)? {
                            self.dispatch_envelope(envelope, Some(&credit))?;
                        }
                        Ok(())
                    })();
                    match Arc::try_unwrap(credit) {
                        Ok(mut unused) => {
                            unused.disarm();
                            dispatch_result?;
                            if let Some(window) = self.frame.consume(stream_id, byte_len)? {
                                write_frame(output, &window)?;
                            }
                        }
                        Err(_shared) => {
                            dispatch_result?;
                        }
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
        Ok(())
    }

    fn dispatch_envelope(
        &mut self,
        envelope: Envelope,
        window_credit: Option<&Arc<WindowCredit>>,
    ) -> Result<(), String> {
        dispatch_inbound(
            envelope,
            &self.context,
            self.link_id,
            &mut self.streams,
            &self.events_tx,
            window_credit,
        )
    }

    fn poll_ready_streams(&mut self) -> Result<(), String> {
        poll_ready_streams(&mut self.streams, &mut self.pending, &self.context)
    }

    fn drain_and_flush<W: Write>(
        &mut self,
        wake_pending: &AtomicBool,
        output: &mut W,
    ) -> Result<(), String> {
        loop {
            if let Some(stream_id) = self.envelope_stream {
                flush_output(&mut self.frame, stream_id, &mut self.pending, output)?;
            }
            wake_pending.store(false, Ordering::Release);
            let hit_cap = drain_notifications(
                &self.context,
                self.envelope_stream.is_some(),
                &mut self.pending,
            )?;
            let flushed_any = if let Some(stream_id) = self.envelope_stream {
                flush_output(&mut self.frame, stream_id, &mut self.pending, output)?
            } else {
                false
            };
            if !(hit_cap && flushed_any) {
                break;
            }
        }
        Ok(())
    }
}

pub fn serve_ipc(mut stream: LocalIpcStream, context: EndpointContext) -> Result<(), String> {
    let input = stream
        .try_clone()
        .map_err(|error| format!("failed to clone transport IPC stream: {error}"))?;
    let result = serve(input, &mut stream, context);
    // The input thread owns a clone. Dropping only the writer can leave the
    // peer waiting forever after a dispatcher failure.
    let _ = stream.shutdown_both();
    result
}

pub fn serve<R, W>(input: R, mut output: W, context: EndpointContext) -> Result<(), String>
where
    R: Read + Send + 'static,
    W: Write,
{
    let (events_tx, events_rx) = mpsc::channel();
    spawn_channel_input(input, events_tx.clone());

    let wake_pending = Arc::new(AtomicBool::new(false));
    let wake_flag = Arc::clone(&wake_pending);
    let wake_tx = events_tx.clone();
    let _wake_guard = context
        .router
        .register_notification_waker(Arc::new(move || {
            if !wake_flag.swap(true, Ordering::AcqRel) {
                let _ = wake_tx.send(EndpointEvent::WakeNotifications);
            }
        }));

    let mut frame_decoder = FrameDecoder::default();
    struct GatewayGuard {
        router: Arc<router::EndpointRouter>,
        link_id: u64,
    }
    impl Drop for GatewayGuard {
        fn drop(&mut self) {
            self.router.clear_secure_waker(self.link_id);
            self.router.clear_gateway(self.link_id);
        }
    }
    let (gw_out_tx, gw_out_rx) = mpsc::channel::<Envelope>();
    let gw_events_tx = events_tx.clone();
    thread::spawn(move || {
        while let Ok(env) = gw_out_rx.recv() {
            if gw_events_tx.send(EndpointEvent::Outbound(env)).is_err() {
                break;
            }
        }
    });
    let gw_link_id = context.peer_router.set_gateway(gw_out_tx, Arc::new(|| {}));
    let secure_wake_pending = Arc::new(AtomicBool::new(false));
    let secure_wake_flag = Arc::clone(&secure_wake_pending);
    let secure_wake_tx = events_tx.clone();
    context.peer_router.set_secure_waker(
        gw_link_id,
        Arc::new(move || {
            if !secure_wake_flag.swap(true, Ordering::AcqRel) {
                let _ = secure_wake_tx.send(EndpointEvent::WakeSecure);
            }
        }),
    );
    let _gateway_guard = GatewayGuard {
        router: Arc::clone(&context.peer_router),
        link_id: gw_link_id,
    };
    let mut state = EndpointState::new(events_tx, context, gw_link_id);

    loop {
        let poll = if state.needs_completion_poll() {
            Some(POLL_INTERVAL)
        } else if state.streams.values().any(|s| s.credential_id.is_some()) {
            Some(Duration::from_secs(1))
        } else {
            state.context.peer_router.next_secure_poll()
        };
        let event = if let Some(poll) = poll {
            match events_rx.recv_timeout(poll) {
                Ok(event) => Some(event),
                Err(mpsc::RecvTimeoutError::Timeout) => None,
                Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(()),
            }
        } else {
            match events_rx.recv() {
                Ok(event) => Some(event),
                Err(mpsc::RecvError) => return Ok(()),
            }
        };

        if let Some(event) = event {
            match event {
                EndpointEvent::ChannelData(data) => {
                    for incoming in frame_decoder.push(&data)? {
                        state.accept_frame(incoming, &mut output)?;
                    }
                }
                EndpointEvent::ChannelClosed => return Ok(()),
                EndpointEvent::ChannelFailed(error) => return Err(error),
                EndpointEvent::WakeNotifications | EndpointEvent::WakeSecure => {}
                EndpointEvent::FrameWindowConsume { stream_id, bytes } => {
                    if state.envelope_stream == Some(stream_id)
                        && let Some(window) = state.frame.consume(stream_id, bytes)?
                    {
                        write_frame(&mut output, &window)?;
                    }
                }
                event => handle_endpoint_event(
                    event,
                    &mut state.streams,
                    &mut state.pending,
                    &state.events_tx,
                    &state.context,
                )?,
            }
        }

        secure_wake_pending.store(false, Ordering::Release);
        state.poll_ready_streams()?;
        state.drain_and_flush(&wake_pending, &mut output)?;
    }
}

/// Physical links carry opaque secure envelopes. Only the logical destination
/// opens them; authorization and RPC/Stream dispatch are identical for all links.
fn dispatch_inbound(
    envelope: Envelope,
    context: &EndpointContext,
    link_id: u64,
    streams: &mut ActiveStreams,
    events: &Sender<EndpointEvent>,
    window_credit: Option<&Arc<WindowCredit>>,
) -> Result<(), String> {
    let (envelope, credential) = if matches!(envelope.packet, Packet::Secure(_)) {
        if envelope.dest.host != context.host {
            let _ = context.peer_router.forward_secure(envelope, link_id);
            return Ok(());
        }
        match context.peer_router.open_secure(envelope) {
            Ok((inner, ack, credential)) => {
                if let Some(ack) = ack {
                    let _ = events.send(EndpointEvent::Outbound(ack));
                }
                match inner {
                    Some(envelope) => (envelope, Some(credential)),
                    None => return Ok(()),
                }
            }
            Err(_) => return Ok(()), // Unauthenticated traffic cannot tear down a transit link.
        }
    } else {
        if envelope.dest.host != context.host {
            return Err("Envelope destination is not this Endpoint.".into());
        }
        // Only Gateway ingress reaches this branch; direct-link plaintext is
        // handled exclusively by the physical liveness protocol.
        if envelope.source.host != context.management_host {
            return Ok(());
        }
        (envelope, None)
    };
    let Envelope {
        source,
        dest,
        packet,
    } = envelope;
    match packet {
        Packet::Rpc(packet) => {
            if dest.port == "peer" && source.host != context.management_host {
                return Ok(());
            }
            dispatch_rpc(
                source,
                dest,
                packet,
                events,
                context,
                link_id,
                credential.as_ref().map(|c| c.id.as_str()),
            )
        }
        Packet::Event(_) => Ok(()),
        Packet::Stream(packet) => {
            if context
                .peer_router
                .resolve_stream_packet(link_id, &source, &packet)
            {
                return Ok(());
            }
            let key = match &packet {
                StreamPacket::Open { id, .. } => {
                    Some(StreamKey::new(id.clone(), source.clone(), dest.clone()))
                }
                _ => None,
            };
            // Drop an invalidated old generation before a same-ID Open is
            // admitted under a new credential.
            if let Some(key) = &key
                && streams.get(key).is_some_and(|s| {
                    s.credential_id
                        .as_ref()
                        .is_some_and(|id| !context.peer_router.credential_active(id))
                })
            {
                streams.remove(key);
            }
            let fresh = key.as_ref().is_some_and(|key| !streams.contains_key(key));
            let is_secure = credential.is_some();
            if let Err(error) = dispatch_stream(
                source,
                dest,
                packet,
                streams,
                events,
                context,
                credential.as_ref().and_then(|c| c.metadata.as_ref()),
                credential.as_ref().map(|c| c.id.as_str()),
                window_credit,
            ) {
                if !is_secure {
                    return Err(error);
                }
                return Ok(());
            }
            if fresh && let Some(active) = key.as_ref().and_then(|key| streams.get_mut(key)) {
                active.credential_id = credential.map(|c| c.id);
            }
            Ok(())
        }
        Packet::Secure(_) => Err("Nested secure envelope.".into()),
    }
}

/// Shared application dispatch for every physical transport. Credits remain
/// owned by PendingOutput until Frame has written the complete envelope.
fn handle_endpoint_event(
    event: EndpointEvent,
    streams: &mut ActiveStreams,
    pending: &mut VecDeque<PendingOutput>,
    events_tx: &Sender<EndpointEvent>,
    context: &EndpointContext,
) -> Result<(), String> {
    let mut queue = |envelope| match context.peer_router.protect(envelope) {
        Ok(protected) => queue_envelope(pending, protected),
        Err(_) => Ok(()),
    };
    match event {
        EndpointEvent::Outbound(envelope) => {
            queue(envelope)?;
        }
        EndpointEvent::StreamOpened { id, result, input } => {
            complete_stream_open(&id, result, input, streams, events_tx)?;
        }
        EndpointEvent::StreamData { id, data, credit } => {
            if let Some(active) = current_stream(streams, &id) {
                active.send_seq += 1;
                let envelope = stream_envelope(
                    active,
                    StreamPacket::Data {
                        id: id.key.id.clone(),
                        seq: active.send_seq,
                        message: None,
                        bytes: Some(data),
                    },
                );
                match context.peer_router.protect(envelope) {
                    Ok(protected) => {
                        queue_envelope(pending, protected)?;
                        pending.back_mut().unwrap()._credit = Some(credit);
                    }
                    Err(_) => {
                        let mut active = streams.remove(&id.key).expect("current stream exists");
                        active.service.reset();
                    }
                }
            }
        }
        EndpointEvent::StreamInputFinished { id } => {
            if let Some(active) = current_stream(streams, &id) {
                active.service.input_finished();
                finish_stream_if_ready(&id.key, streams, &mut queue)?;
            }
        }
        EndpointEvent::StreamOutputFinished { id } => {
            if let Some(active) = current_stream(streams, &id) {
                active.output_eof = true;
                finish_stream_if_ready(&id.key, streams, &mut queue)?;
            }
        }
        EndpointEvent::StreamFailed { id, error } => {
            fail_stream(id, error, streams, &mut queue)?;
        }
        EndpointEvent::MessageStreamPacket { id, packet } => {
            if let Some(envelope) = message_stream_envelope(streams, &id, packet) {
                match context.peer_router.protect(envelope) {
                    Ok(protected) => queue_envelope(pending, protected)?,
                    Err(_) => {
                        if let Some(mut active) = streams.remove(&id.key) {
                            active.service.reset();
                        }
                    }
                }
            }
        }
        EndpointEvent::ChannelData(_)
        | EndpointEvent::ChannelClosed
        | EndpointEvent::ChannelFailed(_)
        | EndpointEvent::WakeNotifications
        | EndpointEvent::WakeSecure
        | EndpointEvent::FrameWindowConsume { .. } => {}
    }
    Ok(())
}

fn poll_ready_streams(
    streams: &mut ActiveStreams,
    pending: &mut VecDeque<PendingOutput>,
    context: &EndpointContext,
) -> Result<(), String> {
    context.peer_router.reap_secure(context.router.as_ref());
    streams.retain(|_, active| {
        active
            .credential_id
            .as_ref()
            .is_none_or(|id| context.peer_router.credential_active(id))
    });
    let ids = streams
        .iter()
        .filter_map(|(id, active)| active.output_eof.then_some(id.clone()))
        .collect::<Vec<_>>();
    for id in ids {
        finish_stream_if_ready(&id, streams, |envelope| {
            match context.peer_router.protect(envelope) {
                Ok(protected) => queue_envelope(pending, protected),
                Err(_) => Ok(()),
            }
        })?;
    }
    Ok(())
}

fn drain_notifications(
    context: &EndpointContext,
    connected: bool,
    pending: &mut VecDeque<PendingOutput>,
) -> Result<bool, String> {
    if !connected {
        return Ok(false);
    }
    drain_notification_queue(&context.host, &context.management_host, pending, || {
        context.router.try_pop_notification()
    })
}

pub fn drain_notification_queue(
    host: &str,
    peer_host: &str,
    pending: &mut VecDeque<PendingOutput>,
    mut pop: impl FnMut() -> Result<Option<Value>, String>,
) -> Result<bool, String> {
    // Keep the entire encoded allocation charged through partial Frame writes.
    // Permit one envelope to cross the threshold so large control events are
    // never dropped or permanently stuck behind a size check. The hard ceiling
    // is this threshold plus ENVELOPE_MAX_SIZE and its length delimiter.
    let mut bytes = pending
        .iter()
        .filter(|item| item.notification)
        .map(|item| item.data.len())
        .sum::<usize>();
    while bytes < NOTIFICATION_PENDING_BYTES {
        let Some(notification) = pop()? else {
            return Ok(false);
        };
        let method = notification
            .get("method")
            .and_then(Value::as_str)
            .ok_or_else(|| "Worker notification method is missing.".to_string())?;
        let message = notification.get("params").cloned();
        let (port, name) = match method {
            "tool.progress" => ("tool", "progress"),
            "terminal.output" => ("terminal", "output"),
            "terminal.exit" => ("terminal", "exit"),
            "terminal.error" => ("terminal", "error"),
            "terminal.control" => ("terminal", "control"),
            "devshell.command.open" => ("core", "command.open"),
            "devshell.command.close" => ("core", "command.close"),
            _ => continue,
        };
        queue_envelope(
            pending,
            Envelope {
                source: Address {
                    host: host.to_string(),
                    port: port.to_string(),
                },
                dest: Address {
                    host: peer_host.to_string(),
                    port: port.to_string(),
                },
                packet: Packet::Event(EventPacket {
                    name: name.to_string(),
                    message,
                }),
            },
        )?;
        let queued = pending.back_mut().unwrap();
        queued.notification = true;
        bytes += queued.data.len();
    }
    Ok(true)
}

pub fn queue_envelope(
    pending: &mut VecDeque<PendingOutput>,
    envelope: impl std::borrow::Borrow<Envelope>,
) -> Result<(), String> {
    pending.push_back(PendingOutput {
        _credit: None,
        notification: false,
        data: encode_envelope(envelope.borrow())?,
        offset: 0,
    });
    Ok(())
}

pub fn flush_output<W: Write>(
    frame: &mut FrameProtocol,
    stream_id: u32,
    pending: &mut VecDeque<PendingOutput>,
    output: &mut W,
) -> Result<bool, String> {
    flush_pending(frame, stream_id, pending, |frame| {
        write_frame(output, frame)
    })
}

fn flush_pending(
    frame: &mut FrameProtocol,
    stream_id: u32,
    pending: &mut VecDeque<PendingOutput>,
    mut write: impl FnMut(&Frame) -> Result<(), String>,
) -> Result<bool, String> {
    let mut flushed_any = false;
    loop {
        let Some(front) = pending.front_mut() else {
            return Ok(flushed_any);
        };
        let Some((written, data)) =
            frame.next_data_frame(stream_id, &front.data[front.offset..])?
        else {
            return Ok(flushed_any);
        };
        write(&data)?;
        front.offset += written;
        if front.offset == front.data.len() {
            pending.pop_front();
            flushed_any = true;
        }
    }
}

fn write_frame<W: Write>(output: &mut W, frame: &Frame) -> Result<(), String> {
    output
        .write_all(&encode_frame(frame)?)
        .map_err(|error| error.to_string())
}

fn spawn_channel_input<R>(mut input: R, events: Sender<EndpointEvent>)
where
    R: Read + Send + 'static,
{
    thread::spawn(move || {
        let mut buffer = vec![0u8; FRAME_MAX_DATA_SIZE];
        loop {
            match input.read(&mut buffer) {
                Ok(0) => {
                    let _ = events.send(EndpointEvent::ChannelClosed);
                    return;
                }
                Ok(read) => {
                    if events
                        .send(EndpointEvent::ChannelData(buffer[..read].to_vec()))
                        .is_err()
                    {
                        return;
                    }
                }
                Err(error) => {
                    let _ = events.send(EndpointEvent::ChannelFailed(error.to_string()));
                    return;
                }
            }
        }
    });
}
