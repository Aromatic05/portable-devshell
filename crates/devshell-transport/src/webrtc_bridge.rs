use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(test)]
use devshell_webrtc::should_include_windows_adapter;
use devshell_webrtc::{
    accept_sdp_offer, build_rtc, collect_local_ipv4s, discover_stun_reflexive_sync,
    select_transmit_socket,
};
use serde::{Deserialize, Serialize};
use socket2::{Domain, Socket, Type};
use str0m::change::{SdpAnswer, SdpPendingOffer};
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
const UDP_READ_TIMEOUT: Duration = Duration::from_millis(150);
const ICE_DISCONNECT_GRACE: Duration = Duration::from_secs(6);

static UDP_PORT_CURSOR: AtomicU64 = AtomicU64::new(0);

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
        #[serde(rename = "udpPortRange", default)]
        udp_port_range: Option<(u16, u16)>,
        #[serde(rename = "iceCandidates", default)]
        ice_candidates: Vec<String>,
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
        #[serde(rename = "udpPortRange", default)]
        udp_port_range: Option<(u16, u16)>,
        #[serde(rename = "iceCandidates", default)]
        ice_candidates: Vec<String>,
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

struct InProcessSessionGuard;

impl InProcessSessionGuard {
    fn acquire() -> Result<Self, String> {
        let current = ACTIVE_IN_PROCESS_SESSIONS.fetch_add(1, Ordering::AcqRel);
        if current as usize >= MAX_IN_PROCESS_SESSIONS {
            ACTIVE_IN_PROCESS_SESSIONS.fetch_sub(1, Ordering::AcqRel);
            return Err("maximum concurrent direct WebRTC sessions reached".to_string());
        }
        Ok(Self)
    }
}

impl Drop for InProcessSessionGuard {
    fn drop(&mut self) {
        ACTIVE_IN_PROCESS_SESSIONS.fetch_sub(1, Ordering::AcqRel);
    }
}

fn spawn_in_process_session(
    session_guard: InProcessSessionGuard,
    rtc: Rtc,
    bound_sockets: Vec<BoundSocket>,
    pending_offer: Option<SdpPendingOffer>,
    expected_cid: Option<ChannelId>,
) -> DirectChannelHandle {
    let (tx, rx) = mpsc::channel::<SessionMsg>();
    let (event_tx, event_rx) = mpsc::channel::<DirectChannelEvent>();
    let sender = DirectChannelSender { tx: tx.clone() };
    let sink = SessionSink::InProcess { tx: event_tx };
    thread::spawn(move || {
        let reason = {
            let _guard = session_guard;
            run_rtc_session(
                rtc,
                bound_sockets,
                pending_offer,
                expected_cid,
                tx,
                rx,
                &sink,
            )
        };
        sink.on_closed(reason);
    });
    DirectChannelHandle {
        sender,
        rx: event_rx,
    }
}

pub fn accept_offer_in_process(
    offer_sdp: &str,
    stun_servers: &[String],
    include_interfaces: &[String],
    exclude_interfaces: &[String],
) -> Result<(String, DirectChannelHandle), String> {
    let session_guard = InProcessSessionGuard::acquire()?;
    let (mut rtc, bound_sockets) = prepare_rtc_with_candidates(
        stun_servers,
        include_interfaces,
        exclude_interfaces,
        None,
        &[],
    )?;
    let answer_sdp = accept_sdp_offer(&mut rtc, offer_sdp)?;
    let handle = spawn_in_process_session(session_guard, rtc, bound_sockets, None, None);
    Ok((answer_sdp, handle))
}

pub fn dial_in_process(
    stun_servers: &[String],
    include_interfaces: &[String],
    exclude_interfaces: &[String],
) -> Result<(String, DirectChannelHandle), String> {
    let session_guard = InProcessSessionGuard::acquire()?;
    let (mut rtc, bound_sockets) = prepare_rtc_with_candidates(
        stun_servers,
        include_interfaces,
        exclude_interfaces,
        None,
        &[],
    )?;
    let mut change = rtc.sdp_api();
    let cid = change.add_channel(RPC_CHANNEL_LABEL.to_string());
    let (offer, pending) = change
        .apply()
        .ok_or_else(|| "failed to create WebRTC SDP offer".to_string())?;
    let handle =
        spawn_in_process_session(session_guard, rtc, bound_sockets, Some(pending), Some(cid));
    Ok((offer.to_sdp_string(), handle))
}

struct SessionHandle {
    generation: u64,
    tx: mpsc::Sender<SessionMsg>,
}

#[derive(Default)]
struct BridgeSessionTable {
    active: HashMap<String, SessionHandle>,
    in_flight: HashMap<String, u64>,
    closed: bool,
}

impl BridgeSessionTable {
    fn unique_count(&self) -> usize {
        let extra_in_flight = self
            .in_flight
            .keys()
            .filter(|id| !self.active.contains_key(*id))
            .count();
        self.active.len() + extra_in_flight
    }

    fn reserve(&mut self, session_id: &str, generation: u64) -> Result<(), String> {
        if self.closed {
            return Err("WebRTC bridge is shutting down".to_string());
        }
        if self.unique_count() >= MAX_SESSIONS
            && !self.active.contains_key(session_id)
            && !self.in_flight.contains_key(session_id)
        {
            return Err("maximum concurrent WebRTC sessions reached".to_string());
        }
        self.in_flight.insert(session_id.to_string(), generation);
        Ok(())
    }

    fn cancel_in_flight(&mut self, session_id: &str, generation: u64) {
        if self.in_flight.get(session_id) == Some(&generation) {
            self.in_flight.remove(session_id);
        }
    }

    fn close_session(&mut self, session_id: &str) -> Option<SessionHandle> {
        self.in_flight.remove(session_id);
        self.active.remove(session_id)
    }

    fn close_all(&mut self) -> Vec<SessionHandle> {
        self.closed = true;
        self.in_flight.clear();
        self.active.drain().map(|(_, h)| h).collect()
    }
}

struct InFlightSessionGuard {
    sessions: Arc<Mutex<BridgeSessionTable>>,
    session_id: String,
    generation: u64,
    committed: bool,
}

impl Drop for InFlightSessionGuard {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        guard.cancel_in_flight(&self.session_id, self.generation);
    }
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
    let _ = devshell_worker_core::home::set_stable_working_directory(None);
    let writer = Arc::new(FrameWriter::new(Box::new(io::stdout())));
    let sessions: Arc<Mutex<BridgeSessionTable>> =
        Arc::new(Mutex::new(BridgeSessionTable::default()));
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
                    guard.active.get(session_id).map(|h| h.tx.clone())
                };
                if let Some(tx) = tx {
                    let _ = tx.send(SessionMsg::OutboundData(data));
                }
            }
            _ => {}
        }
    }

    // Stdin closed: mark bridge closed so in-flight setup threads abort cleanly,
    // and signal all active sessions to shut down.
    let handles: Vec<SessionHandle> = {
        let mut guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
        guard.close_all()
    };
    for handle in handles {
        let _ = handle.tx.send(SessionMsg::Close);
    }

    Ok(String::new())
}

fn handle_command(
    cmd: BridgeCommand,
    sessions: &Arc<Mutex<BridgeSessionTable>>,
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
            udp_port_range,
            ice_candidates,
        } => {
            let generation = next_generation.fetch_add(1, Ordering::Relaxed);
            {
                let mut guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
                if let Err(message) = guard.reserve(&session_id, generation) {
                    writer.send_event(&BridgeEvent::Error {
                        session_id,
                        message,
                    });
                    return;
                }
            }
            let sessions = Arc::clone(sessions);
            let writer = Arc::clone(writer);
            // Run socket binding + STUN discovery off the stdin loop so concurrent
            // sessions never block each other.
            thread::spawn(move || {
                match start_offer_session(
                    session_id.clone(),
                    generation,
                    &sdp,
                    &stun_servers,
                    &include_interfaces,
                    &exclude_interfaces,
                    udp_port_range,
                    &ice_candidates,
                    &sessions,
                    &writer,
                ) {
                    Ok(Some(answer_sdp)) => {
                        writer.send_event(&BridgeEvent::Answer {
                            session_id,
                            sdp: answer_sdp,
                        });
                    }
                    Ok(None) => {}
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
            udp_port_range,
            ice_candidates,
        } => {
            let generation = next_generation.fetch_add(1, Ordering::Relaxed);
            {
                let mut guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
                if let Err(message) = guard.reserve(&session_id, generation) {
                    writer.send_event(&BridgeEvent::Error {
                        session_id,
                        message,
                    });
                    return;
                }
            }
            let sessions = Arc::clone(sessions);
            let writer = Arc::clone(writer);
            thread::spawn(move || {
                match start_dial_session(
                    session_id.clone(),
                    generation,
                    &stun_servers,
                    &include_interfaces,
                    &exclude_interfaces,
                    udp_port_range,
                    &ice_candidates,
                    &sessions,
                    &writer,
                ) {
                    Ok(Some(offer_sdp)) => {
                        writer.send_event(&BridgeEvent::Offer {
                            session_id,
                            sdp: offer_sdp,
                        });
                    }
                    Ok(None) => {}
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
                guard.active.get(&session_id).map(|h| h.tx.clone())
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
                guard.close_session(&session_id)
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
    udp_port_range: Option<(u16, u16)>,
    ice_candidates: &[String],
) -> Result<(Rtc, Vec<BoundSocket>), String> {
    let resolved_explicit: Vec<(Vec<IpAddr>, Option<u16>)> = ice_candidates
        .iter()
        .filter_map(|raw| resolve_explicit_ice_candidate(raw))
        .collect();
    let needs_ipv6 = resolved_explicit
        .iter()
        .any(|(ips, _)| ips.iter().any(IpAddr::is_ipv6));
    let bound_sockets = bind_local_udp_sockets(
        include_interfaces,
        exclude_interfaces,
        udp_port_range,
        needs_ipv6,
    )?;
    let mut rtc = build_rtc();
    let mut added_addrs: HashSet<SocketAddr> = HashSet::new();
    for bound in &bound_sockets {
        if let Ok(candidate) = Candidate::host(bound.local_addr, Protocol::Udp) {
            rtc.add_local_candidate(candidate);
            added_addrs.insert(bound.local_addr);
        }
    }
    if !stun_servers.is_empty()
        && let Some((srflx, base_addr)) = discover_stun_reflexive_sync(
            &bound_sockets,
            |b| b.local_addr,
            |b| &b.socket,
            stun_servers,
        )
        && added_addrs.insert(srflx)
        && let Ok(candidate) = Candidate::server_reflexive(srflx, base_addr, Protocol::Udp)
    {
        rtc.add_local_candidate(candidate);
    }
    add_explicit_ice_candidates(
        &mut rtc,
        &bound_sockets,
        &resolved_explicit,
        &mut added_addrs,
    );
    for bound in &bound_sockets {
        bound
            .socket
            .set_read_timeout(Some(UDP_READ_TIMEOUT))
            .map_err(|err| {
                format!(
                    "failed to set WebRTC UDP read timeout on {}: {err}",
                    bound.local_addr
                )
            })?;
    }
    Ok((rtc, bound_sockets))
}

#[allow(clippy::too_many_arguments)]
fn start_offer_session(
    session_id: String,
    generation: u64,
    offer_sdp: &str,
    stun_servers: &[String],
    include_interfaces: &[String],
    exclude_interfaces: &[String],
    udp_port_range: Option<(u16, u16)>,
    ice_candidates: &[String],
    sessions: &Arc<Mutex<BridgeSessionTable>>,
    writer: &Arc<FrameWriter>,
) -> Result<Option<String>, String> {
    let mut in_flight_guard = InFlightSessionGuard {
        sessions: Arc::clone(sessions),
        session_id: session_id.clone(),
        generation,
        committed: false,
    };

    let (mut rtc, bound_sockets) = prepare_rtc_with_candidates(
        stun_servers,
        include_interfaces,
        exclude_interfaces,
        udp_port_range,
        ice_candidates,
    )?;
    let answer_sdp = accept_sdp_offer(&mut rtc, offer_sdp)?;

    let registered = register_and_spawn_session(
        session_id,
        generation,
        rtc,
        bound_sockets,
        None,
        None,
        sessions,
        writer,
    )?;
    in_flight_guard.committed = true;
    Ok(registered.then_some(answer_sdp))
}

#[allow(clippy::too_many_arguments)]
fn start_dial_session(
    session_id: String,
    generation: u64,
    stun_servers: &[String],
    include_interfaces: &[String],
    exclude_interfaces: &[String],
    udp_port_range: Option<(u16, u16)>,
    ice_candidates: &[String],
    sessions: &Arc<Mutex<BridgeSessionTable>>,
    writer: &Arc<FrameWriter>,
) -> Result<Option<String>, String> {
    let mut in_flight_guard = InFlightSessionGuard {
        sessions: Arc::clone(sessions),
        session_id: session_id.clone(),
        generation,
        committed: false,
    };

    let (mut rtc, bound_sockets) = prepare_rtc_with_candidates(
        stun_servers,
        include_interfaces,
        exclude_interfaces,
        udp_port_range,
        ice_candidates,
    )?;
    let mut change = rtc.sdp_api();
    let cid = change.add_channel(RPC_CHANNEL_LABEL.to_string());
    let (offer, pending) = change
        .apply()
        .ok_or_else(|| "failed to create WebRTC SDP offer".to_string())?;
    let offer_sdp = offer.to_sdp_string();

    let registered = register_and_spawn_session(
        session_id,
        generation,
        rtc,
        bound_sockets,
        Some(pending),
        Some(cid),
        sessions,
        writer,
    )?;
    in_flight_guard.committed = true;
    Ok(registered.then_some(offer_sdp))
}

#[allow(clippy::too_many_arguments)]
fn register_and_spawn_session(
    session_id: String,
    generation: u64,
    rtc: Rtc,
    bound_sockets: Vec<BoundSocket>,
    pending_offer: Option<SdpPendingOffer>,
    expected_cid: Option<ChannelId>,
    sessions: &Arc<Mutex<BridgeSessionTable>>,
    writer: &Arc<FrameWriter>,
) -> Result<bool, String> {
    let (tx, rx) = mpsc::channel::<SessionMsg>();

    {
        let mut guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
        if guard.closed || guard.in_flight.get(&session_id) != Some(&generation) {
            return Ok(false);
        }
        guard.in_flight.remove(&session_id);
        if let Some(prev) = guard.active.insert(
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
                .active
                .get(&session_id)
                .is_some_and(|entry| entry.generation == generation)
            {
                guard.active.remove(&session_id);
            }
        }
        sink.on_closed(reason);
    });

    Ok(true)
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
            while !stop_flag.load(Ordering::Acquire) {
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
                    Err(err) if is_transient_udp_recv_error(&err) => {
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
                    if let Some(bound) =
                        select_transmit_socket(&bound_sockets, |b| b.local_addr, &transmit)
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

        if let Some(since) = disconnected_since
            && since.elapsed() >= ICE_DISCONNECT_GRACE
        {
            close_reason = Some("WebRTC ICE connection disconnected.".to_string());
            break 'session;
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
                                if let Some(bound) = select_transmit_socket(
                                    &bound_sockets,
                                    |b| b.local_addr,
                                    &transmit,
                                ) {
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

    stop.store(true, Ordering::Release);
    drop(bound_sockets);
    for handle in reader_threads {
        let _ = handle.join();
    }
    close_reason
}

fn bind_local_udp_sockets(
    include_interfaces: &[String],
    exclude_interfaces: &[String],
    udp_port_range: Option<(u16, u16)>,
    needs_ipv6: bool,
) -> Result<Vec<BoundSocket>, String> {
    if let Some((min_port, max_port)) = udp_port_range
        && (min_port == 0 || min_port > max_port)
    {
        return Err(format!(
            "invalid WebRTC UDP port range: {min_port}..={max_port}"
        ));
    }

    let mut ips = collect_local_ipv4s(include_interfaces, exclude_interfaces);
    if !ips.contains(&Ipv4Addr::LOCALHOST) {
        ips.push(Ipv4Addr::LOCALHOST);
    }

    let mut bound = Vec::new();
    for ip in ips {
        if let Some(socket) = bind_udp_on_ip(IpAddr::V4(ip), udp_port_range)
            && let Ok(local_addr) = socket.local_addr()
        {
            bound.push(BoundSocket {
                local_addr,
                socket: Arc::new(socket),
            });
        }
    }

    if bound.is_empty() {
        let socket = bind_udp_on_ip(IpAddr::V4(Ipv4Addr::UNSPECIFIED), udp_port_range)
            .ok_or_else(|| match udp_port_range {
                Some((min_port, max_port)) => format!(
                    "failed to bind WebRTC UDP socket within configured port range {min_port}..={max_port}"
                ),
                None => "failed to bind WebRTC UDP socket".to_string(),
            })?;
        let port = socket
            .local_addr()
            .map_err(|e| format!("failed to read WebRTC UDP local_addr: {e}"))?
            .port();
        bound.push(BoundSocket {
            local_addr: SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port),
            socket: Arc::new(socket),
        });
    }

    if needs_ipv6
        && let Some(socket) = bind_udp_on_ip(IpAddr::V6(Ipv6Addr::UNSPECIFIED), udp_port_range)
        && let Ok(local_addr) = socket.local_addr()
    {
        // The wildcard socket also reaches ::1. Use that address as the ICE host
        // base and report it as the receive destination for this socket.
        bound.push(BoundSocket {
            local_addr: SocketAddr::new(Ipv6Addr::LOCALHOST.into(), local_addr.port()),
            socket: Arc::new(socket),
        });
    }

    Ok(bound)
}

fn is_transient_udp_recv_error(err: &io::Error) -> bool {
    matches!(
        err.kind(),
        io::ErrorKind::WouldBlock
            | io::ErrorKind::TimedOut
            | io::ErrorKind::ConnectionReset
            | io::ErrorKind::ConnectionRefused
            | io::ErrorKind::Interrupted
    )
}

fn bind_udp_on_ip(ip: IpAddr, udp_port_range: Option<(u16, u16)>) -> Option<UdpSocket> {
    let bind = |port| -> io::Result<UdpSocket> {
        let addr = SocketAddr::new(ip, port);
        let socket = Socket::new(Domain::for_address(addr), Type::DGRAM, None)?;
        if addr.is_ipv6() {
            // Do not claim IPv4 addresses already bound on this port.
            socket.set_only_v6(true)?;
        }
        socket.bind(&addr.into())?;
        Ok(socket.into())
    };
    let Some((min_port, max_port)) = udp_port_range else {
        return bind(0).ok();
    };
    let span = u32::from(max_port - min_port) + 1;
    let start_offset = (UDP_PORT_CURSOR.fetch_add(1, Ordering::Relaxed) % u64::from(span)) as u32;
    for step in 0..span {
        let port = min_port + ((start_offset + step) % span) as u16;
        if let Ok(socket) = bind(port) {
            return Some(socket);
        }
    }
    None
}

fn add_explicit_ice_candidates(
    rtc: &mut Rtc,
    bound_sockets: &[BoundSocket],
    resolved_explicit: &[(Vec<IpAddr>, Option<u16>)],
    added_addrs: &mut HashSet<SocketAddr>,
) {
    if resolved_explicit.is_empty() || bound_sockets.is_empty() {
        return;
    }
    for (ips, explicit_port) in resolved_explicit {
        for ip in ips {
            let base = bound_sockets
                .iter()
                .find(|entry| {
                    !entry.local_addr.ip().is_loopback()
                        && !entry.local_addr.ip().is_unspecified()
                        && entry.local_addr.ip().is_ipv4() == ip.is_ipv4()
                })
                .or_else(|| {
                    bound_sockets
                        .iter()
                        .find(|entry| entry.local_addr.ip().is_ipv4() == ip.is_ipv4())
                });
            let Some(base) = base else {
                continue;
            };
            let port = explicit_port.unwrap_or_else(|| base.local_addr.port());
            if port == 0 {
                continue;
            }
            let addr = SocketAddr::new(*ip, port);
            if added_addrs.insert(addr)
                && let Ok(candidate) =
                    Candidate::server_reflexive(addr, base.local_addr, Protocol::Udp)
            {
                rtc.add_local_candidate(candidate);
            }
        }
    }
}

fn resolve_explicit_ice_candidate(raw: &str) -> Option<(Vec<IpAddr>, Option<u16>)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains("://") {
        return None;
    }
    if let Ok(addr) = trimmed.parse::<SocketAddr>() {
        return (addr.port() > 0).then(|| (vec![addr.ip()], Some(addr.port())));
    }
    if let Ok(ip) = trimmed.parse::<IpAddr>() {
        return Some((vec![ip], None));
    }
    if let Some(bracketed) = trimmed.strip_prefix('[').and_then(|s| s.strip_suffix(']'))
        && let Ok(ip) = bracketed.parse::<IpAddr>()
    {
        return Some((vec![ip], None));
    }
    let (host, port) = if let Some((h, p)) = trimmed.rsplit_once(':')
        && !h.contains(':')
    {
        let parsed_port = p.parse::<u16>().ok().filter(|port| *port > 0)?;
        (h, Some(parsed_port))
    } else {
        (trimmed, None)
    };
    if host.is_empty() {
        return None;
    }
    let lookup_port = port.unwrap_or(9);
    let mut ips = Vec::new();
    let mut seen = HashSet::new();
    if let Ok(addrs) = (host, lookup_port).to_socket_addrs() {
        for addr in addrs {
            if seen.insert(addr.ip()) {
                ips.push(addr.ip());
            }
        }
    }
    if ips.is_empty() {
        None
    } else {
        Some((ips, port))
    }
}

const MAX_IN_PROCESS_SESSIONS: usize = 16;

#[cfg(test)]
#[path = "webrtc_bridge_tests.rs"]
mod tests;
