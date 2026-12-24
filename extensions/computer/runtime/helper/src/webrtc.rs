use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket as StdUdpSocket};
use std::sync::atomic::{AtomicU64, Ordering};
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
const MAX_CHANNEL_BUFFERED_BYTES: usize = 256 * 1024;
const STUN_TIMEOUT: Duration = Duration::from_millis(450);

struct ViewerEntry {
    session_id: u64,
    frame_tx: mpsc::Sender<Vec<u8>>,
    task: JoinHandle<()>,
}

struct BoundSocket {
    local_addr: SocketAddr,
    socket: Arc<UdpSocket>,
}

struct AbortHandlesOnDrop(Vec<JoinHandle<()>>);

impl Drop for AbortHandlesOnDrop {
    fn drop(&mut self) {
        for handle in &self.0 {
            handle.abort();
        }
    }
}

pub struct WebRtcHub {
    next_session_id: AtomicU64,
    viewers: Mutex<HashMap<String, ViewerEntry>>,
}

impl WebRtcHub {
    pub fn new() -> Self {
        Self {
            next_session_id: AtomicU64::new(1),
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
        on_viewer_closed: Arc<dyn Fn(String, u64) + Send + Sync>,
    ) -> Result<(String, u64), String> {
        self.close_viewer(&viewer_id).await;
        {
            let guard = self.viewers.lock().await;
            if guard.len() >= MAX_WEBRTC_VIEWERS {
                return Err("maximum concurrent WebRTC viewers reached".to_string());
            }
        }

        let bound_sockets = bind_local_udp_sockets().await?;
        let mut rtc = Rtc::builder()
            .set_crypto_provider(crate::webrtc_crypto::default_crypto_provider())
            .build(Instant::now());
        for bound in &bound_sockets {
            if let Ok(candidate) = Candidate::host(bound.local_addr, Protocol::Udp) {
                rtc.add_local_candidate(candidate);
            }
        }
        let base_socket = bound_sockets
            .iter()
            .find(|b| !b.local_addr.ip().is_loopback())
            .or_else(|| bound_sockets.first());
        for raw in advertise_ips {
            if let Some(ip) = parse_advertise_ip(raw) {
                let already_bound = bound_sockets.iter().any(|b| b.local_addr.ip() == ip);
                if !already_bound {
                    if let Some(base) = base_socket {
                        let adv_addr = SocketAddr::new(ip, base.local_addr.port());
                        if let Ok(candidate) =
                            Candidate::server_reflexive(adv_addr, base.local_addr, Protocol::Udp)
                        {
                            rtc.add_local_candidate(candidate);
                        }
                    }
                }
            }
        }

        if !stun_servers.is_empty() {
            if let Some((srflx, base_addr)) =
                discover_stun_reflexive(&bound_sockets, stun_servers).await
            {
                if let Ok(candidate) = Candidate::server_reflexive(srflx, base_addr, Protocol::Udp)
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
        let session_id = self.next_session_id.fetch_add(1, Ordering::Relaxed);
        let on_done_notify = Arc::clone(&on_activity);

        let task = tokio::spawn(async move {
            run_rtc_loop(rtc, bound_sockets, frame_rx, on_activity).await;
            if let Some(hub) = hub_weak.upgrade() {
                let mut guard = hub.viewers.lock().await;
                if guard
                    .get(&viewer_id_task)
                    .is_some_and(|entry| entry.session_id == session_id)
                {
                    guard.remove(&viewer_id_task);
                }
            }
            on_viewer_closed(viewer_id_task, session_id);
            on_done_notify();
        });

        self.viewers.lock().await.insert(
            viewer_id,
            ViewerEntry {
                session_id,
                frame_tx,
                task,
            },
        );

        Ok((answer_sdp, session_id))
    }
}

async fn bind_local_udp_sockets() -> Result<Vec<BoundSocket>, String> {
    let mut ips = collect_local_ipv4s();
    if !ips.contains(&Ipv4Addr::LOCALHOST) {
        ips.push(Ipv4Addr::LOCALHOST);
    }

    let mut bound = Vec::new();
    for ip in ips {
        if let Ok(socket) = UdpSocket::bind(SocketAddr::new(IpAddr::V4(ip), 0)).await {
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
            .await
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

async fn run_rtc_loop(
    mut rtc: Rtc,
    bound_sockets: Vec<BoundSocket>,
    mut frame_rx: mpsc::Receiver<Vec<u8>>,
    on_activity: Arc<dyn Fn() + Send + Sync>,
) {
    let mut frames_channel: Option<ChannelId> = None;
    let (udp_tx, mut udp_rx) = mpsc::channel::<(SocketAddr, SocketAddr, Vec<u8>)>(128);
    let mut reader_handles = Vec::with_capacity(bound_sockets.len());
    for bound in &bound_sockets {
        let sock = Arc::clone(&bound.socket);
        let destination = bound.local_addr;
        let tx = udp_tx.clone();
        reader_handles.push(tokio::spawn(async move {
            let mut buf = vec![0u8; 65535];
            loop {
                match sock.recv_from(&mut buf).await {
                    Ok((n, source)) => {
                        if tx
                            .send((source, destination, buf[..n].to_vec()))
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        }));
    }
    drop(udp_tx);
    let _abort_readers = AbortHandlesOnDrop(reader_handles);

    'rtc_loop: while rtc.is_alive() {
        let timeout_at = match rtc.poll_output() {
            Ok(Output::Timeout(at)) => at,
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
                        .send_to(&transmit.contents, transmit.destination)
                        .await;
                }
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
            maybe_udp = udp_rx.recv() => {
                match maybe_udp {
                    Some((source, destination, data)) => {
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
                            if rtc.handle_input(input).is_err() {
                                break;
                            }
                        }
                    }
                    None => break,
                }
            }
            maybe_frame = frame_rx.recv(), if frames_channel.is_some() => {
                let Some(packet) = maybe_frame else {
                    break;
                };
                if let Some(cid) = frames_channel {
                    if let Some(mut ch) = rtc.channel(cid) {
                        // Drop the entire frame before writing if SCTP is backed up;
                        // never send a partial frame into the ordered WireDecoder stream.
                        if ch.buffered_amount() > MAX_CHANNEL_BUFFERED_BYTES {
                            continue;
                        }
                        for chunk in packet.chunks(FRAME_CHUNK_BYTES) {
                            if ch.write(true, chunk).is_err() {
                                // A mid-frame write failure would desynchronize the
                                // browser's length-prefixed WireDecoder permanently.
                                // Close cleanly so the viewer falls back to Relay.
                                break 'rtc_loop;
                            }
                        }
                    }
                }
            }
        }
    }
}

fn collect_local_ipv4s() -> Vec<Ipv4Addr> {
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
    collect_unix_ipv4s(&mut push);
    #[cfg(windows)]
    collect_windows_ipv4s(&mut push);
    drop(push);

    if out.is_empty() {
        for probe_target in ["8.8.8.8:80", "192.168.0.1:80", "10.0.0.1:80"] {
            if let Ok(sock) = StdUdpSocket::bind("0.0.0.0:0") {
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

#[cfg(windows)]
fn collect_windows_ipv4s(push: &mut impl FnMut(Ipv4Addr)) {
    use windows::Win32::Foundation::{ERROR_BUFFER_OVERFLOW, ERROR_SUCCESS};
    use windows::Win32::NetworkManagement::IpHelper::{
        GetAdaptersAddresses, GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_DNS_SERVER,
        GAA_FLAG_SKIP_MULTICAST, IF_TYPE_SOFTWARE_LOOPBACK, IP_ADAPTER_ADDRESSES_LH,
    };
    use windows::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    use windows::Win32::Networking::WinSock::{AF_INET, SOCKADDR_IN};

    const INITIAL_BUF_BYTES: u32 = 16 * 1024;
    const MAX_BUF_BYTES: u32 = 16 * 1024 * 1024;
    const MAX_ATTEMPTS: usize = 3;

    let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER;
    let mut buf_bytes = INITIAL_BUF_BYTES;
    let mut aligned_buf: Vec<u64> = Vec::new();

    for _ in 0..MAX_ATTEMPTS {
        if buf_bytes == 0 || buf_bytes > MAX_BUF_BYTES {
            return;
        }
        let words = (buf_bytes as usize).div_ceil(std::mem::size_of::<u64>());
        aligned_buf.resize(words, 0);
        let mut size = (aligned_buf.len() * std::mem::size_of::<u64>()) as u32;
        let status = unsafe {
            GetAdaptersAddresses(
                u32::from(AF_INET.0),
                flags,
                None,
                Some(aligned_buf.as_mut_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>()),
                &mut size,
            )
        };
        if status == ERROR_SUCCESS.0 {
            let mut cur = aligned_buf.as_ptr().cast::<IP_ADAPTER_ADDRESSES_LH>();
            while !cur.is_null() {
                let adapter = unsafe { &*cur };
                cur = adapter.Next;
                if adapter.OperStatus != IfOperStatusUp
                    || adapter.IfType == IF_TYPE_SOFTWARE_LOOPBACK
                {
                    continue;
                }
                let friendly_name = if adapter.FriendlyName.is_null() {
                    String::new()
                } else {
                    String::from_utf16_lossy(unsafe { adapter.FriendlyName.as_wide() })
                };
                let description = if adapter.Description.is_null() {
                    String::new()
                } else {
                    String::from_utf16_lossy(unsafe { adapter.Description.as_wide() })
                };
                if is_excluded_windows_iface(&friendly_name, &description) {
                    continue;
                }
                let mut unicast = adapter.FirstUnicastAddress;
                while !unicast.is_null() {
                    let ua = unsafe { &*unicast };
                    unicast = ua.Next;
                    let sockaddr = ua.Address.lpSockaddr;
                    if sockaddr.is_null()
                        || (ua.Address.iSockaddrLength as usize)
                            < std::mem::size_of::<SOCKADDR_IN>()
                    {
                        continue;
                    }
                    if unsafe { (*sockaddr).sa_family } != AF_INET {
                        continue;
                    }
                    let sin = unsafe { &*sockaddr.cast::<SOCKADDR_IN>() };
                    let ip = Ipv4Addr::from(unsafe { sin.sin_addr.S_un.S_addr }.to_ne_bytes());
                    push(ip);
                }
            }
            return;
        }
        if status == ERROR_BUFFER_OVERFLOW.0 {
            buf_bytes = size;
            continue;
        }
        return;
    }
}

#[cfg(any(windows, test))]
fn is_excluded_windows_iface(friendly_name: &str, description: &str) -> bool {
    if is_excluded_iface(friendly_name) {
        return true;
    }
    let friendly = friendly_name.to_ascii_lowercase();
    let desc = description.to_ascii_lowercase();
    friendly.starts_with("vethernet")
        || friendly.contains("loopback")
        || friendly.contains("vmware")
        || friendly.contains("vmnet")
        || friendly.contains("virtualbox")
        || friendly.contains("vbox")
        || friendly.contains("npcap")
        || friendly.contains("bluetooth")
        || friendly.contains("蓝牙")
        || desc.contains("hyper-v virtual ethernet")
        || desc.contains("vmware")
        || desc.contains("virtualbox")
        || desc.contains("npcap")
        || desc.contains("loopback")
        || desc.contains("bluetooth")
        || desc.contains("wsl")
}

#[cfg(any(unix, windows, test))]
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

/// Pick the bound local socket whose IP matches the OS route to `target`
/// so multi-NIC hosts (e.g. LAN + Tailscale + WAN) send STUN from the egress NIC.
fn select_socket_for_target<'a>(
    bound_sockets: &'a [BoundSocket],
    target: SocketAddr,
) -> Option<&'a BoundSocket> {
    if let Ok(probe) = StdUdpSocket::bind("0.0.0.0:0") {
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

/// Lightweight RFC 5389 STUN Binding Request for server-reflexive IPv4 discovery.
async fn discover_stun_reflexive(
    bound_sockets: &[BoundSocket],
    stun_servers: &[String],
) -> Option<(SocketAddr, SocketAddr)> {
    const MAGIC_COOKIE: u32 = 0x2112_A442;
    for raw in stun_servers.iter().take(2) {
        let trimmed = raw.trim();
        if trimmed.starts_with("stuns:") {
            // stuns: requires TLS over TCP, not raw UDP STUN.
            continue;
        }
        let host_port = trimmed.trim_start_matches("stun:");
        let Ok(Ok(mut addrs)) =
            tokio::time::timeout(STUN_TIMEOUT, tokio::net::lookup_host(host_port)).await
        else {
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

        if bound.socket.send_to(&req, target).await.is_err() {
            continue;
        }
        let deadline = Instant::now() + STUN_TIMEOUT;
        let mut resp = [0u8; 256];
        loop {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            let Ok(Ok((n, _))) =
                tokio::time::timeout(remaining, bound.socket.recv_from(&mut resp)).await
            else {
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

fn parse_advertise_ip(raw: &str) -> Option<IpAddr> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(ip) = trimmed.parse::<IpAddr>() {
        return Some(ip);
    }
    if let Ok(addr) = trimmed.parse::<SocketAddr>() {
        return Some(addr.ip());
    }
    let stripped = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed);
    stripped.parse::<IpAddr>().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_excluded_iface_filters_virtual_and_keeps_lan() {
        assert!(!is_excluded_windows_iface(
            "WLAN 2",
            "Intel(R) Wi-Fi 6 AX201"
        ));
        assert!(!is_excluded_windows_iface("Tailscale", "Tailscale Tunnel"));
        assert!(is_excluded_windows_iface(
            "vEthernet (WSL)",
            "Hyper-V Virtual Ethernet Adapter"
        ));
        assert!(is_excluded_windows_iface(
            "VMware Network Adapter VMnet8",
            "VMware Virtual Ethernet Adapter for VMnet8"
        ));
        assert!(is_excluded_windows_iface(
            "蓝牙网络连接",
            "Bluetooth Device (Personal Area Network)"
        ));
    }

    #[test]
    fn stun_transaction_ids_are_random_and_non_zero() {
        let a = generate_stun_transaction_id();
        let b = generate_stun_transaction_id();
        assert_ne!(a, [0u8; 12]);
        assert_ne!(b, [0u8; 12]);
        assert_ne!(a, b);
    }

    #[tokio::test]
    async fn str0m_local_udp_webrtc_delivers_wire_frame_over_datachannel() {
        let hub = Arc::new(WebRtcHub::new());

        let client_sock = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let client_addr = client_sock.local_addr().unwrap();
        let mut client_rtc = Rtc::builder()
            .set_crypto_provider(crate::webrtc_crypto::default_crypto_provider())
            .build(Instant::now());
        client_rtc.add_local_candidate(Candidate::host(client_addr, Protocol::Udp).unwrap());
        let mut change = client_rtc.sdp_api();
        let client_cid = change.add_channel("frames".to_string());
        let (offer, pending) = change.apply().unwrap();

        let (answer_sdp, _session_id) = hub
            .accept_offer(
                "viewer-1".to_string(),
                &offer.to_sdp_string(),
                &[],
                &[],
                Arc::new(|| {}),
                Arc::new(|_, _| {}),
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

        assert!(
            opened,
            "WebRTC DataChannel 'frames' should open over local UDP"
        );
        assert_eq!(received, test_payload);
        hub.close_all().await;
    }
}
