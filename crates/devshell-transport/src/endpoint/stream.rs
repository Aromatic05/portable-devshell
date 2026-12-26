use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{Shutdown, TcpStream};
use std::process::{ChildStdin, ChildStdout};
use std::sync::mpsc::{self, Receiver, Sender, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::thread;

use serde_json::Value;

use crate::envelope::{Address, Envelope};
use crate::frame::FRAME_MAX_DATA_SIZE;
use crate::packet::stream::{ExecService, TcpService};
use crate::packet::{Packet, StreamError, StreamPacket};
use devshell_worker_core::rpc::request::RpcOwner;

use super::output_budget::OutputBudget;
use super::{EndpointContext, EndpointError, EndpointEvent};

pub const STREAM_INPUT_QUEUE_CAPACITY: usize = 16_384;

pub struct WindowCredit {
    stream_id: u32,
    bytes: u32,
    events: Sender<EndpointEvent>,
}

impl WindowCredit {
    pub(in crate::endpoint) fn new(
        stream_id: u32,
        bytes: u32,
        events: Sender<EndpointEvent>,
    ) -> Self {
        Self {
            stream_id,
            bytes,
            events,
        }
    }

    pub(in crate::endpoint) fn disarm(&mut self) {
        self.bytes = 0;
    }
}

impl Drop for WindowCredit {
    fn drop(&mut self) {
        if self.bytes > 0 {
            let _ = self.events.send(EndpointEvent::FrameWindowConsume {
                stream_id: self.stream_id,
                bytes: self.bytes,
            });
        }
    }
}

pub trait StreamWriter: Send {
    fn write(&mut self, data: &[u8]) -> Result<(), EndpointError>;
    fn finish(&mut self) -> Result<(), EndpointError> {
        Ok(())
    }
}

pub trait StreamReader: Send {
    fn read(&mut self, buffer: &mut [u8]) -> Result<usize, EndpointError>;
}

pub trait StreamService: Send {
    fn take_input(&mut self) -> Result<Box<dyn StreamWriter>, EndpointError>;
    fn take_output(&mut self) -> Result<Box<dyn StreamReader>, EndpointError>;
    fn output_complete(&mut self) -> Result<bool, EndpointError> {
        Ok(true)
    }
    fn input_finished(&mut self) {}
    fn close_message(&self) -> Option<Value> {
        None
    }
    fn reset(&mut self) {}
}

pub trait StreamServiceFactory: Send + Sync {
    fn open(
        &self,
        port: &str,
        name: &str,
        message: Value,
    ) -> Option<Result<Box<dyn StreamService>, EndpointError>>;
}

/// Wire identity of an inbound stream, scoped to both logical addresses.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct StreamKey {
    pub id: String,
    pub source: Address,
    pub dest: Address,
}

impl StreamKey {
    pub fn new(id: impl Into<String>, source: Address, dest: Address) -> Self {
        Self {
            id: id.into(),
            source,
            dest,
        }
    }
}

/// A local generation distinguishes asynchronous events from reused wire identities.
#[derive(Clone, Debug)]
pub struct StreamToken {
    pub key: StreamKey,
    pub generation: Arc<()>,
}

impl StreamToken {
    pub fn new(key: StreamKey) -> Self {
        Self {
            key,
            generation: Arc::new(()),
        }
    }
}

pub type ActiveStreams = HashMap<StreamKey, ActiveStream>;

pub fn current_stream<'a>(
    streams: &'a mut ActiveStreams,
    token: &StreamToken,
) -> Option<&'a mut ActiveStream> {
    streams
        .get_mut(&token.key)
        .filter(|active| Arc::ptr_eq(&active.generation, &token.generation))
}

/// Outbound sender for JSON-message bidirectional streams (e.g. terminal:attach).
#[derive(Clone)]
pub struct MessageStreamSender {
    token: StreamToken,
    events: Sender<EndpointEvent>,
    next_seq: Arc<Mutex<u64>>,
}

impl MessageStreamSender {
    fn new(token: StreamToken, events: Sender<EndpointEvent>) -> Self {
        Self {
            token,
            events,
            next_seq: Arc::new(Mutex::new(1)),
        }
    }

    fn send_packet(&self, packet: StreamPacket) -> Result<(), String> {
        self.events
            .send(EndpointEvent::MessageStreamPacket {
                id: self.token.clone(),
                packet,
            })
            .map_err(|err| err.to_string())
    }

    pub fn send_message(&self, message: Value) -> Result<(), String> {
        let mut seq_guard = self.next_seq.lock().unwrap_or_else(|e| e.into_inner());
        let seq = *seq_guard;
        *seq_guard += 1;
        self.send_packet(StreamPacket::Data {
            id: self.token.key.id.clone(),
            seq,
            message: Some(message),
            bytes: None,
        })
    }

    pub fn send_close(&self, message: Option<Value>) {
        let _ = self.send_packet(StreamPacket::Close {
            id: self.token.key.id.clone(),
            message,
        });
    }

    pub fn send_cancel(&self, code: &str, message: impl Into<String>) {
        let _ = self.send_packet(StreamPacket::Cancel {
            id: self.token.key.id.clone(),
            error: Some(StreamError {
                message: message.into(),
                code: Some(code.to_string()),
                details: None,
                retryable: Some(false),
            }),
        });
    }
}

/// Resolve a message event only against its original stream generation.
pub fn message_stream_envelope(
    streams: &mut ActiveStreams,
    token: &StreamToken,
    packet: StreamPacket,
) -> Option<Envelope> {
    let terminal = matches!(
        &packet,
        StreamPacket::Close { .. } | StreamPacket::Cancel { .. }
    );
    let active = current_stream(streams, token)?;
    let envelope = stream_envelope(active, packet);
    if terminal {
        streams.remove(&token.key);
    }
    Some(envelope)
}

pub trait MessageStreamSession: Send {
    fn on_message(&mut self, message: Value);
    fn on_fin(&mut self) {}
    fn on_close(&mut self) {}
}

pub trait MessageStreamServiceFactory: Send + Sync {
    fn handles(&self, port: &str, name: &str) -> bool;
    fn open(
        &self,
        port: &str,
        name: &str,
        message: Value,
        sender: MessageStreamSender,
        credential_metadata: Option<&Value>,
        owner: Option<RpcOwner>,
    ) -> Option<Result<Box<dyn MessageStreamSession>, EndpointError>>;
}

pub enum StreamInputCommand {
    Data(Vec<u8>, Option<Arc<WindowCredit>>),
    Message(Value, Option<Arc<WindowCredit>>),
    Finish,
}

pub enum StreamInput {
    Tcp(TcpStream),
    Exec(Option<ChildStdin>),
    Custom(Box<dyn StreamWriter>),
}

impl StreamInput {
    fn write(&mut self, data: &[u8]) -> Result<(), EndpointError> {
        match self {
            Self::Tcp(stream) => stream
                .write_all(data)
                .map_err(|error| EndpointError::from(format!("network.tcp write failed: {error}"))),
            Self::Exec(stdin) => stdin
                .as_mut()
                .ok_or_else(|| EndpointError::from("process.exec stdin is closed."))?
                .write_all(data)
                .map_err(|error| {
                    EndpointError::from(format!("process.exec stdin write failed: {error}"))
                }),
            Self::Custom(writer) => writer.write(data),
        }
    }

    fn finish(&mut self) -> Result<(), EndpointError> {
        match self {
            Self::Tcp(stream) => stream.shutdown(Shutdown::Write).map_err(|error| {
                EndpointError::from(format!("network.tcp half-close failed: {error}"))
            }),
            Self::Exec(stdin) => {
                stdin.take();
                Ok(())
            }
            Self::Custom(writer) => writer.finish(),
        }
    }
}

pub enum StreamOutput {
    Tcp(TcpStream),
    Exec(ChildStdout),
    Custom(Box<dyn StreamReader>),
}

impl StreamOutput {
    fn read(&mut self, buffer: &mut [u8]) -> Result<usize, EndpointError> {
        match self {
            Self::Tcp(stream) => stream
                .read(buffer)
                .map_err(|error| EndpointError::from(format!("network.tcp read failed: {error}"))),
            Self::Exec(stdout) => stdout.read(buffer).map_err(|error| {
                EndpointError::from(format!("process.exec stdout read failed: {error}"))
            }),
            Self::Custom(reader) => reader.read(buffer),
        }
    }
}

pub enum ByteService {
    Opening(Arc<()>),
    OpeningMessage(Arc<()>),
    Tcp(TcpService),
    Exec(ExecService),
    Custom(Box<dyn StreamService>),
    Message(Box<dyn MessageStreamSession>),
}

impl ByteService {
    pub fn open(
        port: &str,
        name: &str,
        message: Option<Value>,
        context: &EndpointContext,
    ) -> Result<Self, EndpointError> {
        let message = message.unwrap_or(Value::Null);
        match (port, name) {
            ("network", "tcp") => TcpService::open(
                &serde_json::to_vec(&message)
                    .map_err(|error| EndpointError::from(error.to_string()))?,
            )
            .map(Self::Tcp)
            .map_err(EndpointError::from),
            ("process", "exec") => ExecService::open(
                &serde_json::to_vec(&message)
                    .map_err(|error| EndpointError::from(error.to_string()))?,
            )
            .map(Self::Exec)
            .map_err(EndpointError::from),
            _ => {
                for factory in &context.stream_factories {
                    if let Some(result) = factory.open(port, name, message.clone()) {
                        return result.map(Self::Custom);
                    }
                }
                Err(EndpointError::from(format!(
                    "Unsupported Stream {port}:{name}."
                )))
            }
        }
    }

    pub fn take_input(&mut self) -> Result<StreamInput, EndpointError> {
        match self {
            Self::Opening(_) | Self::OpeningMessage(_) => {
                Err(EndpointError::from("Stream is still opening."))
            }
            Self::Tcp(service) => service
                .clone_stream()
                .map(StreamInput::Tcp)
                .map_err(EndpointError::from),
            Self::Exec(service) => service
                .take_stdin()
                .map(|value| StreamInput::Exec(Some(value)))
                .map_err(EndpointError::from),
            Self::Custom(service) => service.take_input().map(StreamInput::Custom),
            Self::Message(_) => Err(EndpointError::from("Message stream has no byte input.")),
        }
    }

    pub fn take_output(&mut self) -> Result<StreamOutput, EndpointError> {
        match self {
            Self::Opening(_) | Self::OpeningMessage(_) => {
                Err(EndpointError::from("Stream is still opening."))
            }
            Self::Tcp(service) => service
                .clone_stream()
                .map(StreamOutput::Tcp)
                .map_err(EndpointError::from),
            Self::Exec(service) => service
                .take_stdout()
                .map(StreamOutput::Exec)
                .map_err(EndpointError::from),
            Self::Custom(service) => service.take_output().map(StreamOutput::Custom),
            Self::Message(_) => Err(EndpointError::from("Message stream has no byte output.")),
        }
    }

    pub fn output_complete(&mut self) -> Result<bool, EndpointError> {
        match self {
            Self::Opening(_) | Self::OpeningMessage(_) => Ok(false),
            Self::Tcp(_) => Ok(true),
            Self::Exec(service) => service.poll_status().map_err(EndpointError::from),
            Self::Custom(service) => service.output_complete(),
            Self::Message(_) => Ok(false),
        }
    }

    pub fn needs_completion_poll(&self) -> bool {
        matches!(self, Self::Exec(_))
    }

    pub fn input_finished(&mut self) {
        if let Self::Custom(service) = self {
            service.input_finished();
        }
    }

    pub fn close_message(&self) -> Option<Value> {
        match self {
            Self::Custom(service) => service.close_message(),
            Self::Opening(_)
            | Self::OpeningMessage(_)
            | Self::Tcp(_)
            | Self::Exec(_)
            | Self::Message(_) => None,
        }
    }

    pub fn reset(&mut self) {
        match self {
            Self::Opening(_) | Self::OpeningMessage(_) => {}
            Self::Tcp(service) => service.reset(),
            Self::Exec(service) => service.reset(),
            Self::Custom(service) => service.reset(),
            Self::Message(session) => session.on_close(),
        }
    }
}

pub struct ActiveStream {
    pub credential_id: Option<String>,
    pub generation: Arc<()>,
    pub service: ByteService,
    pub output_budget: Arc<OutputBudget>,
    pub input: SyncSender<StreamInputCommand>,
    pub source: Address,
    pub dest: Address,
    pub recv_seq: u64,
    pub send_seq: u64,
    pub output_eof: bool,
}

impl Drop for ActiveStream {
    fn drop(&mut self) {
        self.output_budget.cancel();
        self.service.reset();
    }
}

impl ActiveStream {
    pub fn opening<F>(
        id: String,
        source: Address,
        dest: Address,
        events: Sender<EndpointEvent>,
        open: F,
    ) -> Self
    where
        F: FnOnce() -> Result<ByteService, EndpointError> + Send + 'static,
    {
        let (input, receiver) = mpsc::sync_channel(STREAM_INPUT_QUEUE_CAPACITY);
        let token = StreamToken::new(StreamKey::new(id, dest.clone(), source.clone()));
        let generation = Arc::clone(&token.generation);
        thread::spawn(move || {
            let result = open();
            let _ = events.send(EndpointEvent::StreamOpened {
                id: token,
                result,
                input: receiver,
            });
        });
        Self {
            credential_id: None,
            generation: Arc::clone(&generation),
            service: ByteService::Opening(generation),
            output_budget: Arc::new(OutputBudget::default()),
            input,
            source,
            dest,
            recv_seq: 0,
            send_seq: 0,
            output_eof: false,
        }
    }

    pub fn opening_message<F>(
        id: String,
        source: Address,
        dest: Address,
        events: Sender<EndpointEvent>,
        open: F,
    ) -> Self
    where
        F: FnOnce(MessageStreamSender) -> Result<Box<dyn MessageStreamSession>, EndpointError>
            + Send
            + 'static,
    {
        let (input, receiver) = mpsc::sync_channel(STREAM_INPUT_QUEUE_CAPACITY);
        let token = StreamToken::new(StreamKey::new(id, dest.clone(), source.clone()));
        let generation = Arc::clone(&token.generation);
        let sender = MessageStreamSender::new(token.clone(), events.clone());
        thread::spawn(move || {
            let result = open(sender).map(ByteService::Message);
            let _ = events.send(EndpointEvent::StreamOpened {
                id: token,
                result,
                input: receiver,
            });
        });
        Self {
            credential_id: None,
            generation: Arc::clone(&generation),
            service: ByteService::OpeningMessage(generation),
            output_budget: Arc::new(OutputBudget::default()),
            input,
            source,
            dest,
            recv_seq: 0,
            send_seq: 0,
            output_eof: false,
        }
    }

    pub fn open(
        id: &str,
        source: Address,
        dest: Address,
        mut service: ByteService,
        events: Sender<EndpointEvent>,
    ) -> Result<Self, EndpointError> {
        let input = match service.take_input() {
            Ok(input) => input,
            Err(error) => {
                service.reset();
                return Err(error);
            }
        };
        let output = match service.take_output() {
            Ok(output) => output,
            Err(error) => {
                service.reset();
                return Err(error);
            }
        };
        let (input_tx, input_rx) = mpsc::sync_channel(STREAM_INPUT_QUEUE_CAPACITY);
        let token = StreamToken::new(StreamKey::new(id, dest.clone(), source.clone()));
        spawn_stream_input(token.clone(), input, input_rx, events.clone());
        let output_budget = Arc::new(OutputBudget::default());
        spawn_stream_output(token.clone(), output, events, Arc::clone(&output_budget));
        Ok(Self {
            credential_id: None,
            generation: token.generation,
            service,
            output_budget,
            input: input_tx,
            source,
            dest,
            recv_seq: 0,
            send_seq: 0,
            output_eof: false,
        })
    }

    pub fn message(token: &StreamToken, session: Box<dyn MessageStreamSession>) -> Self {
        let (input_tx, _input_rx) = mpsc::sync_channel(STREAM_INPUT_QUEUE_CAPACITY);
        Self {
            credential_id: None,
            generation: Arc::clone(&token.generation),
            service: ByteService::Message(session),
            output_budget: Arc::new(OutputBudget::default()),
            input: input_tx,
            source: token.key.dest.clone(),
            dest: token.key.source.clone(),
            recv_seq: 0,
            send_seq: 0,
            output_eof: false,
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub fn dispatch_stream(
    source: Address,
    dest: Address,
    packet: StreamPacket,
    streams: &mut ActiveStreams,
    events: &Sender<EndpointEvent>,
    context: &EndpointContext,
    credential_metadata: Option<&Value>,
    credential_id: Option<&str>,
    window_credit: Option<&Arc<WindowCredit>>,
) -> Result<(), String> {
    match packet {
        StreamPacket::Open { id, name, message } => {
            let key = StreamKey::new(id.clone(), source.clone(), dest.clone());
            if streams.contains_key(&key) {
                // A duplicate Open must not replace an existing stream.
                return Ok(());
            }
            if let Some(factory) = context
                .message_stream_factories
                .iter()
                .find(|factory| factory.handles(&dest.port, &name))
                .cloned()
            {
                let open_payload = message.unwrap_or(Value::Null);
                let metadata = credential_metadata.cloned();
                let owner = credential_id.map(|cid| {
                    (
                        source.host.clone(),
                        source.port.clone(),
                        dest.port.clone(),
                        cid.to_string(),
                    )
                });
                let port = dest.port.clone();
                let active = ActiveStream::opening_message(
                    id,
                    dest,
                    source,
                    events.clone(),
                    move |sender| match factory.open(
                        &port,
                        &name,
                        open_payload,
                        sender,
                        metadata.as_ref(),
                        owner,
                    ) {
                        Some(result) => result,
                        None => Err(EndpointError::from(format!(
                            "Unsupported Stream {port}:{name}."
                        ))),
                    },
                );
                streams.insert(key, active);
                return Ok(());
            }
            // Register the input queue before returning to dispatch so DATA,
            // FIN and cancellation retain their arrival order while opening.
            let context = context.clone();
            let port = dest.port.clone();
            let active = ActiveStream::opening(id, dest, source, events.clone(), move || {
                ByteService::open(&port, &name, message, &context)
            });
            streams.insert(key, active);
        }
        StreamPacket::Data {
            id,
            seq,
            message,
            bytes,
        } => {
            // DATA already on the wire can arrive after a stream failed or
            // was cancelled. Like FIN/CLOSE, it cannot kill the shared channel.
            let key = StreamKey::new(id, source, dest);
            let Some(active) = streams.get_mut(&key) else {
                return Ok(());
            };
            let is_message = matches!(
                &active.service,
                ByteService::Message(_) | ByteService::OpeningMessage(_)
            );
            let protocol_error = if seq != active.recv_seq + 1 {
                Some(format!("Stream {} sequence is invalid.", key.id))
            } else if is_message && message.is_none() {
                Some("Stream message packet is missing payload.".to_string())
            } else if !is_message && bytes.is_none() {
                Some("Stream byte packet is invalid.".to_string())
            } else {
                None
            };
            if let Some(reason) = protocol_error {
                if let Some(active) = streams.remove(&key) {
                    let cancel = stream_envelope(
                        &active,
                        StreamPacket::Cancel {
                            id: key.id,
                            error: Some(EndpointError::from(reason).into_stream_error()),
                        },
                    );
                    drop(active);
                    events
                        .send(EndpointEvent::Outbound(cancel))
                        .map_err(|error| error.to_string())?;
                }
                return Ok(());
            }
            active.recv_seq = seq;
            if let ByteService::Message(session) = &mut active.service {
                if let Some(value) = message {
                    session.on_message(value);
                }
                return Ok(());
            }
            let command = if matches!(&active.service, ByteService::OpeningMessage(_)) {
                message.map(|value| StreamInputCommand::Message(value, window_credit.cloned()))
            } else {
                bytes.map(|data| StreamInputCommand::Data(data, window_credit.cloned()))
            };
            if let Some(command) = command
                && let Err(error) = active.input.try_send(command)
            {
                let reason = match error {
                    TrySendError::Full(_) => "Stream input queue is full.".to_string(),
                    TrySendError::Disconnected(_) => error.to_string(),
                };
                events
                    .send(EndpointEvent::StreamFailed {
                        id: StreamToken {
                            key: key.clone(),
                            generation: Arc::clone(&active.generation),
                        },
                        error: EndpointError::from(reason),
                    })
                    .map_err(|error| error.to_string())?;
            }
        }
        StreamPacket::Fin { id } => {
            let key = StreamKey::new(id, source, dest);
            if let Some(active) = streams.get_mut(&key) {
                if let ByteService::Message(session) = &mut active.service {
                    session.on_fin();
                    return Ok(());
                }
                if let Err(error) = active.input.try_send(StreamInputCommand::Finish) {
                    let reason = match error {
                        TrySendError::Full(_) => "Stream input queue is full.".to_string(),
                        TrySendError::Disconnected(_) => error.to_string(),
                    };
                    events
                        .send(EndpointEvent::StreamFailed {
                            id: StreamToken {
                                key,
                                generation: Arc::clone(&active.generation),
                            },
                            error: EndpointError::from(reason),
                        })
                        .map_err(|error| error.to_string())?;
                }
            }
        }
        StreamPacket::Close { id, .. } | StreamPacket::Cancel { id, .. } => {
            let key = StreamKey::new(id, source, dest);
            if let Some(mut active) = streams.remove(&key) {
                active.service.reset();
            }
        }
    }
    Ok(())
}

pub fn complete_stream_open(
    id: &StreamToken,
    result: Result<ByteService, EndpointError>,
    input: Receiver<StreamInputCommand>,
    streams: &mut ActiveStreams,
    events: &Sender<EndpointEvent>,
) -> Result<(), String> {
    let Some(active) = current_stream(streams, id) else {
        if let Ok(mut service) = result {
            service.reset();
        }
        return Ok(());
    };
    if !matches!(
        &active.service,
        ByteService::Opening(current) | ByteService::OpeningMessage(current)
            if Arc::ptr_eq(current, &id.generation)
    ) {
        if let Ok(mut service) = result {
            service.reset();
        }
        return Ok(());
    }
    let opened = result.and_then(|mut service| {
        if let ByteService::Message(mut session) = service {
            while let Ok(command) = input.try_recv() {
                match command {
                    StreamInputCommand::Message(value, _credit) => session.on_message(value),
                    StreamInputCommand::Finish => session.on_fin(),
                    StreamInputCommand::Data(_, _) => {}
                }
            }
            active.service = ByteService::Message(session);
            return Ok(());
        }
        let writer = match service.take_input() {
            Ok(writer) => writer,
            Err(error) => {
                service.reset();
                return Err(error);
            }
        };
        let reader = match service.take_output() {
            Ok(reader) => reader,
            Err(error) => {
                service.reset();
                return Err(error);
            }
        };
        spawn_stream_input(id.clone(), writer, input, events.clone());
        spawn_stream_output(
            id.clone(),
            reader,
            events.clone(),
            Arc::clone(&active.output_budget),
        );
        active.service = service;
        Ok(())
    });
    if let Err(error) = opened {
        events
            .send(EndpointEvent::StreamFailed {
                id: id.clone(),
                error,
            })
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

pub fn fail_stream(
    id: StreamToken,
    error: EndpointError,
    streams: &mut ActiveStreams,
    queue: impl FnOnce(Envelope) -> Result<(), String>,
) -> Result<(), String> {
    if current_stream(streams, &id).is_some() {
        let mut active = streams.remove(&id.key).expect("current stream exists");
        active.service.reset();
        queue(stream_envelope(
            &active,
            StreamPacket::Cancel {
                id: id.key.id,
                error: Some(error.into_stream_error()),
            },
        ))?;
    }
    Ok(())
}

pub fn finish_stream_if_ready(
    id: &StreamKey,
    streams: &mut ActiveStreams,
    queue: impl FnOnce(Envelope) -> Result<(), String>,
) -> Result<(), String> {
    let ready = match streams.get_mut(id) {
        Some(active) if active.output_eof => active.service.output_complete(),
        _ => return Ok(()),
    };
    match ready {
        Ok(true) => {
            let active = streams.remove(id).expect("stream exists");
            let message = active.service.close_message();
            queue(stream_envelope(
                &active,
                StreamPacket::Close {
                    id: id.id.clone(),
                    message,
                },
            ))?;
        }
        Ok(false) => {}
        Err(error) => {
            let mut active = streams.remove(id).expect("stream exists");
            active.service.reset();
            queue(stream_envelope(
                &active,
                StreamPacket::Cancel {
                    id: id.id.clone(),
                    error: Some(error.into_stream_error()),
                },
            ))?;
        }
    }
    Ok(())
}

pub fn stream_envelope(active: &ActiveStream, packet: StreamPacket) -> Envelope {
    Envelope {
        source: active.source.clone(),
        dest: active.dest.clone(),
        packet: Packet::Stream(packet),
    }
}

pub fn spawn_stream_input(
    id: StreamToken,
    mut input: StreamInput,
    commands: Receiver<StreamInputCommand>,
    events: Sender<EndpointEvent>,
) {
    thread::spawn(move || {
        while let Ok(command) = commands.recv() {
            let finish = matches!(&command, StreamInputCommand::Finish);
            let result = match command {
                StreamInputCommand::Data(data, _credit) => input.write(&data),
                StreamInputCommand::Message(_, _credit) => Ok(()),
                StreamInputCommand::Finish => input.finish(),
            };
            if let Err(error) = result {
                // Retire the writer queue before announcing failure. Already
                // queued DATA is handled by the endpoint's stream failure path.
                drop(commands);
                let _ = events.send(EndpointEvent::StreamFailed {
                    id: id.clone(),
                    error,
                });
                return;
            }
            if finish {
                let _ = events.send(EndpointEvent::StreamInputFinished { id: id.clone() });
                return;
            }
        }
    });
}

pub fn spawn_stream_output(
    id: StreamToken,
    mut output: StreamOutput,
    events: Sender<EndpointEvent>,
    budget: Arc<OutputBudget>,
) {
    thread::spawn(move || {
        let mut buffer = vec![0u8; FRAME_MAX_DATA_SIZE];
        loop {
            let Some(mut credit) = budget.reserve_up_to(buffer.len()) else {
                return;
            };
            match output.read(&mut buffer[..credit.bytes]) {
                Ok(0) => {
                    let _ = events.send(EndpointEvent::StreamOutputFinished { id });
                    return;
                }
                Ok(read) => {
                    credit.shrink(read);
                    if events
                        .send(EndpointEvent::StreamData {
                            id: id.clone(),
                            data: buffer[..read].to_vec(),
                            credit,
                        })
                        .is_err()
                    {
                        return;
                    }
                }
                Err(error) => {
                    let _ = events.send(EndpointEvent::StreamFailed { id, error });
                    return;
                }
            }
        }
    });
}
