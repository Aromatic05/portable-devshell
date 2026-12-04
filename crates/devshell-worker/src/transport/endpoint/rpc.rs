use std::sync::Arc;
use std::sync::mpsc::Sender;
use std::thread;

use serde_json::Value;

use crate::capability::rpc::error::RpcError as WorkerRpcError;
use crate::capability::rpc::request::{RpcRequest, RpcRequestContext};
use crate::capability::rpc::response::RpcResponse;
use crate::capability::rpc::router::RpcRouter;
use crate::transport::envelope::{Address, Envelope};
use crate::transport::packet::{self, Packet, RpcError, RpcPacket};

use super::{EndpointContext, EndpointEvent};

pub(super) fn dispatch_rpc(
    source: Address,
    dest: Address,
    packet: RpcPacket,
    events: &Sender<EndpointEvent>,
    context: &EndpointContext,
) -> Result<(), String> {
    match packet {
        RpcPacket::Request {
            id,
            method,
            message,
        } => {
            let router = Arc::clone(&context.router);
            let events = events.clone();
            let port = dest.port.clone();
            // Admission must follow the incoming Envelope order, not thread
            // scheduling order. Otherwise an immediate tool.call.cancel can
            // run before the preceding ToolCall has registered its permit.
            let prepared_tool = if port == "tool" && !router.is_control_method(&method) {
                let request = tool_request(id.clone(), method.clone(), message.clone());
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
                let response = match prepared_tool {
                    Some(Ok((request, permit))) => router.dispatch_tool(request, permit),
                    Some(Err(error)) => RpcResponse::failure(id, error),
                    None => route_rpc(&router, &port, id, method, message),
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
            .cancel_request(&id)
            .map(|_| ())
            .map_err(|error| error.message),
        RpcPacket::Reply { .. } | RpcPacket::Error { .. } => Ok(()),
    }
}

fn route_rpc(
    router: &Arc<RpcRouter>,
    port: &str,
    id: String,
    method: String,
    message: Option<Value>,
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
    if router.is_control_method(&method) {
        if control_port(&method) != port {
            return RpcResponse::failure(
                id,
                WorkerRpcError::new("rpc.methodNotFound", "Control method not found."),
            );
        }
        let request = RpcRequest::request(id.clone(), method, message.unwrap_or(Value::Null));
        if router.is_cancellable_control_method(&request.method) {
            return match router.acquire_control_permit(&request) {
                Ok(permit) => router.dispatch_cancellable_control(request, permit),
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
