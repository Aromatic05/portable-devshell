use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket as StdUdpSocket};
use std::sync::Arc;
use std::time::{Duration, Instant};

use str0m::change::SdpOffer;
use str0m::channel::ChannelId;
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};
use tokio::net::UdpSocket;
use tokio::sync::{mpsc, Mutex};
use tokio::task::JoinHandle;

const MAX_WEBRTC_VIEWERS: usize = 4;
const FRAME_CHUNK_BYTES: usize = 16 * 1024;
const STUN_TIMEOUT: Duration = Duration::from_millis(450);

struct ViewerEntry {
    frame_tx: mpsc::Sender<Vec<u8>>,
    task: JoinHandle<()>,
}

pub struct WebRtcHub {
    viewers: Mutex<HashMap<String, ViewerEntry>>,
}

impl WebRtcHub {
    pub fn new() -> Self {
        Self {
            viewers: Mutex::new(HashMap::new()),
        }
    }

    pub async fn has_viewers(&self) -> bool {
        !self.viewers.lock().await.is_empty()
    }

    pub async fn broadcast_frame(&self, packet: &[u8]) {
        let mut guard = self.viewers.lock().await;
        let mut closed = Vec::new();
        for (id, entry) in guard.iter() {
            match entry.frame_tx.try_send(packet.to_vec()) {
                Ok(()) => {}
                Err(mpsc::error::TrySendError::Full(_)) => {}
                Err(mpsc::error::TrySendError::Closed(_)) => {
                    closed.push(id.clone());
                }
            }
        }
        for id in closed {
            if let Some(entry) = guard.remove(&id) {
                entry.task.abort();
            }
        }
    }

    pub async fn close_viewer(&self, viewer_id: &str) {
        if let Some(entry) = self.viewers.lock().await.remove(viewer_id) {
            entry.task.abort();
        }
    }

    pub async fn close_all(&self) {
        let mut guard = self.viewers.lock().await;
        for (_, entry) in guard.drain() {
            entry.task.abort();
        }
    }

    pub async fn accept_offer(
        self: &Arc<Self>,
        viewer_id: String,
        offer_sdp: &str,
        advertise_ips: &[String],
        stun_servers: &[String],
        on_activity: Arc<dyn Fn() + Send + Sync>,
    ) -> Result<String, String> {
        self.close_viewer(&viewer_id).await;
        {
            let guard = self.viewers.lock().await;
            if guard.len() >= MAX_WEBRTC_VIEWERS {
                return Err("maximum concurrent WebRTC viewers reached".to_string());
            }
        }

        let socket = UdpSocket::bind("0.0.0.0:0")
            .await
            .map_err(|e| format!("failed to bind WebRTC UDP socket: {e}"))?;
        let local_port = socket
            .local_addr()
            .map_err(|e| format!("failed to read WebRTC UDP local_addr: {e}"))?
            .port();

        let local_ips = collect_local_ipv4s(advertise_ips);
        let primary_local = SocketAddr::new(
            IpAddr::V4(local_ips.first().copied().unwrap_or(Ipv4Addr::LOCALHOST)),
            local_port,
        );

        let mut rtc = Rtc::new(Instant::now());
        for ip in &local_ips {
            let addr = SocketAddr::new(IpAddr::V4(*ip), local_port);
            if let Ok(candidate) = Candidate::host(addr, Protocol::Udp) {
                rtc.add_local_candidate(candidate);
            }
        }
        if let Ok(loopback) = Candidate::host(
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), local_port),
            Protocol::Udp,
        ) {
            rtc.add_local_candidate(loopback);
        }

        if !stun_servers.is_empty() {
            if let Some(srflx) = discover_stun_reflexive(&socket, stun_servers).await {
                if let Ok(candidate) =
                    Candidate::server_reflexive(srflx, primary_local, Protocol::Udp)
                {
                    rtc.add_local_candidate(candidate);
                }
            }
        }

        let offer = SdpOffer::from_sdp_string(offer_sdp)
            .map_err(|e| format!("invalid WebRTC SDP offer: {e}"))?;
        let answer = rtc
            .sdp_api()
            .accept_offer(offer)
            .map_err(|e| format!("failed to accept WebRTC SDP offer: {e}"))?;
        let answer_sdp = answer.to_sdp_string();

        let (frame_tx, frame_rx) = mpsc::channel::<Vec<u8>>(2);
        let hub_weak = Arc::downgrade(self);
        let viewer_id_task = viewer_id.clone();

        let task = tokio::spawn(async move {
            run_rtc_loop(rtc, socket, primary_local, frame_rx, on_activity).await;
            if let Some(hub) = hub_weak.upgrade() {
                hub.viewers.lock().await.remove(&viewer_id_task);
            }
        });

        self.viewers
            .lock()
            .await
            .insert(viewer_id, ViewerEntry { frame_tx, task });

        Ok(answer_sdp)
    }
}

async fn run_rtc_loop(
    mut rtc: Rtc,
    socket: UdpSocket,
    local_addr: SocketAddr,
    mut frame_rx: mpsc::Receiver<Vec<u8>>,
    on_activity: Arc<dyn Fn() + Send + Sync>,
) {
    let mut frames_channel: Option<ChannelId> = None;
    let mut recv_buf = vec![0u8; 65535];

    while rtc.is_alive() {
        let timeout_at = match rtc.poll_output() {
            Ok(Output::Timeout(at)) => at,
            Ok(Output::Transmit(transmit)) => {
                let _ = socket
                    .send_to(&transmit.contents, transmit.destination)
                    .await;
                continue;
            }
            Ok(Output::Event(event)) => {
                match event {
                    Event::ChannelOpen(cid, label) => {
                        if label == "frames" {
                            frames_channel = Some(cid);
                            on_activity();
                        }
                    }
                    Event::ChannelClose(cid) => {
                        if frames_channel == Some(cid) {
                            break;
                        }
                    }
                    Event::IceConnectionStateChange(IceConnectionState::Disconnected) => {
                        break;
                    }
                    _ => {}
                }
                continue;
            }
            Err(_) => break,
        };

        let sleep_dur = timeout_at
            .saturating_duration_since(Instant::now())
            .min(Duration::from_millis(250));

        tokio::select! {
            _ = tokio::time::sleep(sleep_dur) => {
                if rtc.handle_input(Input::Timeout(Instant::now())).is_err() {
                    break;
                }
            }
            recv = socket.recv_from(&mut recv_buf) => {
                match recv {
                    Ok((n, source)) => {
                        if let Ok(contents) = recv_buf[..n].try_into() {
                            let input = Input::Receive(
                                Instant::now(),
                                Receive {
                                    proto: Protocol::Udp,
                                    source,
                                    destination: local_addr,
                                    contents,
                                },
                            );
                            if rtc.handle_input(input).is_err() {
                                break;
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
            maybe_frame = frame_rx.recv(), if frames_channel.is_some() => {
                let Some(packet) = maybe_frame else {
                    break;
                };
                if let Some(cid) = frames_channel {
                    if let Some(mut ch) = rtc.channel(cid) {
                        for chunk in packet.chunks(FRAME_CHUNK_BYTES) {
                            if ch.write(true, chunk).is_err() {
                                break;
                            }
                        }
                    }
                }
            }
        }
    }
}

fn collect_local_ipv4s(advertise_ips: &[String]) -> Vec<Ipv4Addr> {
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

    for raw in advertise_ips {
        let host = raw
            .trim()
            .trim_start_matches("wss://")
            .trim_start_matches("https://")
            .split('/')
            .next()
            .unwrap_or("")
            .split(':')
            .next()
            .unwrap_or("");
        if let Ok(ip) = host.parse::<Ipv4Addr>() {
            push(ip);
        }
    }

    #[cfg(unix)]
    collect_unix_ipv4s(&mut push);
    drop(push);

    if out.is_empty() {
        if let Ok(sock) = StdUdpSocket::bind("0.0.0.0:0") {
            if sock.connect("8.8.8.8:80").is_ok() {
                if let Ok(SocketAddr::V4(v4)) = sock.local_addr() {
                    let ip = *v4.ip();
                    if !ip.is_loopback() && !ip.is_link_local() && !ip.is_unspecified() && !ip.is_multicast() {
                        out.push(ip);
                    }
                }
            }
        }
    }

    out
}

#[cfg(unix)]
fn collect_unix_ipv4s(push: &mut impl FnMut(Ipv4Addr)) {
    use std::ffi::CStr;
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
            if is_excluded_iface(&name) {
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

/// Lightweight RFC 5389 STUN Binding Request for server-reflexive IPv4 discovery.
async fn discover_stun_reflexive(
    socket: &UdpSocket,
    stun_servers: &[String],
) -> Option<SocketAddr> {
    const MAGIC_COOKIE: u32 = 0x2112_A442;
    for raw in stun_servers.iter().take(2) {
        let host_port = raw
            .trim()
            .trim_start_matches("stun:")
            .trim_start_matches("stuns:");
        let Ok(mut addrs) = tokio::net::lookup_host(host_port).await else {
            continue;
        };
        let Some(target) = addrs.find(|a| a.is_ipv4()) else {
            continue;
        };

        let mut req = [0u8; 20];
        req[0..2].copy_from_slice(&0x0001u16.to_be_bytes());
        req[4..8].copy_from_slice(&MAGIC_COOKIE.to_be_bytes());
        let tx_seed = Instant::now().elapsed().as_nanos().to_be_bytes();
        req[8..20].copy_from_slice(&tx_seed[4..16]);

        if socket.send_to(&req, target).await.is_err() {
            continue;
        }
        let mut resp = [0u8; 256];
        let Ok(Ok((n, _))) = tokio::time::timeout(STUN_TIMEOUT, socket.recv_from(&mut resp)).await
        else {
            continue;
        };
        if let Some(mapped) = parse_stun_xor_mapped(&resp[..n], &req[8..20]) {
            return Some(mapped);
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

    #[tokio::test]
    async fn str0m_local_udp_webrtc_delivers_wire_frame_over_datachannel() {
        let hub = Arc::new(WebRtcHub::new());

        let client_sock = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let client_addr = client_sock.local_addr().unwrap();
        let mut client_rtc = Rtc::new(Instant::now());
        client_rtc.add_local_candidate(Candidate::host(client_addr, Protocol::Udp).unwrap());
        let mut change = client_rtc.sdp_api();
        let client_cid = change.add_channel("frames".to_string());
        let (offer, pending) = change.apply().unwrap();

        let answer_sdp = hub
            .accept_offer(
                "viewer-1".to_string(),
                &offer.to_sdp_string(),
                &[],
                &[],
                Arc::new(|| {}),
            )
            .await
            .unwrap();
        let answer = str0m::change::SdpAnswer::from_sdp_string(&answer_sdp).unwrap();
        client_rtc.sdp_api().accept_answer(pending, answer).unwrap();

        let mut received = Vec::new();
        let mut opened = false;
        let mut buf = vec![0u8; 65535];
        let deadline = Instant::now() + Duration::from_secs(5);
        let test_payload = b"DEVSHELL_WEBRTC_FRAME_TEST_PAYLOAD".to_vec();

        while Instant::now() < deadline && received.len() < test_payload.len() {
            match client_rtc.poll_output().unwrap() {
                Output::Transmit(tx) => {
                    let _ = client_sock.send_to(&tx.contents, tx.destination).await;
                    continue;
                }
                Output::Event(Event::ChannelOpen(cid, _)) if cid == client_cid => {
                    opened = true;
                    tokio::time::sleep(Duration::from_millis(30)).await;
                    hub.broadcast_frame(&test_payload).await;
                    continue;
                }
                Output::Event(Event::ChannelData(data)) if data.id == client_cid => {
                    received.extend_from_slice(&data.data);
                    continue;
                }
                Output::Event(_) => continue,
                Output::Timeout(at) => {
                    let wait = at
                        .saturating_duration_since(Instant::now())
                        .min(Duration::from_millis(50));
                    tokio::select! {
                        _ = tokio::time::sleep(wait) => {
                            client_rtc.handle_input(Input::Timeout(Instant::now())).unwrap();
                        }
                        res = client_sock.recv_from(&mut buf) => {
                            if let Ok((n, src)) = res {
                                let contents = buf[..n].try_into().unwrap();
                                client_rtc.handle_input(Input::Receive(
                                    Instant::now(),
                                    Receive {
                                        proto: Protocol::Udp,
                                        source: src,
                                        destination: client_addr,
                                        contents,
                                    },
                                )).unwrap();
                            }
                        }
                    }
                }
            }
        }

        assert!(opened, "WebRTC DataChannel 'frames' should open over local UDP");
        assert_eq!(received, test_payload);
        hub.close_all().await;
    }
}
