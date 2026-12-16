use std::sync::Arc;
use std::sync::mpsc::Sender;
use std::thread;

use serde_json::{Map, Value};

use crate::capability::rpc::error::RpcError as WorkerRpcError;
use crate::capability::rpc::request::{RpcRequest, RpcRequestContext};
use crate::capability::rpc::response::RpcResponse;
use crate::capability::rpc::router::RpcRouter;
use crate::transport::envelope::{Address, Envelope};
use crate::transport::frame::FrameRole;
use crate::transport::packet::{self, Packet, RpcError, RpcPacket};
use crate::transport::webrtc_bridge;

use super::peer::{PeerGrant, PeerScope, now_epoch_ms};
use super::router::serve_direct_peer_channel;
use super::{EndpointContext, EndpointEvent};

pub(super) fn dispatch_rpc(
    source: Address,
    dest: Address,
    packet: RpcPacket,
    events: &Sender<EndpointEvent>,
    context: &EndpointContext,
    link_id: u64,
    credential_id: Option<&str>,
) -> Result<(), String> {
    let owner = credential_id.map(|id| {
        (
            source.host.clone(),
            source.port.clone(),
            dest.port.clone(),
            id.to_string(),
        )
    });
    match packet {
        RpcPacket::Request {
            id,
            method,
            message,
        } => {
            let router = Arc::clone(&context.router);
            let context_clone = context.clone();
            let events = events.clone();
            let port = dest.port.clone();
            // Admission must follow the incoming Envelope order, not thread
            // scheduling order. Otherwise an immediate tool.call.cancel can
            // run before the preceding ToolCall has registered its permit.
            let prepared_tool = if port == "tool" && !router.is_control_method(&method) {
                let mut request = tool_request(id.clone(), method.clone(), message.clone());
                request.owner = owner.clone();
                Some(
                    router
                        .acquire_tool_permit(&request)
                        .map(|permit| (request, permit)),
                )
            } else {
                None
            };
            thread::spawn(move || {
                let reply_source = dest;
                let reply_dest = source;
                let response = if owner
                    .as_ref()
                    .is_some_and(|o| !context_clone.peer_router.credential_active(&o.3))
                {
                    RpcResponse::failure(
                        id,
                        WorkerRpcError::new("permission_denied", "Peer authorization invalidated."),
                    )
                } else {
                    match prepared_tool {
                        Some(Ok((request, permit))) => router.dispatch_tool(request, permit),
                        Some(Err(error)) => RpcResponse::failure(id, error),
                        None => {
                            route_rpc(&context_clone, &router, &port, id, method, message, owner)
                        }
                    }
                };
                let packet = rpc_response(response);
                let _ = events.send(EndpointEvent::Outbound(Envelope {
                    source: reply_source,
                    dest: reply_dest,
                    packet: Packet::Rpc(packet),
                }));
            });
            Ok(())
        }
        RpcPacket::Cancel { id } => context
            .router
            .cancel_request(&id, owner.as_ref())
            .map(|_| ())
            .map_err(|error| error.message),
        RpcPacket::Reply { .. } | RpcPacket::Error { .. } => {
            context
                .peer_router
                .resolve_rpc_reply(link_id, &source, &packet);
            Ok(())
        }
    }
}

fn route_rpc(
    context: &EndpointContext,
    router: &Arc<RpcRouter>,
    port: &str,
    id: String,
    method: String,
    message: Option<Value>,
    owner: Option<(String, String, String, String)>,
) -> RpcResponse {
    if port == "transport" && method == "transport.peer.promote" {
        return RpcResponse::success(id, serde_json::json!({ "promoted": true }));
    }
    if port == "transport" && method == "transport.peer.ping" {
        return RpcResponse::success(
            id,
            serde_json::json!({ "pong": true, "ts": super::peer::now_epoch_ms() }),
        );
    }
    if port == "peer" {
        return route_peer_rpc(context, id, &method, message);
    }
    if router.is_control_method(&method) {
        if !matches_control_port(&method, port) {
            return RpcResponse::failure(
                id,
                WorkerRpcError::new("rpc.methodNotFound", "Control method not found."),
            );
        }
        let mut request = RpcRequest::request(id.clone(), method, message.unwrap_or(Value::Null));
        request.owner = owner;
        if router.is_cancellable_control_method(&request.method) {
            return match router.acquire_control_permit(&request) {
                Ok(permit) => {
                    if request
                        .owner
                        .as_ref()
                        .is_some_and(|o| !context.peer_router.credential_active(&o.3))
                    {
                        RpcResponse::failure(
                            id,
                            WorkerRpcError::new(
                                "permission_denied",
                                "Peer authorization invalidated.",
                            ),
                        )
                    } else {
                        router.dispatch_cancellable_control(request, permit)
                    }
                }
                Err(error) => RpcResponse::failure(id, error),
            };
        }
        return router.dispatch_control(request);
    }

    // Tool requests on the "tool" port are admitted synchronously in dispatch_rpc.
    RpcResponse::failure(
        id,
        WorkerRpcError::new("rpc.methodNotFound", "Tool method not found."),
    )
}

fn tool_request(id: String, method: String, message: Option<Value>) -> RpcRequest {
    let mut body = packet::message_object(message);
    let params = body.remove("input").unwrap_or(Value::Null);
    let context = body
        .remove("context")
        .and_then(|value| serde_json::from_value::<RpcRequestContext>(value).ok());
    let mut request = RpcRequest::request(id, method, params);
    request.context = context;
    request
}

fn matches_control_port(method: &str, port: &str) -> bool {
    if matches!(
        method,
        "worker.operationLease.renew" | "worker.operationLease.revoke"
    ) {
        return matches!(port, "core" | "artifact" | "terminal");
    }
    control_port(method) == port
}

fn control_port(method: &str) -> &'static str {
    if method.starts_with("artifact.") {
        "artifact"
    } else if method.starts_with("secret.") {
        "secret"
    } else if method.starts_with("terminal.") {
        "terminal"
    } else if method == "tools.list" || method.starts_with("tool.") {
        "tool"
    } else {
        "core"
    }
}

fn rpc_response(response: RpcResponse) -> RpcPacket {
    if response.ok {
        RpcPacket::Reply {
            id: response.id,
            message: response.result,
        }
    } else {
        let error = response.error.expect("failed RPC response requires error");
        RpcPacket::Error {
            id: response.id,
            error: RpcError {
                message: error.message,
                code: Some(error.code),
                details: error.details,
                retryable: Some(error.retryable),
            },
        }
    }
}

/// Validate both sides of link establishment before allocating transport resources.
fn validate_link_grant(
    context: &EndpointContext,
    body: &Map<String, Value>,
) -> Result<(PeerGrant, PeerScope), WorkerRpcError> {
    let value = body
        .get("grant")
        .ok_or_else(|| WorkerRpcError::new("invalid_request", "Field 'grant' is required."))?;
    let grant: PeerGrant = serde_json::from_value(value.clone()).map_err(|err| {
        WorkerRpcError::new("invalid_request", format!("Invalid peer grant: {err}"))
    })?;
    let scope = grant
        .scope_for(context.peer_router.local_host())
        .map_err(|err| WorkerRpcError::new("peer.invalidGrant", err))?;
    if scope.is_expired(now_epoch_ms()) {
        return Err(WorkerRpcError::new(
            "peer.grantExpired",
            format!("Peer grant {} has expired.", scope.grant_id),
        ));
    }
    if context.peer_router.is_grant_revoked(&scope.grant_id) {
        return Err(WorkerRpcError::new(
            "peer.grantRevoked",
            format!("Peer grant {} was already revoked.", scope.grant_id),
        ));
    }
    Ok((grant, scope))
}

fn read_stun_servers(body: &Map<String, Value>) -> Vec<String> {
    body.get("stunServers")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_string)
        .collect()
}

fn route_peer_rpc(
    context: &EndpointContext,
    id: String,
    method: &str,
    message: Option<Value>,
) -> RpcResponse {
    match method {
        "peer.trust" | "peer.installCredential" | "peer.revokeCredential" => {
            let body = packet::message_object(message);
            let result = match method {
                "peer.trust" => body
                    .get("authorityKey")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Missing authority key.".to_string())
                    .and_then(|key| context.peer_router.configure_trust(key))
                    .map(|public_key| serde_json::json!({ "publicKey": public_key })),
                "peer.installCredential" => body
                    .get("credential")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Missing credential.".to_string())
                    .and_then(|token| context.peer_router.install_credential(token))
                    .map(|_| serde_json::json!({ "installed": true })),
                _ => body
                    .get("grantId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Missing grant id.".to_string())
                    .and_then(|id| {
                        context
                            .peer_router
                            .revoke_credential(id, body.get("expiresAt").and_then(Value::as_u64))
                    })
                    .map(|_| serde_json::json!({ "revoked": true })),
            };
            match result {
                Ok(value) => RpcResponse::success(id, value),
                Err(error) => {
                    RpcResponse::failure(id, WorkerRpcError::new("peer.trustFailed", error))
                }
            }
        }
        "peer.dial" => {
            let body = packet::message_object(message);
            let stun_servers = read_stun_servers(&body);
            let (offer_sdp, handle) = match webrtc_bridge::dial_in_process(&stun_servers, &[], &[])
            {
                Ok(pair) => pair,
                Err(err) => {
                    return RpcResponse::failure(id, WorkerRpcError::new("peer.dialFailed", err));
                }
            };
            let dial_id = match context.peer_router.store_pending_dial(handle) {
                Ok(dial_id) => dial_id,
                Err(err) => {
                    return RpcResponse::failure(
                        id,
                        WorkerRpcError::new("peer.dialLimitReached", err),
                    );
                }
            };
            RpcResponse::success(
                id,
                serde_json::json!({ "dialId": dial_id, "offerSdp": offer_sdp }),
            )
        }
        "peer.cancelDial" => {
            let body = packet::message_object(message);
            let Some(dial_id) = body.get("dialId").and_then(Value::as_str) else {
                return RpcResponse::failure(
                    id,
                    WorkerRpcError::new("invalid_request", "Field 'dialId' is required."),
                );
            };
            let cancelled = context.peer_router.cancel_pending_dial(dial_id);
            RpcResponse::success(id, serde_json::json!({ "cancelled": cancelled }))
        }
        "peer.completeDial" => {
            let body = packet::message_object(message);
            let Some(dial_id) = body.get("dialId").and_then(Value::as_str) else {
                return RpcResponse::failure(
                    id,
                    WorkerRpcError::new("invalid_request", "Field 'dialId' is required."),
                );
            };
            let Some(answer_sdp) = body.get("answerSdp").and_then(Value::as_str) else {
                return RpcResponse::failure(
                    id,
                    WorkerRpcError::new("invalid_request", "Field 'answerSdp' is required."),
                );
            };
            let (grant, scope) = match validate_link_grant(context, &body) {
                Ok(pair) => pair,
                Err(error) => return RpcResponse::failure(id, error),
            };
            let Some(handle) = context.peer_router.take_pending_dial(dial_id) else {
                return RpcResponse::failure(
                    id,
                    WorkerRpcError::new("peer.dialNotFound", "Pending dial session not found."),
                );
            };
            let pending_close = handle.sender();
            let timeout_close = pending_close.clone();
            if let Err(err) = context
                .peer_router
                .begin_pending_grant(&scope.grant_id, Arc::new(move || pending_close.close()))
            {
                handle.close();
                return RpcResponse::failure(id, WorkerRpcError::new("peer.grantRevoked", err));
            }
            if let Err(err) = handle.sender().accept_answer(answer_sdp.to_string()) {
                context.peer_router.clear_pending_grant(&scope.grant_id);
                handle.close();
                return RpcResponse::failure(id, WorkerRpcError::new("peer.answerFailed", err));
            }
            let wait_ready_ms = body
                .get("waitReadyMs")
                .and_then(Value::as_u64)
                .unwrap_or(10_000)
                .clamp(500, 30_000);
            let (ready_tx, ready_rx) = std::sync::mpsc::channel();
            let peer_router = Arc::clone(&context.peer_router);
            let ctx = context.clone();
            thread::spawn(move || {
                let _ = serve_direct_peer_channel(
                    peer_router,
                    ctx,
                    grant,
                    FrameRole::Opener,
                    handle,
                    Some(ready_tx),
                );
            });
            match ready_rx.recv_timeout(std::time::Duration::from_millis(wait_ready_ms)) {
                Ok(Ok(())) => RpcResponse::success(id, serde_json::json!({ "state": "active" })),
                Ok(Err(err)) => {
                    RpcResponse::failure(id, WorkerRpcError::new("peer.handshakeFailed", err))
                }
                Err(_) => {
                    timeout_close.close();
                    context.peer_router.revoke_by_grant_id(&scope.grant_id);
                    RpcResponse::failure(
                        id,
                        WorkerRpcError::new(
                            "peer.handshakeTimeout",
                            "Direct peer handshake timed out before activation.",
                        ),
                    )
                }
            }
        }
        "peer.call" => {
            let body = packet::message_object(message);
            let Some(dest_host) = body.get("destHost").and_then(Value::as_str) else {
                return RpcResponse::failure(
                    id,
                    WorkerRpcError::new("invalid_request", "Field 'destHost' is required."),
                );
            };
            let Some(dest_port) = body.get("destPort").and_then(Value::as_str) else {
                return RpcResponse::failure(
                    id,
                    WorkerRpcError::new("invalid_request", "Field 'destPort' is required."),
                );
            };
            let Some(rpc_method) = body.get("method").and_then(Value::as_str) else {
                return RpcResponse::failure(
                    id,
                    WorkerRpcError::new("invalid_request", "Field 'method' is required."),
                );
            };
            let timeout_ms = body
                .get("timeoutMs")
                .and_then(Value::as_u64)
                .unwrap_or(5_000)
                .clamp(100, 30_000);
            let payload = body.get("payload").cloned();
            match context.peer_router.call_rpc(
                dest_host,
                dest_port,
                rpc_method,
                payload,
                std::time::Duration::from_millis(timeout_ms),
            ) {
                Ok((target, result)) => RpcResponse::success(
                    id,
                    serde_json::json!({
                        "route": target.as_label(),
                        "result": result,
                    }),
                ),
                Err(err) => RpcResponse::failure(id, WorkerRpcError::new("peer.callFailed", err)),
            }
        }
        "peer.acceptOffer" => {
            let body = packet::message_object(message);
            let Some(offer_sdp) = body.get("offerSdp").and_then(Value::as_str) else {
                return RpcResponse::failure(
                    id,
                    WorkerRpcError::new("invalid_request", "Field 'offerSdp' is required."),
                );
            };
            let (grant, scope) = match validate_link_grant(context, &body) {
                Ok(pair) => pair,
                Err(error) => return RpcResponse::failure(id, error),
            };
            let stun_servers = read_stun_servers(&body);
            let (answer_sdp, handle) =
                match webrtc_bridge::accept_offer_in_process(offer_sdp, &stun_servers, &[], &[]) {
                    Ok(pair) => pair,
                    Err(err) => {
                        return RpcResponse::failure(
                            id,
                            WorkerRpcError::new("peer.offerFailed", err),
                        );
                    }
                };
            let pending_close = handle.sender();
            if let Err(err) = context
                .peer_router
                .begin_pending_grant(&scope.grant_id, Arc::new(move || pending_close.close()))
            {
                handle.close();
                return RpcResponse::failure(id, WorkerRpcError::new("peer.grantRevoked", err));
            }
            let peer_router = Arc::clone(&context.peer_router);
            let ctx = context.clone();
            thread::spawn(move || {
                let _ = serve_direct_peer_channel(
                    peer_router,
                    ctx,
                    grant,
                    FrameRole::Acceptor,
                    handle,
                    None,
                );
            });
            RpcResponse::success(id, serde_json::json!({ "answerSdp": answer_sdp }))
        }
        "peer.revoke" => {
            let body = packet::message_object(message);
            let revoked = if let Some(grant_id) = body.get("grantId").and_then(Value::as_str) {
                context.peer_router.revoke_by_grant_id(grant_id)
            } else if let Some(peer_host) = body.get("peerHost").and_then(Value::as_str) {
                context.peer_router.revoke_peer(peer_host, None)
            } else {
                return RpcResponse::failure(
                    id,
                    WorkerRpcError::new(
                        "invalid_request",
                        "Field 'grantId' or 'peerHost' is required.",
                    ),
                );
            };
            RpcResponse::success(id, serde_json::json!({ "revoked": revoked }))
        }
        "peer.status" => {
            let body = packet::message_object(message);
            let peer_host = body.get("peerHost").and_then(Value::as_str);
            let connected = peer_host.is_some_and(|h| context.peer_router.has_peer(h));
            let scope = peer_host.and_then(|h| context.peer_router.peer_scope(h));
            RpcResponse::success(
                id,
                serde_json::json!({
                    "connected": connected,
                    "hasGateway": context.peer_router.has_gateway(),
                    "scope": scope,
                }),
            )
        }
        _ => RpcResponse::failure(
            id,
            WorkerRpcError::new("rpc.methodNotFound", "Peer method not found."),
        ),
    }
}
