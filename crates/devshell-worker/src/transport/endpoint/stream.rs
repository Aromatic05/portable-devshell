use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{Shutdown, TcpStream};
use std::process::{ChildStdin, ChildStdout};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread;

use serde_json::Value;

use crate::transport::envelope::{Address, Envelope};
use crate::transport::frame::FRAME_MAX_DATA_SIZE;
use crate::transport::packet::stream::{ExecService, TcpService};
use crate::transport::packet::{Packet, StreamError, StreamPacket};

use super::output_budget::OutputBudget;
use super::{EndpointContext, EndpointError, EndpointEvent};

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
pub(super) struct StreamKey {
    pub(super) id: String,
    pub(super) source: Address,
    pub(super) dest: Address,
}

impl StreamKey {
    pub(super) fn new(id: impl Into<String>, source: Address, dest: Address) -> Self {
        Self {
            id: id.into(),
            source,
            dest,
        }
    }
}

/// A local generation distinguishes asynchronous events from reused wire identities.
#[derive(Clone, Debug)]
pub(super) struct StreamToken {
    pub(super) key: StreamKey,
    pub(super) generation: Arc<()>,
}

impl StreamToken {
    pub(super) fn new(key: StreamKey) -> Self {
        Self {
            key,
            generation: Arc::new(()),
        }
    }
}

pub(super) type ActiveStreams = HashMap<StreamKey, ActiveStream>;

pub(super) fn current_stream<'a>(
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
pub(super) fn message_stream_envelope(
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
    fn open(
        &self,
        port: &str,
        name: &str,
        message: Value,
        sender: MessageStreamSender,
        credential_metadata: Option<&Value>,
    ) -> Option<Result<Box<dyn MessageStreamSession>, EndpointError>>;
}

pub(super) enum StreamInputCommand {
    Data(Vec<u8>),
    Finish,
}

pub(super) enum StreamInput {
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

pub(super) enum StreamOutput {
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

pub(super) enum ByteService {
    Opening(Arc<()>),
    Tcp(TcpService),
    Exec(ExecService),
    Custom(Box<dyn StreamService>),
    Message(Box<dyn MessageStreamSession>),
}

impl ByteService {
    pub(super) fn open(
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

    pub(super) fn take_input(&mut self) -> Result<StreamInput, EndpointError> {
        match self {
            Self::Opening(_) => Err(EndpointError::from("Stream is still opening.")),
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

    pub(super) fn take_output(&mut self) -> Result<StreamOutput, EndpointError> {
        match self {
            Self::Opening(_) => Err(EndpointError::from("Stream is still opening.")),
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

    pub(super) fn output_complete(&mut self) -> Result<bool, EndpointError> {
        match self {
            Self::Opening(_) => Ok(false),
            Self::Tcp(_) => Ok(true),
            Self::Exec(service) => service.poll_status().map_err(EndpointError::from),
            Self::Custom(service) => service.output_complete(),
            Self::Message(_) => Ok(false),
        }
    }

    pub(super) fn needs_completion_poll(&self) -> bool {
        matches!(self, Self::Exec(_))
    }

    pub(super) fn input_finished(&mut self) {
        if let Self::Custom(service) = self {
            service.input_finished();
        }
    }

    pub(super) fn close_message(&self) -> Option<Value> {
        match self {
            Self::Custom(service) => service.close_message(),
            Self::Opening(_) | Self::Tcp(_) | Self::Exec(_) | Self::Message(_) => None,
        }
    }

    pub(super) fn reset(&mut self) {
        match self {
            Self::Opening(_) => {}
            Self::Tcp(service) => service.reset(),
            Self::Exec(service) => service.reset(),
            Self::Custom(service) => service.reset(),
            Self::Message(session) => session.on_close(),
        }
    }
}

pub(super) struct ActiveStream {
    pub(super) credential_id: Option<String>,
    pub(super) generation: Arc<()>,
    pub(super) service: ByteService,
    pub(super) output_budget: Arc<OutputBudget>,
    pub(super) input: Sender<StreamInputCommand>,
    pub(super) source: Address,
    pub(super) dest: Address,
    pub(super) recv_seq: u64,
    pub(super) send_seq: u64,
    pub(super) output_eof: bool,
}

impl Drop for ActiveStream {
    fn drop(&mut self) {
        self.output_budget.cancel();
        self.service.reset();
    }
}

impl ActiveStream {
    pub(super) fn opening<F>(
        id: String,
        source: Address,
        dest: Address,
        events: Sender<EndpointEvent>,
        open: F,
    ) -> Self
    where
        F: FnOnce() -> Result<ByteService, EndpointError> + Send + 'static,
    {
        let (input, receiver) = mpsc::channel();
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

    pub(super) fn open(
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
        let (input_tx, input_rx) = mpsc::channel();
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

    pub(super) fn message(token: &StreamToken, session: Box<dyn MessageStreamSession>) -> Self {
        let (input_tx, _input_rx) = mpsc::channel();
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

pub(super) fn dispatch_stream(
    source: Address,
    dest: Address,
    packet: StreamPacket,
    streams: &mut ActiveStreams,
    events: &Sender<EndpointEvent>,
    context: &EndpointContext,
    credential_metadata: Option<&Value>,
) -> Result<(), String> {
    match packet {
        StreamPacket::Open { id, name, message } => {
            let key = StreamKey::new(id.clone(), source.clone(), dest.clone());
            if streams.contains_key(&key) {
                // A duplicate Open must not replace an existing stream.
                return Ok(());
            }
            let token = StreamToken::new(key.clone());
            let open_payload = message.clone().unwrap_or(Value::Null);
            for factory in &context.message_stream_factories {
                let sender = MessageStreamSender::new(token.clone(), events.clone());
                if let Some(opened) = factory.open(
                    &dest.port,
                    &name,
                    open_payload.clone(),
                    sender,
                    credential_metadata,
                ) {
                    match opened {
                        Ok(session) => {
                            streams.insert(key, ActiveStream::message(&token, session));
                        }
                        Err(error) => {
                            events
                                .send(EndpointEvent::Outbound(Envelope {
                                    source: dest,
                                    dest: source,
                                    packet: Packet::Stream(StreamPacket::Cancel {
                                        id,
                                        error: Some(error.into_stream_error()),
                                    }),
                                }))
                                .map_err(|error| error.to_string())?;
                        }
                    }
                    return Ok(());
                }
            }
            if dest.port == "network" && name == "tcp" {
                // Register the input queue before returning to dispatch so DATA,
                // FIN and cancellation retain their arrival order during connect.
                let context = context.clone();
                let port = dest.port.clone();
                let active =
                    ActiveStream::opening(id.clone(), dest, source, events.clone(), move || {
                        ByteService::open(&port, &name, message, &context)
                    });
                streams.insert(key, active);
                return Ok(());
            }
            let service = match ByteService::open(&dest.port, &name, message, context) {
                Ok(service) => service,
                Err(error) => {
                    events
                        .send(EndpointEvent::Outbound(Envelope {
                            source: dest,
                            dest: source,
                            packet: Packet::Stream(StreamPacket::Cancel {
                                id,
                                error: Some(error.into_stream_error()),
                            }),
                        }))
                        .map_err(|error| error.to_string())?;
                    return Ok(());
                }
            };
            let active = match ActiveStream::open(
                &id,
                dest.clone(),
                source.clone(),
                service,
                events.clone(),
            ) {
                Ok(active) => active,
                Err(error) => {
                    events
                        .send(EndpointEvent::Outbound(Envelope {
                            source: dest,
                            dest: source,
                            packet: Packet::Stream(StreamPacket::Cancel {
                                id,
                                error: Some(error.into_stream_error()),
                            }),
                        }))
                        .map_err(|error| error.to_string())?;
                    return Ok(());
                }
            };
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
            let protocol_error = if seq != active.recv_seq + 1 {
                Some(format!("Stream {} sequence is invalid.", key.id))
            } else if matches!(&active.service, ByteService::Message(_)) && message.is_none() {
                Some("Stream message packet is missing payload.".to_string())
            } else if !matches!(&active.service, ByteService::Message(_)) && bytes.is_none() {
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
            if let Some(bytes) = bytes
                && let Err(error) = active.input.send(StreamInputCommand::Data(bytes))
            {
                events
                    .send(EndpointEvent::StreamFailed {
                        id: StreamToken {
                            key: key.clone(),
                            generation: Arc::clone(&active.generation),
                        },
                        error: EndpointError::from(error.to_string()),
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
                if let Err(error) = active.input.send(StreamInputCommand::Finish) {
                    events
                        .send(EndpointEvent::StreamFailed {
                            id: StreamToken {
                                key,
                                generation: Arc::clone(&active.generation),
                            },
                            error: EndpointError::from(error.to_string()),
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

pub(super) fn complete_stream_open(
    id: &StreamToken,
    result: Result<ByteService, EndpointError>,
    input: Receiver<StreamInputCommand>,
    streams: &mut ActiveStreams,
    events: &Sender<EndpointEvent>,
) -> Result<(), String> {
    let Some(active) = current_stream(streams, id) else {
        return Ok(());
    };
    if !matches!(&active.service, ByteService::Opening(current) if Arc::ptr_eq(current, &id.generation))
    {
        return Ok(());
    }
    let opened = result.and_then(|mut service| {
        let writer = service.take_input()?;
        let reader = service.take_output()?;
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

pub(super) fn fail_stream(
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

pub(super) fn finish_stream_if_ready(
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

pub(super) fn stream_envelope(active: &ActiveStream, packet: StreamPacket) -> Envelope {
    Envelope {
        source: active.source.clone(),
        dest: active.dest.clone(),
        packet: Packet::Stream(packet),
    }
}

pub(super) fn spawn_stream_input(
    id: StreamToken,
    mut input: StreamInput,
    commands: Receiver<StreamInputCommand>,
    events: Sender<EndpointEvent>,
) {
    thread::spawn(move || {
        while let Ok(command) = commands.recv() {
            let finish = matches!(&command, StreamInputCommand::Finish);
            let result = match command {
                StreamInputCommand::Data(data) => input.write(&data),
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

pub(super) fn spawn_stream_output(
    id: StreamToken,
    mut output: StreamOutput,
    events: Sender<EndpointEvent>,
    budget: Arc<OutputBudget>,
) {
    thread::spawn(move || {
        let mut buffer = vec![0u8; FRAME_MAX_DATA_SIZE];
        loop {
            let Some(credit) = budget.reserve(buffer.len()) else {
                return;
            };
            match output.read(&mut buffer) {
                Ok(0) => {
                    let _ = events.send(EndpointEvent::StreamOutputFinished { id });
                    return;
                }
                Ok(read) => {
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
