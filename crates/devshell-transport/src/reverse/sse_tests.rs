use super::{BASE64, Engine, ReverseBridge, forward_frame};
    use crate::endpoint::channel::LocalIpcListener;
use crate::frame::{Frame, encode_frame};
use crate::reverse::tests::test_router;
use std::io::Read;
use std::sync::{Arc, mpsc};
use std::thread;
use std::time::Duration;

#[test]
fn inbound_sse_frame_does_not_wait_for_an_idle_uploader() {
    let root = devshell_worker_core::testing::temp_dir();
    let endpoint = root.path().join("bridge.sock");
    let listener = LocalIpcListener::bind(&endpoint).unwrap();
            let bridge = Arc::new(ReverseBridge::new(endpoint, test_router()));
    bridge.prepare().unwrap();
    let mut worker = listener.accept().unwrap();
    let timeout = Duration::from_secs(2);
    worker.set_request_timeout(timeout).unwrap();
    let (forwarded, completion) = mpsc::channel();
    let frame = encode_frame(&Frame::Open {
        stream_id: 1,
        receive_window: 64 * 1024,
        service: "rpc".into(),
        metadata: Vec::new(),
    })
    .unwrap();
    let encoded = BASE64.encode(&frame);
    let (task, result) = bridge.with_outbound_blocked(|| {
        let bridge = Arc::clone(&bridge);
        let task = thread::spawn(move || {
            forwarded
                .send(forward_frame(&bridge, &encoded))
                .unwrap();
        });
        // The uploader holds the outbound receiver while waiting for IPC.
        // An inbound SSE frame must reach IPC and return to the event loop
        // even if this output receiver cannot be acquired at all.
        let mut received = vec![0; frame.len()];
        worker.read_exact(&mut received).unwrap();
        assert_eq!(received, frame);
        (task, completion.recv_timeout(timeout))
    });
    task.join().unwrap();
    result
        .expect("outbound wait blocked the downstream SSE event loop")
        .unwrap();
}
