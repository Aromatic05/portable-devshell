use std::collections::VecDeque;
use std::io::{self, Read, Write};

use serde_json::Value;

use crate::support::frame::{
    FRAME_DATA, FRAME_FIN, FRAME_MAX_DATA_SIZE, FRAME_RESET, FRAME_WINDOW, RPC_STREAM_ID,
    decode_reset_message, encode_envelope, encode_frame, encode_open, read_transport_frame,
    try_read_envelope,
};

pub struct TransportEndpointWriter<W: Write> {
    inner: W,
    instance: String,
}

impl<W: Write> TransportEndpointWriter<W> {
    pub fn new(mut inner: W, instance: &str) -> io::Result<Self> {
        inner.write_all(&encode_open("envelope"))?;
        inner.flush()?;
        Ok(Self {
            inner,
            instance: instance.to_string(),
        })
    }

    pub fn send(&mut self, port: &str, packet: &Value) -> io::Result<()> {
        let encoded = encode_envelope(&self.instance, port, packet)?;
        for chunk in encoded.chunks(FRAME_MAX_DATA_SIZE) {
            self.inner
                .write_all(&encode_frame(FRAME_DATA, RPC_STREAM_ID, chunk))?;
        }
        self.inner.flush()
    }
}

pub struct TransportEndpointReader<R: Read> {
    inner: R,
    buffered: VecDeque<u8>,
    finished: bool,
}

impl<R: Read> TransportEndpointReader<R> {
    pub fn new(inner: R) -> Self {
        Self {
            inner,
            buffered: VecDeque::new(),
            finished: false,
        }
    }

    pub fn wait_ready(&mut self) -> io::Result<()> {
        loop {
            let Some((frame_type, stream_id, payload)) = read_transport_frame(&mut self.inner)?
            else {
                self.finished = true;
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "transport closed before envelope stream received send credit",
                ));
            };
            if stream_id != RPC_STREAM_ID {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("unexpected transport stream {stream_id}"),
                ));
            }
            match frame_type {
                FRAME_WINDOW => return Ok(()),
                FRAME_DATA => self.buffered.extend(payload),
                FRAME_FIN => {
                    self.finished = true;
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "envelope stream finished before receiving send credit",
                    ));
                }
                FRAME_RESET => {
                    return Err(io::Error::new(
                        io::ErrorKind::ConnectionReset,
                        decode_reset_message(&payload),
                    ));
                }
                other => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("unexpected transport frame type {other}"),
                    ));
                }
            }
        }
    }

    pub fn read_packet(&mut self) -> io::Result<Value> {
        loop {
            if let Some(envelope) = try_read_envelope(&mut self.buffered)? {
                return Ok(envelope["packet"].clone());
            }
            self.fill()?;
            if self.finished && self.buffered.is_empty() {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "envelope stream closed before packet",
                ));
            }
        }
    }

    fn fill(&mut self) -> io::Result<()> {
        while !self.finished {
            let Some((frame_type, stream_id, payload)) = read_transport_frame(&mut self.inner)?
            else {
                self.finished = true;
                return Ok(());
            };
            if stream_id != RPC_STREAM_ID {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("unexpected transport stream {stream_id}"),
                ));
            }
            match frame_type {
                FRAME_DATA => {
                    self.buffered.extend(payload);
                    return Ok(());
                }
                FRAME_WINDOW => {}
                FRAME_FIN => {
                    self.finished = true;
                    return Ok(());
                }
                FRAME_RESET => {
                    return Err(io::Error::new(
                        io::ErrorKind::ConnectionReset,
                        decode_reset_message(&payload),
                    ));
                }
                other => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("unexpected transport frame type {other}"),
                    ));
                }
            }
        }
        Ok(())
    }
}

impl<R: Read> Read for TransportEndpointReader<R> {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        if output.is_empty() {
            return Ok(0);
        }
        if self.buffered.is_empty() && !self.finished {
            self.fill()?;
        }
        let count = output.len().min(self.buffered.len());
        for slot in &mut output[..count] {
            *slot = self.buffered.pop_front().expect("buffered byte");
        }
        Ok(count)
    }
}

#[allow(dead_code)]
pub struct TransportSession {
    child: std::process::Child,
    writer: Option<TransportEndpointWriter<std::process::ChildStdin>>,
    rx: std::sync::mpsc::Receiver<Value>,
    reading: Option<std::thread::JoinHandle<()>>,
}

#[allow(dead_code)]
impl TransportSession {
    pub fn connect(env: &crate::support::TestEnv, instance: &str) -> Self {
        let mut child = env
            .std_command()
            .args(["transport", "--instance", instance])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let writer = TransportEndpointWriter::new(child.stdin.take().unwrap(), instance).unwrap();
        let mut reader = TransportEndpointReader::new(child.stdout.take().unwrap());
        reader.wait_ready().unwrap();
        let (send, rx) = std::sync::mpsc::channel();
        let reading = std::thread::spawn(move || {
            while let Ok(packet) = reader.read_packet() {
                if send.send(packet).is_err() {
                    break;
                }
            }
        });
        Self {
            child,
            writer: Some(writer),
            rx,
            reading: Some(reading),
        }
    }

    pub fn send(&mut self, port: &str, packet: &Value) {
        self.writer.as_mut().unwrap().send(port, packet).unwrap();
    }

    pub fn recv_timeout(&self, timeout: std::time::Duration) -> Value {
        self.rx.recv_timeout(timeout).unwrap()
    }

    pub fn recv_replies(
        &self,
        count: usize,
        timeout: std::time::Duration,
        msg: &str,
    ) -> Vec<Value> {
        let mut replies = Vec::with_capacity(count);
        let deadline = std::time::Instant::now() + timeout;
        while replies.len() < count {
            let packet = self
                .rx
                .recv_timeout(deadline.saturating_duration_since(std::time::Instant::now()))
                .expect(msg);
            if matches!(packet["type"].as_str(), Some("reply" | "error")) {
                replies.push(packet);
            }
        }
        replies
    }

    pub fn close(mut self) {
        drop(self.writer.take());
        assert!(self.child.wait().unwrap().success());
        if let Some(handle) = self.reading.take() {
            handle.join().unwrap();
        }
    }
}
