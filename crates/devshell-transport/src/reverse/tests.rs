use devshell_worker_core::rpc::{
    RpcDispatcher, RpcPermit,
    error::RpcError,
    request::{RpcOwner, RpcRequest},
    response::RpcResponse,
};
use std::sync::Arc;

struct NoopRpcDispatcher;

impl RpcDispatcher for NoopRpcDispatcher {
    fn is_control_method(&self, _method: &str) -> bool {
        false
    }
    fn is_cancellable_control_method(&self, _method: &str) -> bool {
        false
    }
    fn acquire_tool_permit(&self, _request: &RpcRequest) -> Result<RpcPermit, RpcError> {
        Ok(Box::new(()))
    }
    fn dispatch_tool(&self, request: RpcRequest, _permit: RpcPermit) -> RpcResponse {
        RpcResponse::success(request.id, serde_json::json!({}))
    }
    fn acquire_control_permit(&self, _request: &RpcRequest) -> Result<RpcPermit, RpcError> {
        Ok(Box::new(()))
    }
    fn dispatch_cancellable_control(&self, request: RpcRequest, _permit: RpcPermit) -> RpcResponse {
        RpcResponse::success(request.id, serde_json::json!({}))
    }
    fn dispatch_control(&self, request: RpcRequest) -> RpcResponse {
        RpcResponse::success(request.id, serde_json::json!({}))
    }
    fn cancel_request(&self, _id: &str, _owner: Option<&RpcOwner>) -> Result<bool, RpcError> {
        Ok(false)
    }
    fn shutdown_requested(&self) -> bool {
        false
    }
    fn register_notification_waker(
        &self,
        _waker: Arc<dyn Fn() + Send + Sync>,
    ) -> Box<dyn Send + Sync> {
        Box::new(())
    }
    fn try_pop_notification(&self) -> Result<Option<serde_json::Value>, String> {
        Ok(None)
    }
}

pub(crate) fn test_router() -> Arc<dyn RpcDispatcher> {
    Arc::new(NoopRpcDispatcher)
}
