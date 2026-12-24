use super::super::AuthorizedDirectScope;
use super::*;
use crate::transport::frame::FrameDecoder;
use std::sync::Arc;

#[test]
fn utf8_stream_decoder_preserves_multibyte_chars_split_across_frames() {
    let mut dec = Utf8StreamDecoder::default();
    let text = "你好🚀世界";
    let bytes = text.as_bytes();
    // Split right inside the 3-byte '好' and 4-byte '🚀'
    let mut rebuilt = String::new();
    rebuilt.push_str(&dec.write(&bytes[..4]));
    rebuilt.push_str(&dec.write(&bytes[4..8]));
    rebuilt.push_str(&dec.write(&bytes[8..]));
    rebuilt.push_str(&dec.finish());
    assert_eq!(rebuilt, text);
}

#[test]
fn seq_offset_maps_control_and_worker_namespaces_consistently() {
    let scope = AuthorizedDirectScope {
        terminal_id: "t1".into(),
        generation: 1,
        allow_takeover: true,
        instance: "alpha".into(),
        seq_offset: 5,
        owner: None,
    };
    assert_eq!(scope.to_client_seq(10), 15);
    assert_eq!(scope.to_worker_seq(15), 10);
}

#[test]
fn framed_direct_link_blocks_on_exhausted_peer_credit_and_resumes_on_window() {
    let (raw_tx, raw_rx) = std::sync::mpsc::channel();
    let sender = DirectChannelSender::from_test_channel(raw_tx);
    let link = Arc::new(FramedDirectLink::new(sender));
    let mut env_dec = EnvelopeDecoder::default();

    // Peer opens envelope stream with a small 256-byte receive window.
    link.accept_frame(
        Frame::Open {
            stream_id: 1,
            receive_window: 256,
            service: ENVELOPE_SERVICE.to_string(),
            metadata: Vec::new(),
        },
        &mut env_dec,
    )
    .unwrap();
    // Drain the Window reply emitted for Open.
    let _ = raw_rx.recv_timeout(Duration::from_secs(1)).unwrap();

    let stop = Arc::new(AtomicBool::new(false));
    let send_link = Arc::clone(&link);
    let send_stop = Arc::clone(&stop);
    let payload = vec![b'x'; 600];
    let writer = std::thread::spawn(move || {
        send_link.send_envelope_bytes(&payload, &send_stop).unwrap();
    });

    // Only the first 256 bytes may be emitted before peer grants more credit.
    let first_chunk = raw_rx.recv_timeout(Duration::from_secs(1)).unwrap();
    let mut fdec = FrameDecoder::new();
    let decoded = fdec.push(&first_chunk).unwrap();
    assert_eq!(decoded.len(), 1);
    match &decoded[0] {
        Frame::Data { data, .. } => assert_eq!(data.len(), 256),
        other => panic!("expected Frame::Data, got {other:?}"),
    }
    // No second chunk may arrive while credit is exhausted.
    assert!(raw_rx.recv_timeout(Duration::from_millis(80)).is_err());

    // Grant 512 more bytes of window credit -> remaining 344 bytes flush immediately.
    link.accept_frame(
        Frame::Window {
            stream_id: 1,
            credit_delta: 512,
        },
        &mut env_dec,
    )
    .unwrap();
    let second_chunk = raw_rx.recv_timeout(Duration::from_secs(1)).unwrap();
    let decoded2 = fdec.push(&second_chunk).unwrap();
    assert_eq!(decoded2.len(), 1);
    match &decoded2[0] {
        Frame::Data { data, .. } => assert_eq!(data.len(), 344),
        other => panic!("expected Frame::Data, got {other:?}"),
    }
    writer.join().unwrap();
}
