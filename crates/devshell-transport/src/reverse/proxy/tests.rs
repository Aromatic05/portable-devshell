use std::io::{Read, Write};
use std::net::TcpListener;
use std::thread;
use std::time::Duration;

use ureq::Agent;

use super::{apply_http_client_proxy, default_tls_config};

// The server holds every socket until the client finishes; failures must
// come from the attempt deadline, never from fixture EOF.
fn stalled_attempt(proxy_scheme: Option<&str>, target_scheme: &str, tunnel: bool) {
    use std::sync::mpsc;
    use std::time::Instant;
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let (release, wait) = mpsc::channel();
    let proxy_scheme_owned = proxy_scheme.map(str::to_string);
    let server = thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        if tunnel {
            match proxy_scheme_owned.as_deref().unwrap() {
                "http" => {
                    let mut header = Vec::new();
                    let mut byte = [0];
                    while !header.ends_with(b"\r\n\r\n") {
                        socket.read_exact(&mut byte).unwrap();
                        header.push(byte[0]);
                    }
                    socket.write_all(b"HTTP/1.1 200 OK\r\n\r\n").unwrap();
                }
                "socks5h" => {
                    let mut greeting = [0; 3];
                    socket.read_exact(&mut greeting).unwrap();
                    assert_eq!(greeting, [5, 1, 0]);
                    socket.write_all(&[5, 0]).unwrap();
                    let mut header = [0; 5];
                    socket.read_exact(&mut header).unwrap();
                    assert_eq!(&header[..4], &[5, 1, 0, 3]);
                    let mut rest = vec![0; header[4] as usize + 2];
                    socket.read_exact(&mut rest).unwrap();
                    socket.write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 0]).unwrap();
                }
                _ => unreachable!(),
            }
        }
        wait.recv_timeout(Duration::from_secs(4)).unwrap();
    });
    let target = url::Url::parse(&format!(
        "{target_scheme}://localhost:{}/stall",
        address.port()
    ))
    .unwrap();
    let proxy_url =
        proxy_scheme.map(|scheme| format!("{scheme}://127.0.0.1:{}", address.port()));
    let started = Instant::now();
    let result = super::connect_tcp(
        proxy_url.as_deref(),
        &target,
        started + Duration::from_millis(300),
        || false,
    )
    .and_then(|(stream, guard)| {
        let result =
            tungstenite::client_tls(target.as_str(), stream).map_err(|error| error.to_string());
        drop(guard);
        result.map(|_| ())
    });
    let elapsed = started.elapsed();
    release.send(()).unwrap();
    server.join().unwrap();
    assert!(result.is_err());
    assert!(elapsed >= Duration::from_millis(250), "{elapsed:?}");
    assert!(elapsed < Duration::from_secs(3), "{elapsed:?}");
}

#[test]
fn direct_upgrade_stall_obeys_attempt_deadline() {
    stalled_attempt(None, "ws", false);
}

#[test]
fn http_connect_stall_obeys_attempt_deadline() {
    stalled_attempt(Some("http"), "wss", false);
}

#[test]
fn http_connect_success_then_tls_blackhole_obeys_attempt_deadline() {
    stalled_attempt(Some("http"), "wss", true);
}

#[test]
fn socks_connect_success_then_tls_blackhole_obeys_attempt_deadline() {
    stalled_attempt(Some("socks5h"), "wss", true);
}

#[test]
fn proxy_upgrade_stall_obeys_attempt_deadline() {
    stalled_attempt(Some("http"), "ws", true);
}

#[test]
fn explicit_proxy_routes_blocking_http_requests() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let address = listener.local_addr().unwrap();
    let proxy = thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let mut connect_request = Vec::new();
        let mut byte = [0_u8; 1];
        while !connect_request.ends_with(b"\r\n\r\n") {
            socket.read_exact(&mut byte).unwrap();
            connect_request.push(byte[0]);
            assert!(connect_request.len() < 16 * 1024);
        }
        let connect_request = String::from_utf8(connect_request).unwrap();
        assert!(
            connect_request.starts_with("CONNECT target.invalid:80 HTTP/1.1\r\n"),
            "unexpected proxy request: {connect_request}"
        );
        socket
            .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            .unwrap();

        let mut request = Vec::new();
        while !request.ends_with(b"\r\n\r\n") {
            socket.read_exact(&mut byte).unwrap();
            request.push(byte[0]);
            assert!(request.len() < 16 * 1024);
        }
        let request = String::from_utf8(request).unwrap();
        assert!(
            request.starts_with("GET /probe HTTP/1.1\r\n"),
            "unexpected tunneled request: {request}"
        );
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
            .unwrap();
    });

    let builder = Agent::config_builder()
        .tls_config(default_tls_config())
        .timeout_global(Some(Duration::from_secs(2)));
    let client: Agent = apply_http_client_proxy(
        builder,
        Some(&format!("http://127.0.0.1:{}", address.port())),
    )
    .unwrap()
    .build()
    .into();
    assert_eq!(
        client
            .get("http://target.invalid/probe")
            .call()
            .unwrap()
            .body_mut()
            .read_to_string()
            .unwrap(),
        "ok"
    );
    proxy.join().unwrap();
}

#[test]
fn connect_tcp_supports_bracketed_ipv6_urls() {
    let Ok(listener) = TcpListener::bind(("::1", 0)) else {
        // Skip cleanly on hosts without IPv6 loopback enabled.
        return;
    };
    let port = listener.local_addr().unwrap().port();
    let server = thread::spawn(move || {
        let (_stream, _) = listener.accept().unwrap();
    });
    let target = url::Url::parse(&format!("wss://[::1]:{port}/reverse/v1/connect")).unwrap();
    let (stream, guard) = super::connect_tcp(
        None,
        &target,
        std::time::Instant::now() + Duration::from_secs(2),
        || false,
    )
    .unwrap();
    assert!(stream.peer_addr().unwrap().is_ipv6());
    drop(guard);
    drop(stream);
    server.join().unwrap();
}
