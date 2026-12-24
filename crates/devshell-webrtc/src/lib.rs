//! Shared `str0m` WebRTC primitives for DataChannel-only sessions across
//! `devshell-transport` and `devshell-computer-helper`.

pub mod crypto;
pub mod iface;
pub mod stun;

use std::net::{IpAddr, SocketAddr};
use std::time::Instant;

use str0m::Rtc;
use str0m::change::SdpOffer;

pub use crypto::default_crypto_provider;
pub use iface::{
    collect_local_ipv4s, is_excluded_iface, is_excluded_windows_iface,
    should_include_windows_adapter,
};
pub use stun::{
    STUN_MAGIC_COOKIE, STUN_TIMEOUT, build_stun_binding_request, discover_stun_reflexive_sync,
    generate_stun_transaction_id, parse_stun_server_host_port, parse_stun_xor_mapped,
    select_socket_for_target, select_transmit_socket,
};

/// Construct a new `str0m::Rtc` instance configured with the pure-Rust DTLS /
/// `ring` DataChannel-only crypto provider.
pub fn build_rtc() -> Rtc {
    Rtc::builder()
        .set_crypto_provider(default_crypto_provider())
        .build(Instant::now())
}

/// Parse a remote SDP offer string and generate the corresponding local SDP
/// answer string on `rtc`.
pub fn accept_sdp_offer(rtc: &mut Rtc, offer_sdp: &str) -> Result<String, String> {
    let offer = SdpOffer::from_sdp_string(offer_sdp)
        .map_err(|err| format!("invalid WebRTC SDP offer: {err}"))?;
    let answer = rtc
        .sdp_api()
        .accept_offer(offer)
        .map_err(|err| format!("failed to accept WebRTC SDP offer: {err}"))?;
    Ok(answer.to_sdp_string())
}

/// Parse an advertised IP literal (bare IP, `IP:port`, or `[IPv6]`).
pub fn parse_advertise_ip(raw: &str) -> Option<IpAddr> {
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
    trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed)
        .parse::<IpAddr>()
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;
    use std::net::Ipv4Addr;

    #[test]
    fn windows_adapter_filtering_keeps_lan_and_mesh_and_skips_virtual_switches() {
        let empty = HashSet::new();

        for (friendly, desc, guid) in [
            ("WLAN 2", "Intel(R) Wi-Fi 6 AX201 160MHz", "{wlan-guid}"),
            ("以太网", "Realtek PCIe GbE Family Controller", "{eth-guid}"),
            ("Tailscale", "Tailscale Tunnel", "{ts-guid}"),
        ] {
            assert!(should_include_windows_adapter(
                friendly, desc, guid, &empty, &empty
            ));
            assert!(!is_excluded_windows_iface(friendly, desc));
        }

        for (friendly, desc, guid) in [
            (
                "vEthernet (WSL (Hyper-V firewall))",
                "Hyper-V Virtual Ethernet Adapter #2",
                "{wsl-guid}",
            ),
            (
                "VMware Network Adapter VMnet1",
                "VMware Virtual Ethernet Adapter for VMnet1",
                "{vmnet1-guid}",
            ),
            (
                "蓝牙网络连接",
                "Bluetooth Device (Personal Area Network)",
                "{bt-guid}",
            ),
            (
                "Npcap Loopback Adapter",
                "Microsoft KM-TEST Loopback Adapter",
                "{npcap-guid}",
            ),
        ] {
            assert!(!should_include_windows_adapter(
                friendly, desc, guid, &empty, &empty
            ));
            assert!(is_excluded_windows_iface(friendly, desc));
        }

        let include = HashSet::from(["vethernet (wsl)".to_string()]);
        assert!(should_include_windows_adapter(
            "vEthernet (WSL)",
            "Hyper-V Virtual Ethernet Adapter",
            "{wsl-guid}",
            &include,
            &empty,
        ));
        assert!(!should_include_windows_adapter(
            "WLAN 2",
            "Intel(R) Wi-Fi 6",
            "{wlan-guid}",
            &include,
            &empty,
        ));

        let exclude = HashSet::from(["wlan 2".to_string()]);
        assert!(!should_include_windows_adapter(
            "WLAN 2",
            "Intel(R) Wi-Fi 6",
            "{wlan-guid}",
            &empty,
            &exclude,
        ));
    }

    #[test]
    fn stun_transaction_ids_and_xor_mapped_parsing_work() {
        let a = generate_stun_transaction_id();
        let b = generate_stun_transaction_id();
        assert_ne!(a, [0u8; 12]);
        assert_ne!(b, [0u8; 12]);
        assert_ne!(a, b);

        let req = build_stun_binding_request(&a);
        assert_eq!(&req[0..2], &[0x00, 0x01]);
        assert_eq!(&req[4..8], &STUN_MAGIC_COOKIE.to_be_bytes());
        assert_eq!(&req[8..20], &a);

        // Construct a valid STUN Binding Success Response with XOR-MAPPED-ADDRESS 203.0.113.5:54321
        let port: u16 = 54321;
        let xport = (port ^ 0x2112).to_be_bytes();
        let mut resp = vec![0x01, 0x01, 0x00, 0x0C];
        resp.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
        resp.extend_from_slice(&a);
        resp.extend_from_slice(&[
            0x00,
            0x20,
            0x00,
            0x08,
            0x00,
            0x01,
            xport[0],
            xport[1],
            203 ^ 0x21,
            0 ^ 0x12,
            113 ^ 0xA4,
            5 ^ 0x42,
        ]);
        assert_eq!(
            parse_stun_xor_mapped(&resp, &a),
            Some(SocketAddr::new(
                IpAddr::V4(Ipv4Addr::new(203, 0, 113, 5)),
                port
            ))
        );
        assert_eq!(parse_stun_xor_mapped(&resp, &b), None);
    }

    #[test]
    fn parses_advertise_ips_and_stun_urls() {
        assert_eq!(
            parse_advertise_ip("192.168.1.5"),
            Some(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 5)))
        );
        assert_eq!(
            parse_advertise_ip("192.168.1.5:3478"),
            Some(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 5)))
        );
        assert_eq!(
            parse_advertise_ip("[2001:db8::1]"),
            "2001:db8::1".parse().ok()
        );
        assert_eq!(parse_advertise_ip(""), None);

        assert_eq!(
            parse_stun_server_host_port("stun:stun.example.com:3478"),
            Some("stun.example.com:3478")
        );
        assert_eq!(
            parse_stun_server_host_port("stuns:stun.example.com:5349"),
            None
        );
        assert_eq!(parse_stun_server_host_port("   "), None);
    }
}
