use std::sync::Arc;
use std::time::Duration;

use super::ActiveToolCallRegistry;
use crate::capability::rpc::request::RpcRequest;

#[test]
fn urgent_process_tools_use_reserved_worker_capacity() {
    let registry = Arc::new(ActiveToolCallRegistry::new());
    let standard = (0..6)
        .map(|index| {
            registry
                .acquire(&RpcRequest::request(
                    format!("standard-{index}"),
                    "bash_run",
                    serde_json::json!({}),
                ))
                .unwrap()
        })
        .collect::<Vec<_>>();
    assert!(
        registry
            .acquire(&RpcRequest::request("2", "bash_run", serde_json::json!({})))
            .is_err()
    );
    let urgent_one = registry
        .acquire(&RpcRequest::request(
            "3",
            "task_manage",
            serde_json::json!({}),
        ))
        .unwrap();
    let urgent_two = registry
        .acquire(&RpcRequest::request(
            "4",
            "task_input",
            serde_json::json!({}),
        ))
        .unwrap();
    assert!(
        registry
            .acquire(&RpcRequest::request(
                "5",
                "task_inspect",
                serde_json::json!({})
            ))
            .is_err()
    );
    drop((standard, urgent_one, urgent_two));
    assert!(
        registry
            .acquire(&RpcRequest::request("2", "bash_run", serde_json::json!({})))
            .is_ok()
    );
}

#[test]
fn task_wait_observations_have_separate_worker_capacity() {
    let registry = Arc::new(ActiveToolCallRegistry::new());
    let observations = (0..16)
        .map(|index| {
            let params = match index % 5 {
                0 => serde_json::json!({
                    "untilExit": true,
                    "task": format!("task-{index}"),
                    "waitMs": 60_000,
                }),
                1 => serde_json::json!({
                    "untilExit": true,
                    "input": "",
                    "task": format!("task-{index}"),
                    "waitMs": 60_000,
                }),
                2 => serde_json::json!({
                    "untilExit": true,
                    "input": [],
                    "task": format!("task-{index}"),
                    "waitMs": 60_000,
                }),
                3 => serde_json::json!({
                    "untilExit": true,
                    "input": [""],
                    "task": format!("task-{index}"),
                }),
                _ => serde_json::json!({
                    "task": format!("task-{index}"),
                    "waitMs": 30_000,
                }),
            };
            registry
                .acquire(&RpcRequest::request(
                    format!("observation-{index}"),
                    "task_input",
                    params,
                ))
                .unwrap()
        })
        .collect::<Vec<_>>();
    assert!(
        registry
            .acquire(&RpcRequest::request(
                "observation-over-capacity",
                "task_input",
                serde_json::json!({
                    "untilExit": true,
                    "task": "task-over-capacity",
                    "waitMs": 60_000,
                }),
            ))
            .is_err()
    );

    let standard = (0..6)
        .map(|index| {
            registry
                .acquire(&RpcRequest::request(
                    format!("standard-with-observation-{index}"),
                    "bash_run",
                    serde_json::json!({}),
                ))
                .unwrap()
        })
        .collect::<Vec<_>>();
    let urgent_one = registry
        .acquire(&RpcRequest::request(
            "urgent-with-observation-1",
            "task_manage",
            serde_json::json!({}),
        ))
        .unwrap();
    let urgent_two = registry
        .acquire(&RpcRequest::request(
            "urgent-with-observation-2",
            "task_input",
            serde_json::json!({
                "task": "task-write",
                "input": ["hello", "Enter"],
                "untilExit": true,
                "waitMs": 60_000,
            }),
        ))
        .unwrap();
    assert!(
        registry
            .acquire(&RpcRequest::request(
                "urgent-over-capacity",
                "task_inspect",
                serde_json::json!({}),
            ))
            .is_err()
    );

    drop((observations, standard, urgent_one, urgent_two));
    assert!(registry.wait_idle(Duration::from_millis(10)).is_ok());
}

#[test]
fn request_cancellation_is_bound_to_logical_source() {
    let registry = Arc::new(ActiveToolCallRegistry::new());
    let mut request = RpcRequest::request("same", "artifact.payload.open", serde_json::json!({}));
    let management = registry.acquire_control(&request).unwrap();
    let owner = (
        "peer-a".to_string(),
        "artifact".to_string(),
        "artifact".to_string(),
        "grant-a".to_string(),
    );
    request.owner = Some(owner.clone());
    let peer = registry.acquire_control(&request).unwrap();
    assert!(registry.cancel_request("same", Some(&owner)).unwrap());
    assert!(peer.cancellation().check().is_err());
    assert!(management.cancellation().check().is_ok());
}

#[test]
fn cancellable_control_calls_share_request_cancellation_registry() {
    let registry = Arc::new(ActiveToolCallRegistry::new());
    let request = RpcRequest::request(
        "artifact-open",
        "artifact.payload.open",
        serde_json::json!({}),
    );
    let permit = registry.acquire_control(&request).unwrap();

    assert!(
        registry
            .cancel("ctx-worker-default", "artifact-open", None)
            .unwrap()
    );
    let error = permit.cancellation().check().unwrap_err();
    assert_eq!(error.code, "tool.cancelled");

    drop(permit);
    registry.wait_idle(Duration::from_millis(10)).unwrap();
}

#[test]
fn tool_call_cancel_is_isolated_by_owner() {
    let registry = Arc::new(ActiveToolCallRegistry::new());
    let mut request = RpcRequest::request("call-1", "bash_run", serde_json::json!({}));
    let control_permit = registry.acquire(&request).unwrap();

    let peer_a = (
        "peer-a".to_string(),
        "tool".to_string(),
        "tool".to_string(),
        "grant-a".to_string(),
    );
    let peer_b = (
        "peer-b".to_string(),
        "tool".to_string(),
        "tool".to_string(),
        "grant-b".to_string(),
    );
    request.owner = Some(peer_a.clone());
    let peer_a_permit = registry.acquire(&request).unwrap();

    // Another peer cannot cancel Control's or Peer A's active call.
    assert!(
        !registry
            .cancel("ctx-worker-default", "call-1", Some(&peer_b))
            .unwrap()
    );
    assert!(control_permit.cancellation().check().is_ok());
    assert!(peer_a_permit.cancellation().check().is_ok());

    // Peer A can cancel its own call without affecting Control's call.
    assert!(
        registry
            .cancel("ctx-worker-default", "call-1", Some(&peer_a))
            .unwrap()
    );
    assert!(peer_a_permit.cancellation().check().is_err());
    assert!(control_permit.cancellation().check().is_ok());

    // Peer A still cannot cancel Control's call after its own permit is dropped.
    drop(peer_a_permit);
    assert!(
        !registry
            .cancel("ctx-worker-default", "call-1", Some(&peer_a))
            .unwrap()
    );
    assert!(control_permit.cancellation().check().is_ok());

    // Control (owner: None) can cancel its own call.
    assert!(
        registry
            .cancel("ctx-worker-default", "call-1", None)
            .unwrap()
    );
    assert!(control_permit.cancellation().check().is_err());
}

#[test]
fn cancel_and_cancel_request_match_same_peer_across_ports_and_isolate_credentials() {
    let registry = Arc::new(ActiveToolCallRegistry::new());
    let tool_owner = (
        "peer-a".to_string(),
        "tool".to_string(),
        "tool".to_string(),
        "grant-a".to_string(),
    );
    let core_owner = (
        "peer-a".to_string(),
        "core".to_string(),
        "core".to_string(),
        "grant-a".to_string(),
    );
    let wrong_cred = (
        "peer-a".to_string(),
        "core".to_string(),
        "core".to_string(),
        "grant-other".to_string(),
    );
    let wrong_host = (
        "peer-b".to_string(),
        "core".to_string(),
        "core".to_string(),
        "grant-a".to_string(),
    );

    let mut tool_req = RpcRequest::request("tool-call-1", "bash_run", serde_json::json!({}));
    tool_req.owner = Some(tool_owner.clone());
    let tool_permit = registry.acquire(&tool_req).unwrap();

    let mut art_req =
        RpcRequest::request("art-call-1", "artifact.payload.open", serde_json::json!({}));
    art_req.owner = Some((
        "peer-a".to_string(),
        "artifact".to_string(),
        "artifact".to_string(),
        "grant-a".to_string(),
    ));
    let art_permit = registry.acquire_control(&art_req).unwrap();

    // Different credential or different host cannot cancel.
    for denied in [&wrong_cred, &wrong_host] {
        assert!(
            !registry
                .cancel("ctx-worker-default", "tool-call-1", Some(denied))
                .unwrap()
        );
        assert!(!registry.cancel_request("art-call-1", Some(denied)).unwrap());
    }
    assert!(tool_permit.cancellation().check().is_ok());
    assert!(art_permit.cancellation().check().is_ok());

    // Same peer (host + credential_id) cancelling from core port succeeds.
    assert!(
        registry
            .cancel("ctx-worker-default", "tool-call-1", Some(&core_owner))
            .unwrap()
    );
    assert!(tool_permit.cancellation().check().is_err());

    assert!(
        registry
            .cancel_request("art-call-1", Some(&core_owner))
            .unwrap()
    );
    assert!(art_permit.cancellation().check().is_err());
}
