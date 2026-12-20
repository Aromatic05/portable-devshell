use super::*;
use devshell_worker_core::rpc::{RpcDispatcher, RpcPermit, request::RpcOwner};
use std::sync::{OnceLock, mpsc};
use std::time::Duration;

struct GatedDispatcher {
    reader: thread::ThreadId,
    active: OnceLock<(String, Option<RpcOwner>)>,
    cancelled: OnceLock<bool>,
}

impl RpcDispatcher for GatedDispatcher {
    fn is_control_method(&self, method: &str) -> bool {
        method == "artifact.receive.finish"
    }
    fn is_cancellable_control_method(&self, method: &str) -> bool {
        self.is_control_method(method)
    }
    fn acquire_control_permit(&self, request: &RpcRequest) -> Result<RpcPermit, WorkerRpcError> {
        // Hold any off-reader admission until the next envelope has been processed.
        if thread::current().id() != self.reader {
            self.cancelled.wait();
        }
        self.active
            .set((request.id.clone(), request.owner.clone()))
            .unwrap();
        Ok(Box::new(()))
    }
    fn cancel_request(&self, id: &str, owner: Option<&RpcOwner>) -> Result<bool, WorkerRpcError> {
        let hit = self.active.get() == Some(&(id.to_string(), owner.cloned()));
        self.cancelled.set(hit).unwrap();
        Ok(hit)
    }
    fn dispatch_cancellable_control(&self, request: RpcRequest, _: RpcPermit) -> RpcResponse {
        RpcResponse::success(request.id, Value::Bool(*self.cancelled.wait()))
    }
    fn acquire_tool_permit(&self, _: &RpcRequest) -> Result<RpcPermit, WorkerRpcError> {
        unreachable!()
    }
    fn dispatch_tool(&self, _: RpcRequest, _: RpcPermit) -> RpcResponse {
        unreachable!()
    }
    fn dispatch_control(&self, _: RpcRequest) -> RpcResponse {
        unreachable!()
    }
    fn shutdown_requested(&self) -> bool {
        false
    }
    fn register_notification_waker(&self, _: Arc<dyn Fn() + Send + Sync>) -> Box<dyn Send + Sync> {
        unreachable!()
    }
    fn try_pop_notification(&self) -> Result<Option<Value>, String> {
        unreachable!()
    }
}

#[test]
fn immediate_cancel_reaches_control_before_handler_runs() {
    let context = EndpointContext::new(
        "local",
        Arc::new(GatedDispatcher {
            reader: thread::current().id(),
            active: OnceLock::new(),
            cancelled: OnceLock::new(),
        }),
    );
    let (events, replies) = mpsc::channel();
    let send = |packet| {
        dispatch_rpc(
            Address {
                host: "control".into(),
                port: "artifact".into(),
            },
            Address {
                host: "local-worker".into(),
                port: "artifact".into(),
            },
            packet,
            &events,
            &context,
            1,
            None,
        )
        .unwrap()
    };
    send(RpcPacket::Request {
        id: "finish".into(),
        method: "artifact.receive.finish".into(),
        message: None,
    });
    send(RpcPacket::Cancel {
        id: "finish".into(),
    });

    let EndpointEvent::Outbound(reply) = replies.recv_timeout(Duration::from_secs(2)).unwrap()
    else {
        panic!("expected RPC reply");
    };
    let Packet::Rpc(RpcPacket::Reply { message, .. }) = reply.packet else {
        panic!("expected cancellation result");
    };
    assert_eq!(message, Some(Value::Bool(true)));
}
