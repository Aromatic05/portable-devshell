use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, ToSocketAddrs, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use str0m::change::{SdpAnswer, SdpOffer, SdpPendingOffer};
use str0m::channel::ChannelId;
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};

const KIND_CTRL_IN: u8 = 0x01;
const KIND_CTRL_OUT: u8 = 0x02;
const KIND_DATA: u8 = 0x03;

const RPC_CHANNEL_LABEL: &str = "devshell-rpc";
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024 + 4096;
const MAX_SESSIONS: usize = 32;
const MAX_SCTP_CHUNK_BYTES: usize = 16 * 1024;
const MAX_SCTP_BUFFERED_BYTES: usize = 256 * 1024;
const MAX_OUTBOUND_QUEUE_BYTES: usize = 32 * 1024 * 1024;
const STUN_TIMEOUT: Duration = Duration::from_millis(450);
const UDP_READ_TIMEOUT: Duration = Duration::from_millis(150);
const ICE_DISCONNECT_GRACE: Duration = Duration::from_secs(6);

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum BridgeCommand {
    Offer {
        #[serde(rename = "sessionId")]
        session_id: String,
        sdp: String,
        #[serde(rename = "stunServers", default)]
        stun_servers: Vec<String>,
        #[serde(rename = "includeInterfaces", default)]
        include_interfaces: Vec<String>,
        #[serde(rename = "excludeInterfaces", default)]
        exclude_interfaces: Vec<String>,
    },
    Dial {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "stunServers", default)]
        stun_servers: Vec<String>,
        #[serde(rename = "includeInterfaces", default)]
        include_interfaces: Vec<String>,
        #[serde(rename = "excludeInterfaces", default)]
        exclude_interfaces: Vec<String>,
    },
    Answer {
        #[serde(rename = "sessionId")]
        session_id: String,
        sdp: String,
    },
    Close {
        #[serde(rename = "sessionId")]
        session_id: String,
    },
}

#[derive(Debug, Serialize)]
#[serde(tag = "event", rename_all = "camelCase")]
enum BridgeEvent {
    Answer {
        #[serde(rename = "sessionId")]
        session_id: String,
        sdp: String,
    },
    Offer {
        #[serde(rename = "sessionId")]
        session_id: String,
        sdp: String,
    },
    Error {
        #[serde(rename = "sessionId")]
        session_id: String,
        message: String,
    },
    Open {
        #[serde(rename = "sessionId")]
        session_id: String,
        label: String,
    },
    Closed {
        #[serde(rename = "sessionId")]
        session_id: String,
        reason: Option<String>,
    },
}

struct BoundSocket {
    local_addr: SocketAddr,
    socket: Arc<UdpSocket>,
}

enum SessionMsg {
    Udp {
        source: SocketAddr,
        destination: SocketAddr,
        data: Vec<u8>,
    },
    OutboundData(Vec<u8>),
    AcceptAnswer(String),
    Close,
}

#[derive(Debug)]
pub enum DirectChannelEvent {
    Open,
    Data(Vec<u8>),
    Closed(#[allow(dead_code)] Option<String>),
}

#[derive(Clone)]
pub struct DirectChannelSender {
    tx: mpsc::Sender<SessionMsg>,
}

impl DirectChannelSender {
    #[cfg(test)]
    pub fn from_test_channel(tx: mpsc::Sender<Vec<u8>>) -> Self {
        let (msg_tx, msg_rx) = mpsc::channel::<SessionMsg>();
        thread::spawn(move || {
            while let Ok(msg) = msg_rx.recv() {
                match msg {
                    SessionMsg::OutboundData(bytes) => {
                        if tx.send(bytes).is_err() {
                            break;
                        }
                    }
                    SessionMsg::Close => break,
                    _ => {}
                }
            }
        });
        Self { tx: msg_tx }
    }

    pub fn send(&self, bytes: Vec<u8>) -> Result<(), String> {
        self.tx
            .send(SessionMsg::OutboundData(bytes))
            .map_err(|_| "WebRTC direct session closed".to_string())
    }

    pub fn accept_answer(&self, answer_sdp: String) -> Result<(), String> {
        self.tx
            .send(SessionMsg::AcceptAnswer(answer_sdp))
            .map_err(|_| "WebRTC direct session closed".to_string())
    }

    pub fn close(&self) {
        let _ = self.tx.send(SessionMsg::Close);
    }
}

pub struct DirectChannelHandle {
    sender: DirectChannelSender,
    pub rx: mpsc::Receiver<DirectChannelEvent>,
}

impl DirectChannelHandle {
    pub fn sender(&self) -> DirectChannelSender {
        self.sender.clone()
    }

    pub fn close(&self) {
        self.sender.close();
    }
}

enum SessionSink {
    Stdio {
        session_id: String,
        writer: Arc<FrameWriter>,
    },
    InProcess {
        tx: mpsc::Sender<DirectChannelEvent>,
    },
}

impl SessionSink {
    fn on_open(&self, label: String) {
        match self {
            Self::Stdio { session_id, writer } => {
                writer.send_event(&BridgeEvent::Open {
                    session_id: session_id.clone(),
                    label,
                });
            }
            Self::InProcess { tx } => {
                let _ = tx.send(DirectChannelEvent::Open);
            }
        }
    }

    fn on_data(&self, data: &[u8]) {
        match self {
            Self::Stdio { session_id, writer } => {
                writer.send_data(session_id, data);
            }
            Self::InProcess { tx } => {
                let _ = tx.send(DirectChannelEvent::Data(data.to_vec()));
            }
        }
    }

    fn on_closed(&self, reason: Option<String>) {
        match self {
            Self::Stdio { session_id, writer } => {
                writer.send_event(&BridgeEvent::Closed {
                    session_id: session_id.clone(),
                    reason,
                });
            }
            Self::InProcess { tx } => {
                let _ = tx.send(DirectChannelEvent::Closed(reason));
            }
        }
    }
}

static ACTIVE_IN_PROCESS_SESSIONS: AtomicU64 = AtomicU64::new(0);

pub fn accept_offer_in_process(
    offer_sdp: &str,
    stun_servers: &[String],
    include_interfaces: &[String],
    exclude_interfaces: &[String],
) -> Result<(String, DirectChannelHandle), String> {
    let current = ACTIVE_IN_PROCESS_SESSIONS.fetch_add(1, Ordering::AcqRel);
    if current as usize >= MAX_IN_PROCESS_SESSIONS {
        ACTIVE_IN_PROCESS_SESSIONS.fetch_sub(1, Ordering::AcqRel);
        return Err("maximum concurrent direct WebRTC sessions reached".to_string());
    }
    let prepared = prepare_rtc_with_candidates(stun_servers, include_interfaces, exclude_interfaces);
    let (mut rtc, bound_sockets) = match prepared {
        Ok(pair) => pair,
        Err(err) => {
            ACTIVE_IN_PROCESS_SESSIONS.fetch_sub(1, Ordering::AcqRel);
            return Err(err);
        }
    };
    let offer = match SdpOffer::from_sdp_string(offer_sdp) {
        Ok(offer) => offer,
        Err(err) => {
            ACTIVE_IN_PROCESS_SESSIONS.fetch_sub(1, Ordering::AcqRel);
            return Err(format!("invalid WebRTC SDP offer: {err}"));
        }
    };
    let answer = match rtc.sdp_api().accept_offer(offer) {
        Ok(answer) => answer,
        Err(err) => {
            ACTIVE_IN_PROCESS_SESSIONS.fetch_sub(1, Ordering::AcqRel);
            return Err(format!("failed to accept WebRTC SDP offer: {err}"));
        }
    };
    let answer_sdp = answer.to_sdp_string();

    let (tx, rx) = mpsc::channel::<SessionMsg>();
    let (event_tx, event_rx) = mpsc::channel::<DirectChannelEvent>();
    let sender = DirectChannelSender { tx: tx.clone() };
    let sink = SessionSink::InProcess { tx: event_tx };
    thread::spawn(move || {
        let reason = run_rtc_session(rtc, bound_sockets, None, None, tx, rx, &sink);
        ACTIVE_IN_PROCESS_SESSIONS.fetch_sub(1, Ordering::AcqRel);
        sink.on_closed(reason);
    });
    Ok((answer_sdp, DirectChannelHandle { sender, rx: event_rx }))
}

pub fn dial_in_process(
    stun_servers: &[String],
    include_interfaces: &[String],
    exclude_interfaces: &[String],
) -> Result<(String, DirectChannelHandle), String> {
    let current = ACTIVE_IN_PROCESS_SESSIONS.fetch_add(1, Ordering::AcqRel);
    if current as usize >= MAX_IN_PROCESS_SESSIONS {
        ACTIVE_IN_PROCESS_SESSIONS.fetch_sub(1, Ordering::AcqRel);
        return Err("maximum concurrent direct WebRTC sessions reached".to_string());
    }
    let prepared = prepare_rtc_with_candidates(stun_servers, include_interfaces, exclude_interfaces);
    let (mut rtc, bound_sockets) = match prepared {
        Ok(pair) => pair,
        Err(err) => {
            ACTIVE_IN_PROCESS_SESSIONS.fetch_sub(1, Ordering::AcqRel);
            return Err(err);
        }
    };
    let mut change = rtc.sdp_api();
    let cid = change.add_channel(RPC_CHANNEL_LABEL.to_string());
    let (offer, pending) = match change.apply() {
        Some(pair) => pair,
        None => {
            ACTIVE_IN_PROCESS_SESSIONS.fetch_sub(1, Ordering::AcqRel);
            return Err("failed to create WebRTC SDP offer".to_string());
        }
    };
    let offer_sdp = offer.to_sdp_string();

    let (tx, rx) = mpsc::channel::<SessionMsg>();
    let (event_tx, event_rx) = mpsc::channel::<DirectChannelEvent>();
    let sender = DirectChannelSender { tx: tx.clone() };
    let sink = SessionSink::InProcess { tx: event_tx };
    thread::spawn(move || {
        let reason = run_rtc_session(rtc, bound_sockets, Some(pending), Some(cid), tx, rx, &sink);
        ACTIVE_IN_PROCESS_SESSIONS.fetch_sub(1, Ordering::AcqRel);
        sink.on_closed(reason);
    });
    Ok((offer_sdp, DirectChannelHandle { sender, rx: event_rx }))
}

struct SessionHandle {
    generation: u64,
    tx: mpsc::Sender<SessionMsg>,
}

struct FrameWriter {
    inner: Mutex<BufWriter<Box<dyn Write + Send>>>,
}

impl FrameWriter {
    fn new(writer: Box<dyn Write + Send>) -> Self {
        Self {
            inner: Mutex::new(BufWriter::new(writer)),
        }
    }

    fn send_event(&self, event: &BridgeEvent) {
        if let Ok(json) = serde_json::to_vec(event) {
            let _ = self.send_frame(KIND_CTRL_OUT, &json);
        }
    }

    fn send_data(&self, session_id: &str, data: &[u8]) {
        let sid = session_id.as_bytes();
        if sid.len() > u16::MAX as usize {
            return;
        }
        let mut payload = Vec::with_capacity(2 + sid.len() + data.len());
        payload.extend_from_slice(&(sid.len() as u16).to_be_bytes());
        payload.extend_from_slice(sid);
        payload.extend_from_slice(data);
        let _ = self.send_frame(KIND_DATA, &payload);
    }

    fn send_frame(&self, kind: u8, payload: &[u8]) -> io::Result<()> {
        let total_len = 1usize
            .checked_add(payload.len())
            .and_then(|v| u32::try_from(v).ok())
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "frame too large"))?;
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| io::Error::other("stdout lock poisoned"))?;
        guard.write_all(&total_len.to_be_bytes())?;
        guard.write_all(&[kind])?;
        guard.write_all(payload)?;
        guard.flush()
    }
}

pub fn run_stdio() -> Result<String, String> {
    let writer = Arc::new(FrameWriter::new(Box::new(io::stdout())));
    let sessions: Arc<Mutex<HashMap<String, SessionHandle>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let next_generation = Arc::new(AtomicU64::new(1));

    let mut reader = BufReader::new(io::stdin());
    let mut len_buf = [0u8; 4];

    loop {
        match reader.read_exact(&mut len_buf) {
            Ok(()) => {}
            Err(err) if err.kind() == io::ErrorKind::UnexpectedEof => break,
            Err(err) => return Err(format!("webrtc-bridge stdin read error: {err}")),
        }
        let frame_len = u32::from_be_bytes(len_buf) as usize;
        if frame_len == 0 || frame_len > MAX_FRAME_BYTES {
            return Err(format!("webrtc-bridge invalid frame length: {frame_len}"));
        }
        let mut buf = vec![0u8; frame_len];
        reader
            .read_exact(&mut buf)
            .map_err(|err| format!("webrtc-bridge frame payload read error: {err}"))?;
        let kind = buf[0];
        let payload = &buf[1..];

        match kind {
            KIND_CTRL_IN => match serde_json::from_slice::<BridgeCommand>(payload) {
                Ok(cmd) => handle_command(cmd, &sessions, &next_generation, &writer),
                Err(err) => {
                    writer.send_event(&BridgeEvent::Error {
                        session_id: String::new(),
                        message: format!("invalid bridge command JSON: {err}"),
                    });
                }
            },
            KIND_DATA => {
                if payload.len() < 2 {
                    continue;
                }
                let sid_len = u16::from_be_bytes([payload[0], payload[1]]) as usize;
                if payload.len() < 2 + sid_len {
                    continue;
                }
                let Ok(session_id) = std::str::from_utf8(&payload[2..2 + sid_len]) else {
                    continue;
                };
                let data = payload[2 + sid_len..].to_vec();
                let tx = {
                    let guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
                    guard.get(session_id).map(|h| h.tx.clone())
                };
                if let Some(tx) = tx {
                    let _ = tx.send(SessionMsg::OutboundData(data));
                }
            }
            _ => {}
        }
    }

    // Stdin closed: cleanly signal all active sessions to shut down.
    let handles: Vec<SessionHandle> = {
        let mut guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
        guard.drain().map(|(_, h)| h).collect()
    };
    for handle in handles {
        let _ = handle.tx.send(SessionMsg::Close);
    }

    Ok(String::new())
}

fn handle_command(
    cmd: BridgeCommand,
    sessions: &Arc<Mutex<HashMap<String, SessionHandle>>>,
    next_generation: &Arc<AtomicU64>,
    writer: &Arc<FrameWriter>,
) {
    match cmd {
        BridgeCommand::Offer {
            session_id,
            sdp,
            stun_servers,
            include_interfaces,
            exclude_interfaces,
        } => {
            let sessions = Arc::clone(sessions);
            let next_generation = Arc::clone(next_generation);
            let writer = Arc::clone(writer);
            // Run socket binding + STUN discovery off the stdin loop so concurrent
            // sessions never block each other.
            thread::spawn(move || {
                match start_offer_session(
                    session_id.clone(),
                    &sdp,
                    &stun_servers,
                    &include_interfaces,
                    &exclude_interfaces,
                    &sessions,
                    &next_generation,
                    &writer,
                ) {
                    Ok(answer_sdp) => {
                        writer.send_event(&BridgeEvent::Answer {
                            session_id,
                            sdp: answer_sdp,
                        });
                    }
                    Err(message) => {
                        writer.send_event(&BridgeEvent::Error {
                            session_id,
                            message,
                        });
                    }
                }
            });
        }
        BridgeCommand::Dial {
            session_id,
            stun_servers,
            include_interfaces,
            exclude_interfaces,
        } => {
            let sessions = Arc::clone(sessions);
            let next_generation = Arc::clone(next_generation);
            let writer = Arc::clone(writer);
            thread::spawn(move || {
                match start_dial_session(
                    session_id.clone(),
                    &stun_servers,
                    &include_interfaces,
                    &exclude_interfaces,
                    &sessions,
                    &next_generation,
                    &writer,
                ) {
                    Ok(offer_sdp) => {
                        writer.send_event(&BridgeEvent::Offer {
                            session_id,
                            sdp: offer_sdp,
                        });
                    }
                    Err(message) => {
                        writer.send_event(&BridgeEvent::Error {
                            session_id,
                            message,
                        });
                    }
                }
            });
        }
        BridgeCommand::Answer { session_id, sdp } => {
            let tx = {
                let guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
                guard.get(&session_id).map(|h| h.tx.clone())
            };
            if let Some(tx) = tx {
                let _ = tx.send(SessionMsg::AcceptAnswer(sdp));
            } else {
                writer.send_event(&BridgeEvent::Error {
                    session_id,
                    message: "session not found for answer".to_string(),
                });
            }
        }
        BridgeCommand::Close { session_id } => {
            let removed = {
                let mut guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
                guard.remove(&session_id)
            };
            if let Some(handle) = removed {
                let _ = handle.tx.send(SessionMsg::Close);
            }
        }
    }
}

fn prepare_rtc_with_candidates(
    stun_servers: &[String],
    include_interfaces: &[String],
    exclude_interfaces: &[String],
) -> Result<(Rtc, Vec<BoundSocket>), String> {
    let bound_sockets = bind_local_udp_sockets(include_interfaces, exclude_interfaces)?;
    let mut rtc = Rtc::new(Instant::now());
    for bound in &bound_sockets {
        if let Ok(candidate) = Candidate::host(bound.local_addr, Protocol::Udp) {
            rtc.add_local_candidate(candidate);
        }
    }
    if !stun_servers.is_empty() {
        if let Some((srflx, base_addr)) = discover_stun_reflexive(&bound_sockets, stun_servers) {
            if let Ok(candidate) = Candidate::server_reflexive(srflx, base_addr, Protocol::Udp) {
                rtc.add_local_candidate(candidate);
            }
        }
    }
    for bound in &bound_sockets {
        let _ = bound.socket.set_read_timeout(Some(UDP_READ_TIMEOUT));
    }
    Ok((rtc, bound_sockets))
}

#[allow(clippy::too_many_arguments)]
fn start_offer_session(
    session_id: String,
    offer_sdp: &str,
    stun_servers: &[String],
    include_interfaces: &[String],
    exclude_interfaces: &[String],
    sessions: &Arc<Mutex<HashMap<String, SessionHandle>>>,
    next_generation: &Arc<AtomicU64>,
    writer: &Arc<FrameWriter>,
) -> Result<String, String> {
    {
        let guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
        if guard.len() >= MAX_SESSIONS && !guard.contains_key(&session_id) {
            return Err("maximum concurrent WebRTC sessions reached".to_string());
        }
    }

    let (mut rtc, bound_sockets) =
        prepare_rtc_with_candidates(stun_servers, include_interfaces, exclude_interfaces)?;
    let offer = SdpOffer::from_sdp_string(offer_sdp)
        .map_err(|e| format!("invalid WebRTC SDP offer: {e}"))?;
    let answer = rtc
        .sdp_api()
        .accept_offer(offer)
        .map_err(|e| format!("failed to accept WebRTC SDP offer: {e}"))?;
    let answer_sdp = answer.to_sdp_string();

    register_and_spawn_session(
        session_id,
        rtc,
        bound_sockets,
        None,
        None,
        sessions,
        next_generation,
        writer,
    )?;
    Ok(answer_sdp)
}

#[allow(clippy::too_many_arguments)]
fn start_dial_session(
    session_id: String,
    stun_servers: &[String],
    include_interfaces: &[String],
    exclude_interfaces: &[String],
    sessions: &Arc<Mutex<HashMap<String, SessionHandle>>>,
    next_generation: &Arc<AtomicU64>,
    writer: &Arc<FrameWriter>,
) -> Result<String, String> {
    {
        let guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
        if guard.len() >= MAX_SESSIONS && !guard.contains_key(&session_id) {
            return Err("maximum concurrent WebRTC sessions reached".to_string());
        }
    }

    let (mut rtc, bound_sockets) =
        prepare_rtc_with_candidates(stun_servers, include_interfaces, exclude_interfaces)?;
    let mut change = rtc.sdp_api();
    let cid = change.add_channel(RPC_CHANNEL_LABEL.to_string());
    let (offer, pending) = change
        .apply()
        .ok_or_else(|| "failed to create WebRTC SDP offer".to_string())?;
    let offer_sdp = offer.to_sdp_string();

    register_and_spawn_session(
        session_id,
        rtc,
        bound_sockets,
        Some(pending),
        Some(cid),
        sessions,
        next_generation,
        writer,
    )?;
    Ok(offer_sdp)
}

#[allow(clippy::too_many_arguments)]
fn register_and_spawn_session(
    session_id: String,
    rtc: Rtc,
    bound_sockets: Vec<BoundSocket>,
    pending_offer: Option<SdpPendingOffer>,
    expected_cid: Option<ChannelId>,
    sessions: &Arc<Mutex<HashMap<String, SessionHandle>>>,
    next_generation: &Arc<AtomicU64>,
    writer: &Arc<FrameWriter>,
) -> Result<(), String> {
    let generation = next_generation.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = mpsc::channel::<SessionMsg>();

    {
        let mut guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
        if guard.len() >= MAX_SESSIONS && !guard.contains_key(&session_id) {
            return Err("maximum concurrent WebRTC sessions reached".to_string());
        }
        if let Some(prev) = guard.insert(
            session_id.clone(),
            SessionHandle {
                generation,
                tx: tx.clone(),
            },
        ) {
            let _ = prev.tx.send(SessionMsg::Close);
        }
    }

    let sessions_ref = Arc::clone(sessions);
    let writer_ref = Arc::clone(writer);
    thread::spawn(move || {
        let sink = SessionSink::Stdio {
            session_id: session_id.clone(),
            writer: writer_ref,
        };
        let reason = run_rtc_session(
            rtc,
            bound_sockets,
            pending_offer,
            expected_cid,
            tx,
            rx,
            &sink,
        );
        {
            let mut guard = sessions_ref.lock().unwrap_or_else(|e| e.into_inner());
            if guard
                .get(&session_id)
                .is_some_and(|entry| entry.generation == generation)
            {
                guard.remove(&session_id);
            }
        }
        sink.on_closed(reason);
    });

    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn run_rtc_session(
    mut rtc: Rtc,
    bound_sockets: Vec<BoundSocket>,
    mut pending_offer: Option<SdpPendingOffer>,
    expected_cid: Option<ChannelId>,
    tx: mpsc::Sender<SessionMsg>,
    rx: mpsc::Receiver<SessionMsg>,
    sink: &SessionSink,
) -> Option<String> {
    let stop = Arc::new(AtomicBool::new(false));
    let mut reader_threads = Vec::with_capacity(bound_sockets.len());
    for bound in &bound_sockets {
        let sock = Arc::clone(&bound.socket);
        let destination = bound.local_addr;
        let udp_tx = tx.clone();
        let stop_flag = Arc::clone(&stop);
        reader_threads.push(thread::spawn(move || {
            let mut buf = vec![0u8; 65535];
            while !stop_flag.load(Ordering::Relaxed) {
                match sock.recv_from(&mut buf) {
                    Ok((n, source)) => {
                        if udp_tx
                            .send(SessionMsg::Udp {
                                source,
                                destination,
                                data: buf[..n].to_vec(),
                            })
                            .is_err()
                        {
                            break;
                        }
                    }
                    Err(err)
                        if err.kind() == io::ErrorKind::WouldBlock
                            || err.kind() == io::ErrorKind::TimedOut =>
                    {
                        continue;
                    }
                    Err(_) => break,
                }
            }
        }));
    }
    drop(tx);

    let mut rpc_channel: Option<ChannelId> = None;
    let mut pending_outbound: VecDeque<Vec<u8>> = VecDeque::new();
    let mut pending_outbound_bytes: usize = 0;
    let mut disconnected_since: Option<Instant> = None;
    let mut close_reason: Option<String> = None;

    'session: while rtc.is_alive() {
        let timeout_at = loop {
            match rtc.poll_output() {
                Ok(Output::Timeout(at)) => break at,
                Ok(Output::Transmit(transmit)) => {
                    if let Some(bound) = bound_sockets
                        .iter()
                        .find(|entry| entry.local_addr == transmit.source)
                        .or_else(|| {
                            bound_sockets
                                .iter()
                                .find(|entry| entry.local_addr.ip() == transmit.source.ip())
                        })
                        .or_else(|| bound_sockets.first())
                    {
                        let _ = bound
                            .socket
                            .send_to(&transmit.contents, transmit.destination);
                    }
                }
                Ok(Output::Event(event)) => match event {
                    Event::ChannelOpen(cid, label) => {
                        let matches = match expected_cid {
                            Some(expected) => cid == expected,
                            None => label == RPC_CHANNEL_LABEL,
                        };
                        if matches && rpc_channel.is_none() {
                            rpc_channel = Some(cid);
                            sink.on_open(label);
                        }
                    }
                    Event::ChannelData(data) => {
                        if rpc_channel == Some(data.id) {
                            sink.on_data(&data.data);
                        }
                    }
                    Event::ChannelClose(cid) => {
                        if rpc_channel == Some(cid) {
                            close_reason = Some("WebRTC DataChannel closed.".to_string());
                            break 'session;
                        }
                    }
                    Event::IceConnectionStateChange(state) => match state {
                        IceConnectionState::Disconnected => {
                            if disconnected_since.is_none() {
                                disconnected_since = Some(Instant::now());
                            }
                        }
                        IceConnectionState::Connected | IceConnectionState::Completed => {
                            disconnected_since = None;
                        }
                        _ => {}
                    },
                    _ => {}
                },
                Err(err) => {
                    close_reason = Some(format!("WebRTC error: {err}"));
                    break 'session;
                }
            }
        };

        // Drain outbound queue into SCTP DataChannel while buffer headroom exists.
        if let Some(cid) = rpc_channel {
            let mut wrote_any = false;
            while let Some(front) = pending_outbound.front() {
                let Some(mut ch) = rtc.channel(cid) else {
                    close_reason = Some("WebRTC DataChannel is unavailable.".to_string());
                    break 'session;
                };
                if ch.buffered_amount() >= MAX_SCTP_BUFFERED_BYTES {
                    break;
                }
                match ch.write(true, front) {
                    Ok(true) => {
                        pending_outbound_bytes = pending_outbound_bytes.saturating_sub(front.len());
                        pending_outbound.pop_front();
                        wrote_any = true;
                    }
                    Ok(false) => {
                        // str0m's internal SCTP buffer is temporarily full; keep the
                        // chunk at the front of the queue until ACKs free space.
                        break;
                    }
                    Err(err) => {
                        close_reason = Some(format!("WebRTC DataChannel write failed: {err}"));
                        break 'session;
                    }
                }
            }
            if wrote_any {
                continue;
            }
        }

        if let Some(since) = disconnected_since {
            if since.elapsed() >= ICE_DISCONNECT_GRACE {
                close_reason = Some("WebRTC ICE connection disconnected.".to_string());
                break 'session;
            }
        }

        // Never starve str0m's SCTP/ICE timers when inbound packets or outbound
        // data arrive continuously under burst load.
        let now = Instant::now();
        if now >= timeout_at {
            if let Err(err) = rtc.handle_input(Input::Timeout(now)) {
                close_reason = Some(format!("WebRTC timeout error: {err}"));
                break 'session;
            }
            continue 'session;
        }

        let max_wait = if !pending_outbound.is_empty() {
            Duration::from_millis(5)
        } else {
            Duration::from_millis(50)
        };
        let wait = timeout_at.saturating_duration_since(now).min(max_wait);

        match rx.recv_timeout(wait) {
            Ok(SessionMsg::Udp {
                source,
                destination,
                data,
            }) => {
                if let Ok(contents) = data.as_slice().try_into() {
                    let input = Input::Receive(
                        Instant::now(),
                        Receive {
                            proto: Protocol::Udp,
                            source,
                            destination,
                            contents,
                        },
                    );
                    if let Err(err) = rtc.handle_input(input) {
                        close_reason = Some(format!("WebRTC input error: {err}"));
                        break 'session;
                    }
                }
            }
            Ok(SessionMsg::OutboundData(bytes)) => {
                if pending_outbound_bytes.saturating_add(bytes.len()) > MAX_OUTBOUND_QUEUE_BYTES {
                    close_reason = Some("WebRTC outbound buffer overflow.".to_string());
                    break 'session;
                }
                for chunk in bytes.chunks(MAX_SCTP_CHUNK_BYTES) {
                    pending_outbound_bytes += chunk.len();
                    pending_outbound.push_back(chunk.to_vec());
                }
            }
            Ok(SessionMsg::AcceptAnswer(sdp)) => {
                if let Some(pending) = pending_offer.take() {
                    match SdpAnswer::from_sdp_string(&sdp)
                        .map_err(|e| format!("invalid SDP answer: {e}"))
                        .and_then(|ans| {
                            rtc.sdp_api()
                                .accept_answer(pending, ans)
                                .map_err(|e| format!("failed to accept SDP answer: {e}"))
                        }) {
                        Ok(()) => {}
                        Err(msg) => {
                            close_reason = Some(msg);
                            break 'session;
                        }
                    }
                }
            }
            Ok(SessionMsg::Close) => {
                if let Some(cid) = rpc_channel {
                    rtc.direct_api().close_data_channel(cid);
                    let _ = rtc.handle_input(Input::Timeout(Instant::now()));
                    // Flush SCTP stream-reset packets BEFORE calling rtc.disconnect(),
                    // because disconnect() marks the Rtc state closed immediately.
                    for _ in 0..32 {
                        match rtc.poll_output() {
                            Ok(Output::Transmit(transmit)) => {
                                if let Some(bound) = bound_sockets
                                    .iter()
                                    .find(|entry| entry.local_addr == transmit.source)
                                    .or_else(|| {
                                        bound_sockets
                                            .iter()
                                            .find(|entry| entry.local_addr.ip() == transmit.source.ip())
                                    })
                                    .or_else(|| bound_sockets.first())
                                {
                                    let _ = bound
                                        .socket
                                        .send_to(&transmit.contents, transmit.destination);
                                }
                            }
                            Ok(Output::Event(_)) => continue,
                            _ => break,
                        }
                    }
                }
                rtc.disconnect();
                break 'session;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if let Err(err) = rtc.handle_input(Input::Timeout(Instant::now())) {
                    close_reason = Some(format!("WebRTC timeout error: {err}"));
                    break 'session;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                break 'session;
            }
        }
    }

    stop.store(true, Ordering::Relaxed);
    drop(bound_sockets);
    for handle in reader_threads {
        let _ = handle.join();
    }
    close_reason
}

fn bind_local_udp_sockets(
    include_interfaces: &[String],
    exclude_interfaces: &[String],
) -> Result<Vec<BoundSocket>, String> {
    let mut ips = collect_local_ipv4s(include_interfaces, exclude_interfaces);
    if !ips.contains(&Ipv4Addr::LOCALHOST) {
        ips.push(Ipv4Addr::LOCALHOST);
    }

    let mut bound = Vec::new();
    for ip in ips {
        if let Ok(socket) = UdpSocket::bind(SocketAddr::new(IpAddr::V4(ip), 0)) {
            if let Ok(local_addr) = socket.local_addr() {
                bound.push(BoundSocket {
                    local_addr,
                    socket: Arc::new(socket),
                });
            }
        }
    }

    if bound.is_empty() {
        let socket = UdpSocket::bind("0.0.0.0:0")
            .map_err(|e| format!("failed to bind WebRTC UDP socket: {e}"))?;
        let port = socket
            .local_addr()
            .map_err(|e| format!("failed to read WebRTC UDP local_addr: {e}"))?
            .port();
        bound.push(BoundSocket {
            local_addr: SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port),
            socket: Arc::new(socket),
        });
    }

    Ok(bound)
}

fn collect_local_ipv4s(
    include_interfaces: &[String],
    exclude_interfaces: &[String],
) -> Vec<Ipv4Addr> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |ip: Ipv4Addr| {
        if ip.is_loopback() || ip.is_link_local() || ip.is_unspecified() || ip.is_multicast() {
            return;
        }
        if seen.insert(ip) {
            out.push(ip);
        }
    };

    #[cfg(unix)]
    collect_unix_ipv4s(include_interfaces, exclude_interfaces, &mut push);
    #[cfg(not(unix))]
    let _ = (include_interfaces, exclude_interfaces);
    drop(push);

    if out.is_empty() {
        for probe_target in ["8.8.8.8:80", "192.168.0.1:80", "10.0.0.1:80"] {
            if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
                if sock.connect(probe_target).is_ok() {
                    if let Ok(SocketAddr::V4(v4)) = sock.local_addr() {
                        let ip = *v4.ip();
                        if !ip.is_loopback()
                            && !ip.is_link_local()
                            && !ip.is_unspecified()
                            && !ip.is_multicast()
                            && !out.contains(&ip)
                        {
                            out.push(ip);
                        }
                    }
                }
            }
        }
    }

    out
}

#[cfg(unix)]
fn collect_unix_ipv4s(
    include_interfaces: &[String],
    exclude_interfaces: &[String],
    push: &mut impl FnMut(Ipv4Addr),
) {
    use std::ffi::CStr;
    let include: HashSet<&str> = include_interfaces
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    let exclude: HashSet<&str> = exclude_interfaces
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();

    let mut ifap: *mut libc::ifaddrs = std::ptr::null_mut();
    unsafe {
        if libc::getifaddrs(&mut ifap) != 0 {
            return;
        }
        let mut cur = ifap;
        while !cur.is_null() {
            let ifa = &*cur;
            cur = ifa.ifa_next;
            if ifa.ifa_addr.is_null() || ifa.ifa_name.is_null() {
                continue;
            }
            if (*ifa.ifa_addr).sa_family as i32 != libc::AF_INET {
                continue;
            }
            let name = CStr::from_ptr(ifa.ifa_name).to_string_lossy();
            if exclude.contains(name.as_ref()) {
                continue;
            }
            if !include.is_empty() {
                if !include.contains(name.as_ref()) {
                    continue;
                }
            } else if is_excluded_iface(&name) {
                continue;
            }
            let sin = &*(ifa.ifa_addr as *const libc::sockaddr_in);
            let ip = Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
            push(ip);
        }
        libc::freeifaddrs(ifap);
    }
}

#[cfg(unix)]
fn is_excluded_iface(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower == "lo"
        || lower.starts_with("lo0")
        || lower.starts_with("docker")
        || lower.starts_with("br-")
        || lower.starts_with("veth")
        || lower.starts_with("virbr")
        || lower.starts_with("cni")
        || lower.starts_with("flannel")
        || lower.starts_with("kube")
        || lower.starts_with("podman")
        || lower.starts_with("cali")
}

fn generate_stun_transaction_id() -> [u8; 12] {
    static FALLBACK_SEQ: AtomicU64 = AtomicU64::new(1);
    let mut tx_id = [0u8; 12];
    if getrandom::fill(&mut tx_id).is_ok() && tx_id != [0u8; 12] {
        return tx_id;
    }
    let seq = FALLBACK_SEQ.fetch_add(1, Ordering::Relaxed).to_be_bytes();
    let pid = std::process::id().to_be_bytes();
    tx_id[0..8].copy_from_slice(&seq);
    tx_id[8..12].copy_from_slice(&pid);
    tx_id
}

fn select_socket_for_target<'a>(
    bound_sockets: &'a [BoundSocket],
    target: SocketAddr,
) -> Option<&'a BoundSocket> {
    if let Ok(probe) = UdpSocket::bind("0.0.0.0:0") {
        if probe.connect(target).is_ok() {
            if let Ok(local) = probe.local_addr() {
                if let Some(matched) = bound_sockets
                    .iter()
                    .find(|entry| entry.local_addr.ip() == local.ip())
                {
                    return Some(matched);
                }
            }
        }
    }
    bound_sockets
        .iter()
        .find(|entry| !entry.local_addr.ip().is_loopback())
        .or_else(|| bound_sockets.first())
}

fn discover_stun_reflexive(
    bound_sockets: &[BoundSocket],
    stun_servers: &[String],
) -> Option<(SocketAddr, SocketAddr)> {
    const MAGIC_COOKIE: u32 = 0x2112_A442;
    for raw in stun_servers.iter().take(2) {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with("stuns:") {
            continue;
        }
        let host_port = trimmed.trim_start_matches("stun:");
        let Ok(mut addrs) = host_port.to_socket_addrs() else {
            continue;
        };
        let Some(target) = addrs.find(|a| a.is_ipv4()) else {
            continue;
        };
        let Some(bound) = select_socket_for_target(bound_sockets, target) else {
            continue;
        };

        let mut req = [0u8; 20];
        req[0..2].copy_from_slice(&0x0001u16.to_be_bytes());
        req[4..8].copy_from_slice(&MAGIC_COOKIE.to_be_bytes());
        let tx_id = generate_stun_transaction_id();
        req[8..20].copy_from_slice(&tx_id);

        let _ = bound.socket.set_read_timeout(Some(STUN_TIMEOUT));
        if bound.socket.send_to(&req, target).is_err() {
            continue;
        }
        let deadline = Instant::now() + STUN_TIMEOUT;
        let mut resp = [0u8; 256];
        loop {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            let _ = bound.socket.set_read_timeout(Some(remaining));
            let Ok((n, _)) = bound.socket.recv_from(&mut resp) else {
                break;
            };
            if let Some(mapped) = parse_stun_xor_mapped(&resp[..n], &tx_id) {
                return Some((mapped, bound.local_addr));
            }
        }
    }
    None
}

fn parse_stun_xor_mapped(buf: &[u8], tx_id: &[u8]) -> Option<SocketAddr> {
    if buf.len() < 20 || buf[0..2] != [0x01, 0x01] || &buf[8..20] != tx_id {
        return None;
    }
    let mut offset = 20;
    while offset + 4 <= buf.len() {
        let attr_type = u16::from_be_bytes([buf[offset], buf[offset + 1]]);
        let attr_len = u16::from_be_bytes([buf[offset + 2], buf[offset + 3]]) as usize;
        offset += 4;
        if offset + attr_len > buf.len() {
            break;
        }
        if attr_type == 0x0020 && attr_len >= 8 && buf[offset + 1] == 0x01 {
            let xport = u16::from_be_bytes([buf[offset + 2], buf[offset + 3]]);
            let port = xport ^ 0x2112;
            let ip = Ipv4Addr::new(
                buf[offset + 4] ^ 0x21,
                buf[offset + 5] ^ 0x12,
                buf[offset + 6] ^ 0xA4,
                buf[offset + 7] ^ 0x42,
            );
            return Some(SocketAddr::new(IpAddr::V4(ip), port));
        }
        offset += (attr_len + 3) & !3;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    struct PipeWriter(mpsc::Sender<Vec<u8>>);

    impl Write for PipeWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0
                .send(buf.to_vec())
                .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "pipe closed"))?;
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    fn read_framed_messages(rx: &mpsc::Receiver<Vec<u8>>, buf: &mut Vec<u8>) -> Vec<(u8, Vec<u8>)> {
        let mut out = Vec::new();
        while let Ok(chunk) = rx.try_recv() {
            buf.extend_from_slice(&chunk);
        }
        loop {
            if buf.len() < 4 {
                break;
            }
            let len = u32::from_be_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
            if buf.len() < 4 + len {
                break;
            }
            let kind = buf[4];
            let payload = buf[5..4 + len].to_vec();
            buf.drain(..4 + len);
            out.push((kind, payload));
        }
        out
    }

    #[test]
    fn full_duplex_large_payload_over_local_udp_webrtc_bridge() {
        let (out_tx, out_rx) = mpsc::channel();
        let writer = Arc::new(FrameWriter::new(Box::new(PipeWriter(out_tx))));
        let sessions: Arc<Mutex<HashMap<String, SessionHandle>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let next_gen = Arc::new(AtomicU64::new(1));

        // Client dials -> offer SDP
        let offer_sdp = start_dial_session(
            "client-1".to_string(),
            &[],
            &[],
            &[],
            &sessions,
            &next_gen,
            &writer,
        )
        .expect("dial offer");

        // Server accepts offer -> answer SDP
        let answer_sdp = start_offer_session(
            "server-1".to_string(),
            &offer_sdp,
            &[],
            &[],
            &[],
            &sessions,
            &next_gen,
            &writer,
        )
        .expect("accept offer");

        // Deliver answer to client
        {
            let guard = sessions.lock().unwrap();
            guard
                .get("client-1")
                .unwrap()
                .tx
                .send(SessionMsg::AcceptAnswer(answer_sdp))
                .unwrap();
        }

        let mut raw_buf = Vec::new();
        let mut client_open = false;
        let mut server_open = false;
        let mut server_received = Vec::new();
        let mut client_received = Vec::new();

        // 1 MiB payload (> 4x str0m's internal SCTP buffer) in both directions to
        // exercise Ok(false) SCTP backpressure and verify zero dropped chunks.
        let c2s_payload: Vec<u8> = (0..1024 * 1024).map(|i| (i % 251) as u8).collect();
        let s2c_payload: Vec<u8> = (0..1024 * 1024).map(|i| ((i * 7) % 241) as u8).collect();
        let mut sent = false;

        let deadline = Instant::now() + Duration::from_secs(8);
        while Instant::now() < deadline {
            for (kind, payload) in read_framed_messages(&out_rx, &mut raw_buf) {
                if kind == KIND_CTRL_OUT {
                    let val: serde_json::Value = serde_json::from_slice(&payload).unwrap();
                    if val["event"] == "open" {
                        if val["sessionId"] == "client-1" {
                            client_open = true;
                        } else if val["sessionId"] == "server-1" {
                            server_open = true;
                        }
                    }
                } else if kind == KIND_DATA {
                    let sid_len = u16::from_be_bytes([payload[0], payload[1]]) as usize;
                    let sid = std::str::from_utf8(&payload[2..2 + sid_len]).unwrap();
                    let data = &payload[2 + sid_len..];
                    if sid == "server-1" {
                        server_received.extend_from_slice(data);
                    } else if sid == "client-1" {
                        client_received.extend_from_slice(data);
                    }
                }
            }

            if client_open && server_open && !sent {
                sent = true;
                let guard = sessions.lock().unwrap();
                guard
                    .get("client-1")
                    .unwrap()
                    .tx
                    .send(SessionMsg::OutboundData(c2s_payload.clone()))
                    .unwrap();
                guard
                    .get("server-1")
                    .unwrap()
                    .tx
                    .send(SessionMsg::OutboundData(s2c_payload.clone()))
                    .unwrap();
            }

            if server_received.len() == c2s_payload.len()
                && client_received.len() == s2c_payload.len()
            {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }

        // Shut down both sessions cleanly
        for sid in ["client-1", "server-1"] {
            if let Some(h) = sessions.lock().unwrap().remove(sid) {
                let _ = h.tx.send(SessionMsg::Close);
            }
        }

        assert!(client_open, "client DataChannel should open");
        assert!(server_open, "server DataChannel should open");
        assert_eq!(server_received, c2s_payload);
        assert_eq!(client_received, s2c_payload);
    }
}
const MAX_IN_PROCESS_SESSIONS: usize = 16;
