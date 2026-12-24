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
    let sessions: Arc<Mutex<BridgeSessionTable>> =
        Arc::new(Mutex::new(BridgeSessionTable::default()));

    // Client dials -> offer SDP
    sessions.lock().unwrap().reserve("client-1", 1).unwrap();
    let offer_sdp = start_dial_session(
        "client-1".to_string(),
        1,
        &[],
        &[],
        &[],
        None,
        &[],
        &sessions,
        &writer,
    )
    .expect("dial offer")
    .expect("client session registered");

    // Server accepts offer -> answer SDP
    sessions.lock().unwrap().reserve("server-1", 2).unwrap();
    let answer_sdp = start_offer_session(
        "server-1".to_string(),
        2,
        &offer_sdp,
        &[],
        &[],
        &[],
        None,
        &[],
        &sessions,
        &writer,
    )
    .expect("accept offer")
    .expect("server session registered");

    // Deliver answer to client
    {
        let guard = sessions.lock().unwrap();
        guard
            .active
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
                .active
                .get("client-1")
                .unwrap()
                .tx
                .send(SessionMsg::OutboundData(c2s_payload.clone()))
                .unwrap();
            guard
                .active
                .get("server-1")
                .unwrap()
                .tx
                .send(SessionMsg::OutboundData(s2c_payload.clone()))
                .unwrap();
        }

        if server_received.len() == c2s_payload.len() && client_received.len() == s2c_payload.len()
        {
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }

    // Shut down both sessions cleanly
    for sid in ["client-1", "server-1"] {
        if let Some(h) = sessions.lock().unwrap().close_session(sid) {
            let _ = h.tx.send(SessionMsg::Close);
        }
    }

    assert!(client_open, "client DataChannel should open");
    assert!(server_open, "server DataChannel should open");
    assert_eq!(server_received, c2s_payload);
    assert_eq!(client_received, s2c_payload);
}

#[test]
fn single_udp_port_serves_both_ice_address_families() {
    let probe = UdpSocket::bind("127.0.0.1:0").expect("probe port");
    let port = probe.local_addr().unwrap().port();
    drop(probe);

    let (mut rtc, bound) = prepare_rtc_with_candidates(
        &[],
        &[],
        &[],
        Some((port, port)),
        &["2001:db8::1".to_string()],
    )
    .expect("prepare dual-stack ICE on one port");

    for (loopback, bind_ip) in [
        (
            IpAddr::V4(Ipv4Addr::LOCALHOST),
            IpAddr::V4(Ipv4Addr::LOCALHOST),
        ),
        (
            IpAddr::V6(Ipv6Addr::LOCALHOST),
            IpAddr::V6(Ipv6Addr::UNSPECIFIED),
        ),
    ] {
        let addr = SocketAddr::new(loopback, port);
        let receiver = bound.iter().find(|entry| entry.local_addr == addr).unwrap();
        let peer = UdpSocket::bind(SocketAddr::new(loopback, 0)).unwrap();
        peer.send_to(b"ice", addr).unwrap();
        let mut packet = [0; 16];
        let (len, source) = receiver.socket.recv_from(&mut packet).unwrap();
        assert_eq!(&packet[..len], b"ice");
        assert_eq!(source, peer.local_addr().unwrap());
        // An IPv6 loopback-only bind could receive the test packet, but cannot
        // serve the non-loopback IPv6 address advertised below.
        assert_eq!(
            receiver.socket.local_addr().unwrap(),
            SocketAddr::new(bind_ip, port)
        );
    }

    let mut change = rtc.sdp_api();
    change.add_channel(RPC_CHANNEL_LABEL.to_string());
    let (offer, _) = change.apply().unwrap();
    let sdp = offer.to_sdp_string();
    assert!(sdp.contains(&format!("127.0.0.1 {port} typ host")));
    assert!(sdp.contains(&format!("::1 {port} typ host")));
    assert!(sdp.contains(&format!("2001:db8::1 {port} typ srflx")));
}

#[test]
fn udp_port_range_and_explicit_ice_candidates_are_applied_to_sdp() {
    // Pick a free ephemeral port block so the test never collides with host services.
    let probe = UdpSocket::bind("127.0.0.1:0").expect("probe port");
    let base_port = probe.local_addr().unwrap().port();
    drop(probe);
    let max_port = base_port.saturating_add(10);

    let (mut rtc, bound) = prepare_rtc_with_candidates(
        &[],
        &[],
        &[],
        Some((base_port, max_port)),
        &[
            "203.0.113.10".to_string(),
            "198.51.100.20:41234".to_string(),
            "[2001:db8::1]:42345".to_string(),
        ],
    )
    .expect("prepare rtc with range and explicit candidates");

    assert!(!bound.is_empty());
    for entry in &bound {
        assert!(
            entry.local_addr.port() >= base_port && entry.local_addr.port() <= max_port,
            "bound port {} outside {}..={}",
            entry.local_addr.port(),
            base_port,
            max_port
        );
    }

    let mut change = rtc.sdp_api();
    change.add_channel(RPC_CHANNEL_LABEL.to_string());
    let (offer, _) = change.apply().expect("apply sdp");
    let sdp = offer.to_sdp_string();
    assert!(
        sdp.contains("203.0.113.10"),
        "missing IP-only explicit candidate in SDP"
    );
    assert!(
        sdp.contains("198.51.100.20 41234"),
        "missing IP:port explicit candidate in SDP"
    );
    assert!(
        sdp.contains("2001:db8::1 42345"),
        "missing IPv6:port explicit candidate in SDP"
    );

    // Invalid ranges fail closed.
    assert!(bind_local_udp_sockets(&[], &[], Some((0, 100)), false).is_err());
    assert!(bind_local_udp_sockets(&[], &[], Some((5000, 4999)), false).is_err());
}

#[test]
fn windows_adapter_filtering_keeps_lan_and_mesh_and_skips_virtual_switches() {
    let empty = HashSet::new();

    // Real LAN / Wi-Fi / mesh adapters are kept by default.
    assert!(should_include_windows_adapter(
        "WLAN 2",
        "Intel(R) Wi-Fi 6 AX201 160MHz",
        "{wlan-guid}",
        &empty,
        &empty,
    ));
    assert!(should_include_windows_adapter(
        "以太网",
        "Realtek PCIe GbE Family Controller",
        "{eth-guid}",
        &empty,
        &empty,
    ));
    assert!(should_include_windows_adapter(
        "Tailscale",
        "Tailscale Tunnel",
        "{ts-guid}",
        &empty,
        &empty,
    ));

    // Hyper-V / WSL / VMware / VirtualBox / Loopback / Bluetooth adapters are skipped by default.
    assert!(!should_include_windows_adapter(
        "vEthernet (WSL (Hyper-V firewall))",
        "Hyper-V Virtual Ethernet Adapter #2",
        "{wsl-guid}",
        &empty,
        &empty,
    ));
    assert!(!should_include_windows_adapter(
        "VMware Network Adapter VMnet1",
        "VMware Virtual Ethernet Adapter for VMnet1",
        "{vmnet1-guid}",
        &empty,
        &empty,
    ));
    assert!(!should_include_windows_adapter(
        "蓝牙网络连接",
        "Bluetooth Device (Personal Area Network)",
        "{bt-guid}",
        &empty,
        &empty,
    ));
    assert!(!should_include_windows_adapter(
        "Npcap Loopback Adapter",
        "Microsoft KM-TEST Loopback Adapter",
        "{npcap-guid}",
        &empty,
        &empty,
    ));

    // Explicit include overrides default virtual exclusions (case-insensitive).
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

    // Explicit exclude always wins (case-insensitive).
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
fn udp_recv_treats_connreset_and_interrupted_as_transient() {
    for kind in [
        io::ErrorKind::WouldBlock,
        io::ErrorKind::TimedOut,
        io::ErrorKind::ConnectionReset,
        io::ErrorKind::ConnectionRefused,
        io::ErrorKind::Interrupted,
    ] {
        assert!(
            is_transient_udp_recv_error(&io::Error::new(kind, "transient")),
            "expected {kind:?} to be transient"
        );
    }
    for kind in [
        io::ErrorKind::BrokenPipe,
        io::ErrorKind::NotConnected,
        io::ErrorKind::Other,
    ] {
        assert!(
            !is_transient_udp_recv_error(&io::Error::new(kind, "fatal")),
            "expected {kind:?} to be fatal"
        );
    }
}

#[test]
fn close_or_eof_while_setup_in_flight_prevents_orphaned_session() {
    let (out_tx, _out_rx) = mpsc::channel();
    let writer = Arc::new(FrameWriter::new(Box::new(PipeWriter(out_tx))));
    let sessions: Arc<Mutex<BridgeSessionTable>> =
        Arc::new(Mutex::new(BridgeSessionTable::default()));

    // Reserve session and cancel it via Close before register_and_spawn_session runs.
    sessions.lock().unwrap().reserve("s-close", 1).unwrap();
    assert!(sessions.lock().unwrap().close_session("s-close").is_none());
    let dial_res = start_dial_session(
        "s-close".to_string(),
        1,
        &[],
        &[],
        &[],
        None,
        &[],
        &sessions,
        &writer,
    )
    .unwrap();
    assert!(
        dial_res.is_none(),
        "session closed while in flight must not be registered"
    );
    assert!(sessions.lock().unwrap().active.is_empty());
    assert!(sessions.lock().unwrap().in_flight.is_empty());

    // Reserve another session and simulate stdin EOF (close_all) before registration.
    sessions.lock().unwrap().reserve("s-eof", 2).unwrap();
    assert!(sessions.lock().unwrap().close_all().is_empty());
    let eof_res = start_dial_session(
        "s-eof".to_string(),
        2,
        &[],
        &[],
        &[],
        None,
        &[],
        &sessions,
        &writer,
    )
    .unwrap();
    assert!(
        eof_res.is_none(),
        "session after stdin EOF must not be registered"
    );
    assert!(sessions.lock().unwrap().active.is_empty());
    assert!(sessions.lock().unwrap().in_flight.is_empty());
}

#[test]
fn in_process_session_guard_releases_slot_on_panic() {
    let before = ACTIVE_IN_PROCESS_SESSIONS.load(Ordering::Acquire);
    let panicked = std::panic::catch_unwind(|| {
        let _guard = InProcessSessionGuard::acquire().expect("acquire slot");
        assert!(ACTIVE_IN_PROCESS_SESSIONS.load(Ordering::Acquire) >= before + 1);
        panic!("simulated panic in rtc session");
    });
    assert!(panicked.is_err());
    assert_eq!(ACTIVE_IN_PROCESS_SESSIONS.load(Ordering::Acquire), before);
}
