use super::*;

#[test]
fn stalled_resolution_has_a_bounded_deadline() {
    let (release_tx, release_rx) = mpsc::channel();
    let started = Instant::now();
    let error = resolve_with_timeout(Duration::from_millis(20), move || {
        let _ = release_rx.recv_timeout(Duration::from_secs(2));
        Ok(vec![])
    })
    .unwrap_err();
    release_tx.send(()).unwrap();
    assert!(error.contains("timed out"));
    assert!(started.elapsed() < Duration::from_secs(1));
}

#[test]
fn invalid_tcp_metadata_is_rejected_before_connect() {
    for metadata in [
        br#"{"host":"","port":22}"#.as_slice(),
        br#"{"host":"fixture","port":0}"#.as_slice(),
        br#"{"host":"fixture","port":22,"extra":true}"#.as_slice(),
    ] {
        assert!(TcpService::open(metadata).is_err());
    }
}
