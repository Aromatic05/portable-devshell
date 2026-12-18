use super::{HEARTBEAT_INTERVAL, HEARTBEAT_TIMEOUT, WssHeartbeat};
use std::time::{Duration, Instant};

#[test]
fn established_blocking_write_is_interrupted_by_deadline() {
    use std::net::{TcpListener, TcpStream};
    use tungstenite::{Message, WebSocket, protocol::Role, stream::MaybeTlsStream};
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (_unread_peer, _) = listener.accept().unwrap();
    let mut socket =
        WebSocket::from_raw_socket(MaybeTlsStream::Plain(client), Role::Client, None);
    let started = Instant::now();
    let result = super::send_with_deadline(
        &mut socket,
        Message::Binary(vec![0; 32 * 1024 * 1024].into()),
        Duration::from_millis(200),
        || false,
    );
    assert!(result.is_err());
    assert!(started.elapsed() < Duration::from_secs(3));
}

#[test]
fn stop_interrupts_blocked_handshake_without_waiting_for_deadline() {
    use std::io::Read;
    use std::net::{TcpListener, TcpStream};
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let mut client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (_unread_peer, _) = listener.accept().unwrap();
    let stopped = Arc::new(AtomicBool::new(false));
    let signal = stopped.clone();
    let guard = super::proxy::deadline::SocketDeadline::new(
        &client,
        Instant::now() + Duration::from_secs(30),
        move || signal.load(Ordering::SeqCst),
    )
    .unwrap();
    stopped.store(true, Ordering::SeqCst);
    let started = Instant::now();
    let mut byte = [0];
    assert_eq!(client.read(&mut byte).unwrap(), 0);
    assert!(started.elapsed() < Duration::from_secs(2));
    drop(guard);
}

#[test]
fn silent_half_open_socket_times_out_after_unanswered_ping() {
    let start = Instant::now();
    let mut liveness = WssHeartbeat::new(start);
    assert_eq!(liveness.tick(start).unwrap(), None);
    let token = liveness.tick(start + HEARTBEAT_INTERVAL).unwrap().unwrap();
    assert_eq!(token.len(), 8);
    assert_eq!(
        liveness
            .tick(start + HEARTBEAT_INTERVAL + HEARTBEAT_TIMEOUT - Duration::from_millis(1))
            .unwrap(),
        None,
    );
    assert!(
        liveness
            .tick(start + HEARTBEAT_INTERVAL + HEARTBEAT_TIMEOUT)
            .unwrap_err()
            .contains("heartbeat timed out")
    );
}

#[test]
fn matching_pong_resets_deadline_but_stale_pong_does_not() {
    let start = Instant::now();
    let mut liveness = WssHeartbeat::new(start);
    let _token = liveness.tick(start + HEARTBEAT_INTERVAL).unwrap().unwrap();
    liveness.pong(b"stale", start + HEARTBEAT_INTERVAL);
    assert!(
        liveness
            .tick(start + HEARTBEAT_INTERVAL + HEARTBEAT_TIMEOUT)
            .is_err()
    );
    let mut liveness = WssHeartbeat::new(start);
    let token = liveness.tick(start + HEARTBEAT_INTERVAL).unwrap().unwrap();
    liveness.pong(&token, start + HEARTBEAT_INTERVAL + Duration::from_secs(2));
    assert_eq!(
        liveness
            .tick(start + HEARTBEAT_INTERVAL + HEARTBEAT_TIMEOUT)
            .unwrap(),
        None
    );
    assert!(
        liveness
            .tick(start + HEARTBEAT_INTERVAL + HEARTBEAT_TIMEOUT + Duration::from_secs(2))
            .unwrap()
            .is_some()
    );
}
