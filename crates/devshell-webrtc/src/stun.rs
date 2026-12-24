//! RFC 5389 STUN Binding Request helpers and UDP socket routing selection.

use std::net::{IpAddr, Ipv4Addr, SocketAddr, ToSocketAddrs, UdpSocket};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

pub const STUN_TIMEOUT: Duration = Duration::from_millis(450);
pub const STUN_MAGIC_COOKIE: u32 = 0x2112_A442;

pub fn generate_stun_transaction_id() -> [u8; 12] {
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

pub fn build_stun_binding_request(tx_id: &[u8; 12]) -> [u8; 20] {
    let mut req = [0u8; 20];
    req[0..2].copy_from_slice(&0x0001u16.to_be_bytes());
    req[4..8].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
    req[8..20].copy_from_slice(tx_id);
    req
}

pub fn parse_stun_server_host_port(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with("stuns:") {
        // stuns: requires TLS over TCP, not raw UDP STUN.
        return None;
    }
    Some(trimmed.trim_start_matches("stun:"))
}

/// Pick the bound local socket whose IP matches the OS route to `target`
/// so multi-NIC hosts (e.g. LAN + Tailscale + WAN) send STUN from the egress NIC.
pub fn select_socket_for_target<'a, T>(
    bound_sockets: &'a [T],
    local_addr: impl Fn(&T) -> SocketAddr,
    target: SocketAddr,
) -> Option<&'a T> {
    if let Ok(probe) = UdpSocket::bind("0.0.0.0:0")
        && probe.connect(target).is_ok()
        && let Ok(local) = probe.local_addr()
        && let Some(matched) = bound_sockets
            .iter()
            .find(|entry| local_addr(entry).ip() == local.ip())
    {
        return Some(matched);
    }
    bound_sockets
        .iter()
        .find(|entry| !local_addr(entry).ip().is_loopback())
        .or_else(|| bound_sockets.first())
}

/// Select the best bound local socket to transmit an outbound `str0m` packet.
pub fn select_transmit_socket<'a, T>(
    bound_sockets: &'a [T],
    local_addr: impl Fn(&T) -> SocketAddr,
    transmit: &str0m::net::Transmit,
) -> Option<&'a T> {
    bound_sockets
        .iter()
        .find(|entry| local_addr(entry) == transmit.source)
        .or_else(|| {
            bound_sockets
                .iter()
                .find(|entry| local_addr(entry).ip() == transmit.source.ip())
        })
        .or_else(|| {
            bound_sockets.iter().find(|entry| {
                let addr = local_addr(entry);
                addr.port() == transmit.source.port()
                    && addr.ip().is_ipv4() == transmit.destination.ip().is_ipv4()
            })
        })
        .or_else(|| {
            bound_sockets.iter().find(|entry| {
                local_addr(entry).ip().is_ipv4() == transmit.destination.ip().is_ipv4()
            })
        })
        .or_else(|| bound_sockets.first())
}

/// Synchronous RFC 5389 STUN Binding Request for server-reflexive IPv4 discovery.
pub fn discover_stun_reflexive_sync<T>(
    bound_sockets: &[T],
    local_addr: impl Fn(&T) -> SocketAddr,
    socket_ref: impl Fn(&T) -> &UdpSocket,
    stun_servers: &[String],
) -> Option<(SocketAddr, SocketAddr)> {
    for raw in stun_servers.iter().take(2) {
        let Some(host_port) = parse_stun_server_host_port(raw) else {
            continue;
        };
        let Ok(mut addrs) = host_port.to_socket_addrs() else {
            continue;
        };
        let Some(target) = addrs.find(|a| a.is_ipv4()) else {
            continue;
        };
        let Some(bound) = select_socket_for_target(bound_sockets, &local_addr, target) else {
            continue;
        };
        let sock = socket_ref(bound);

        let tx_id = generate_stun_transaction_id();
        let req = build_stun_binding_request(&tx_id);

        if sock.set_read_timeout(Some(STUN_TIMEOUT)).is_err() {
            continue;
        }
        if sock.send_to(&req, target).is_err() {
            continue;
        }
        let deadline = Instant::now() + STUN_TIMEOUT;
        let mut resp = [0u8; 256];
        while let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
            if sock.set_read_timeout(Some(remaining)).is_err() {
                break;
            }
            let Ok((n, _)) = sock.recv_from(&mut resp) else {
                break;
            };
            if let Some(mapped) = parse_stun_xor_mapped(&resp[..n], &tx_id) {
                return Some((mapped, local_addr(bound)));
            }
        }
    }
    None
}

pub fn parse_stun_xor_mapped(buf: &[u8], tx_id: &[u8]) -> Option<SocketAddr> {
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
