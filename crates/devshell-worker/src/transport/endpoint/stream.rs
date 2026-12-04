use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::net::{Shutdown, TcpStream};
use std::process::{ChildStdin, ChildStdout};
use std::sync::{Arc, Mutex};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;

use serde_json::Value;

use crate::transport::envelope::{Address, Envelope};
use crate::transport::frame::FRAME_MAX_DATA_SIZE;
use crate::transport::packet::stream::{ExecService, TcpService};
use crate::transport::packet::{Packet, StreamError, StreamPacket};

use super::output_budget::OutputBudget;
use super::peer::PeerScope;
use super::{EndpointContext, EndpointError, EndpointEvent, PendingOutput, queue_envelope};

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

/// Outbound sender for JSON-message bidirectional streams (e.g. `terminal:attach`).
#[derive(Clone)]
pub struct MessageStreamSender {
    id: String,
    local: Address,
    remote: Address,
    events: Sender<EndpointEvent>,
    next_seq: Arc<Mutex<u64>>,
}

impl MessageStreamSender {
    fn new(id: String, local: Address, remote: Address, events: Sender<EndpointEvent>) -> Self {
        Self {
            id,
            local,
            remote,
            events,
            next_seq: Arc::new(Mutex::new(1)),
        }
    }

    pub fn send_message(&self, message: Value) -> Result<(), String> {
        let mut seq_guard = self
            .next_seq
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let seq = *seq_guard;
        *seq_guard += 1;
        self.events
            .send(EndpointEvent::Outbound(Envelope {
                source: self.local.clone(),
                dest: self.remote.clone(),
                packet: Packet::Stream(StreamPacket::Data {
                    id: self.id.clone(),
                    seq,
                    message: Some(message),
                    bytes: None,
                }),
            }))
            .map_err(|err| err.to_string())
    }

    pub fn send_close(&self, message: Option<Value>) {
        let _ = self.events.send(EndpointEvent::Outbound(Envelope {
            source: self.local.clone(),
            dest: self.remote.clone(),
            packet: Packet::Stream(StreamPacket::Close {
                id: self.id.clone(),
                message,
            }),
        }));
        let _ = self
            .events
            .send(EndpointEvent::MessageStreamEnded { id: self.id.clone() });
    }

    pub fn send_cancel(&self, code: &str, message: impl Into<String>) {
        let _ = self.events.send(EndpointEvent::Outbound(Envelope {
            source: self.local.clone(),
            dest: self.remote.clone(),
            packet: Packet::Stream(StreamPacket::Cancel {
                id: self.id.clone(),
                error: Some(StreamError {
                    message: message.into(),
                    code: Some(code.to_string()),
                    details: None,
                    retryable: Some(false),
                }),
            }),
        }));
        let _ = self
            .events
            .send(EndpointEvent::MessageStreamEnded { id: self.id.clone() });
    }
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
        peer_scope: Option<&PeerScope>,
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
        let generation = Arc::new(());
        let pending_generation = Arc::clone(&generation);
        thread::spawn(move || {
            let result = open();
            let _ = events.send(EndpointEvent::StreamOpened {
                id,
                generation: pending_generation,
                result,
                input: receiver,
            });
        });
        Self {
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
        let input = service.take_input()?;
        let output = service.take_output()?;
        let (input_tx, input_rx) = mpsc::channel();
        spawn_stream_input(id.to_string(), input, input_rx, events.clone());
        let output_budget = Arc::new(OutputBudget::default());
        spawn_stream_output(id.to_string(), output, events, Arc::clone(&output_budget));
        Ok(Self {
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

    pub(super) fn message(
        source: Address,
        dest: Address,
        session: Box<dyn MessageStreamSession>,
    ) -> Self {
        let (input_tx, _input_rx) = mpsc::channel();
        Self {
            service: ByteService::Message(session),
            output_budget: Arc::new(OutputBudget::default()),
            input: input_tx,
            source,
            dest,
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
    streams: &mut HashMap<String, ActiveStream>,
    events: &Sender<EndpointEvent>,
    context: &EndpointContext,
    peer_scope: Option<&PeerScope>,
) -> Result<(), String> {
    match packet {
        StreamPacket::Open { id, name, message } => {
            let open_payload = message.clone().unwrap_or(Value::Null);
            for factory in &context.message_stream_factories {
                let sender = MessageStreamSender::new(
                    id.clone(),
                    dest.clone(),
                    source.clone(),
                    events.clone(),
                );
                if let Some(opened) =
                    factory.open(&dest.port, &name, open_payload.clone(), sender, peer_scope)
                {
                    match opened {
                        Ok(session) => {
                            streams.insert(id, ActiveStream::message(dest, source, session));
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
                streams.insert(id, active);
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
            let active = ActiveStream::open(&id, dest, source, service, events.clone())
                .map_err(|error| error.to_string())?;
            streams.insert(id, active);
        }
        StreamPacket::Data {
            id,
            seq,
            message,
            bytes,
        } => {
            // DATA already on the wire can arrive after a stream failed or
            // was cancelled. Like FIN/CLOSE, it cannot kill the shared channel.
            let Some(active) = streams.get_mut(&id) else {
                return Ok(());
            };
            if seq != active.recv_seq + 1 {
                return Err(format!("Stream {id} sequence is invalid."));
            }
            active.recv_seq = seq;
            if let ByteService::Message(session) = &mut active.service {
                let value = message
                    .ok_or_else(|| "Stream message packet is missing payload.".to_string())?;
                session.on_message(value);
                return Ok(());
            }
            let bytes = bytes.ok_or_else(|| "Stream byte packet is invalid.".to_string())?;
            if let Err(error) = active.input.send(StreamInputCommand::Data(bytes)) {
                events
                    .send(EndpointEvent::StreamFailed {
                        id,
                        error: EndpointError::from(error.to_string()),
                    })
                    .map_err(|error| error.to_string())?;
            }
        }
        StreamPacket::Fin { id } => {
            if let Some(active) = streams.get_mut(&id) {
                if let ByteService::Message(session) = &mut active.service {
                    session.on_fin();
                    return Ok(());
                }
                if let Err(error) = active.input.send(StreamInputCommand::Finish) {
                    events
                        .send(EndpointEvent::StreamFailed {
                            id,
                            error: EndpointError::from(error.to_string()),
                        })
                        .map_err(|error| error.to_string())?;
                }
            }
        }
        StreamPacket::Close { id, .. } | StreamPacket::Cancel { id, .. } => {
            if let Some(mut active) = streams.remove(&id) {
                active.service.reset();
            }
        }
    }
    Ok(())
}

pub(super) fn complete_stream_open(
    id: &str,
    generation: &Arc<()>,
    result: Result<ByteService, EndpointError>,
    input: Receiver<StreamInputCommand>,
    streams: &mut HashMap<String, ActiveStream>,
    events: &Sender<EndpointEvent>,
) -> Result<(), String> {
    let Some(active) = streams.get_mut(id) else {
        return Ok(());
    };
    if !matches!(&active.service, ByteService::Opening(current) if Arc::ptr_eq(current, generation))
    {
        return Ok(());
    }
    let opened = result.and_then(|mut service| {
        let writer = service.take_input()?;
        let reader = service.take_output()?;
        spawn_stream_input(id.to_string(), writer, input, events.clone());
        spawn_stream_output(
            id.to_string(),
            reader,
            events.clone(),
            Arc::clone(&active.output_budget),
        );
        active.service = service;
        Ok(())
    });
    if let Err(error) = opened {
        let active = streams.remove(id).expect("opening stream exists");
        events
            .send(EndpointEvent::Outbound(stream_envelope(
                &active,
                StreamPacket::Cancel {
                    id: id.to_string(),
                    error: Some(error.into_stream_error()),
                },
            )))
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

pub(super) fn fail_stream(
    id: String,
    error: EndpointError,
    streams: &mut HashMap<String, ActiveStream>,
    pending: &mut VecDeque<PendingOutput>,
) -> Result<(), String> {
    if let Some(mut active) = streams.remove(&id) {
        active.service.reset();
        queue_envelope(
            pending,
            stream_envelope(
                &active,
                StreamPacket::Cancel {
                    id,
                    error: Some(error.into_stream_error()),
                },
            ),
        )?;
    }
    Ok(())
}

pub(super) fn finish_stream_if_ready(
    id: &str,
    streams: &mut HashMap<String, ActiveStream>,
    pending: &mut VecDeque<PendingOutput>,
) -> Result<(), String> {
    let ready = match streams.get_mut(id) {
        Some(active) if active.output_eof => active.service.output_complete(),
        _ => return Ok(()),
    };
    match ready {
        Ok(true) => {
            let active = streams.remove(id).expect("stream exists");
            let message = active.service.close_message();
            queue_envelope(
                pending,
                stream_envelope(
                    &active,
                    StreamPacket::Close {
                        id: id.to_string(),
                        message,
                    },
                ),
            )?;
        }
        Ok(false) => {}
        Err(error) => {
            let mut active = streams.remove(id).expect("stream exists");
            active.service.reset();
            queue_envelope(
                pending,
                stream_envelope(
                    &active,
                    StreamPacket::Cancel {
                        id: id.to_string(),
                        error: Some(error.into_stream_error()),
                    },
                ),
            )?;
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
    id: String,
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
    id: String,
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
