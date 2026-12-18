use std::sync::Arc;
use std::time::{Duration, Instant};

use super::{DevshellCommandBroker, SESSION_IDLE_TIMEOUT};
use crate::capability::rpc::notification::WorkerNotificationQueue;
use crate::capability::rpc::request::RpcRequest;

#[test]
fn broker_streams_output_and_terminal_state_after_open() {
    let notifications = Arc::new(WorkerNotificationQueue::new(1024 * 1024));
    let broker = DevshellCommandBroker::new(Arc::clone(&notifications));
    let open = broker
        .open(&RpcRequest::request(
            "open",
            "devshell.command.open",
            serde_json::json!({
                "ctxId": "ctx-a",
                "parentCallId": "call-a",
                "workspace": "/workspace",
                "cwd": "/workspace",
                "argv": ["instance", "list"],
            }),
        ))
        .unwrap();
    let session_id = open["sessionId"].as_str().unwrap();
    assert!(notifications.try_pop().unwrap().is_some());

    broker
        .output(&RpcRequest::request(
            "output",
            "devshell.command.output",
            serde_json::json!({
                "sessionId": session_id,
                "stream": "stdout",
                "data": "ok\n",
            }),
        ))
        .unwrap();
    broker
        .complete(&RpcRequest::request(
            "complete",
            "devshell.command.complete",
            serde_json::json!({ "sessionId": session_id, "exitCode": 0 }),
        ))
        .unwrap();
    let read = broker
        .read(&RpcRequest::request(
            "read",
            "devshell.command.read",
            serde_json::json!({ "sessionId": session_id }),
        ))
        .unwrap();
    assert_eq!(read["events"][0]["data"], "ok\n");
    assert_eq!(read["terminal"]["exitCode"], 0);
}

#[test]
fn broker_close_notifies_control_and_is_idempotent() {
    let notifications = Arc::new(WorkerNotificationQueue::new(1024 * 1024));
    let broker = DevshellCommandBroker::new(Arc::clone(&notifications));
    let open = broker
        .open(&RpcRequest::request(
            "open",
            "devshell.command.open",
            serde_json::json!({
                "ctxId": "ctx-a",
                "parentCallId": "call-a",
                "workspace": "/workspace",
                "cwd": "/workspace",
                "argv": ["instance", "logs", "-f"],
            }),
        ))
        .unwrap();
    let session_id = open["sessionId"].as_str().unwrap();
    let _ = notifications.try_pop().unwrap().unwrap();

    let closed = broker
        .close(&RpcRequest::request(
            "close",
            "devshell.command.close",
            serde_json::json!({ "sessionId": session_id }),
        ))
        .unwrap();
    assert_eq!(closed["closed"], true);
    let notification = notifications.try_pop().unwrap().unwrap();
    assert_eq!(notification["method"], "devshell.command.close");
    assert_eq!(notification["params"]["sessionId"], session_id);

    let closed_again = broker
        .close(&RpcRequest::request(
            "close-again",
            "devshell.command.close",
            serde_json::json!({ "sessionId": session_id }),
        ))
        .unwrap();
    assert_eq!(closed_again["closed"], false);
    assert!(notifications.try_pop().unwrap().is_none());
}

#[test]
fn opening_a_new_session_prunes_stale_sessions_before_capacity_check() {
    let notifications = Arc::new(WorkerNotificationQueue::new(1024 * 1024));
    let broker = DevshellCommandBroker::new(Arc::clone(&notifications));
    let first = broker
        .open(&RpcRequest::request(
            "open-a",
            "devshell.command.open",
            serde_json::json!({
                "ctxId": "ctx-a",
                "parentCallId": "call-a",
                "workspace": "/workspace",
                "cwd": "/workspace",
                "argv": ["instance", "logs", "-f"],
            }),
        ))
        .unwrap();
    let first_id = first["sessionId"].as_str().unwrap().to_string();
    let _ = notifications.try_pop().unwrap().unwrap();
    let session = broker.session(&first_id).unwrap();
    session.state.lock().unwrap().last_access =
        Instant::now() - SESSION_IDLE_TIMEOUT - Duration::from_millis(1);

    let _second = broker
        .open(&RpcRequest::request(
            "open-b",
            "devshell.command.open",
            serde_json::json!({
                "ctxId": "ctx-a",
                "parentCallId": "call-b",
                "workspace": "/workspace",
                "cwd": "/workspace",
                "argv": ["instance", "list"],
            }),
        ))
        .unwrap();

    assert!(broker.session(&first_id).is_err());
    let close = notifications.try_pop().unwrap().unwrap();
    assert_eq!(close["method"], "devshell.command.close");
    assert_eq!(close["params"]["sessionId"], first_id);
    let open = notifications.try_pop().unwrap().unwrap();
    assert_eq!(open["method"], "devshell.command.open");
}
