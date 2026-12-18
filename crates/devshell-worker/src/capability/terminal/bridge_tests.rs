use super::*;
use crate::capability::rpc::response::RpcResponse;

#[test]
fn exit_notification_carries_final_seq_when_queued_output_is_evicted() {
    let mut wire = Vec::new();
    let queue = Arc::new(WorkerNotificationQueue::new(256));
    let bridge = TerminalBridge::new(Arc::clone(&queue));
    let descriptor = serde_json::from_value(json!({
        "terminalId": "test-terminal", "generation": 1, "version": 1,
        "cols": 80, "rows": 24, "latestSeq": 7, "state": "running", "createdAtMs": 0
    }))
    .unwrap();
    let process = json!({
        "humanControl": false, "state": "exited", "terminal": {"version": 2},
        "exit": {"exitCode": 0, "signal": 0}
    });
    for result in [
        json!({"process": {"humanControl": false}}),
        json!({"process": process, "latestSeq": 9, "frames": [
            {"seq": 8, "dataBase64": "aGVsbG8="}
        ]}),
        json!({"process": process, "latestSeq": 9, "frames": [
            {"seq": 9, "dataBase64": "d29ybGQ="}
        ]}),
    ] {
        codec::write_response(&mut wire, &RpcResponse::success("stream", result)).unwrap();
    }
    bridge.forward(wire.as_slice(), &descriptor, 7).unwrap();
    assert_eq!(
        queue.try_pop().unwrap().unwrap(),
        json!({
            "type": "notification", "method": "terminal.exit", "params": {
                "terminalId": "test-terminal", "generation": 1, "version": 2,
                "latestSeq": 9, "exitCode": 0, "signal": 0
            }
        })
    );
    assert_eq!(queue.try_pop().unwrap(), None);
}
